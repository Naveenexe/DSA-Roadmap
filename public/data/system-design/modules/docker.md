## What and why

Welcome to **Stage 6: Deployment and Cloud**! Over Stages 1 through 5, we built scalable backends and designed 13 complete real-world systems. Now comes the moment you try deploying your Spring Boot app from your laptop onto staging and production servers.

Watch the classic nightmare happen without containers:
- Your laptop runs **Java 21**, Ubuntu 24, and `FFmpeg 6.1`, where everything passes tests.
- Staging runs **Java 17** and lacks `ffmpeg` in `/usr/bin`, so the app crashes immediately on startup with `UnsupportedClassVersionError`!
- A teammate installs a library update on their Mac, changing behavior silently (`"Works on my machine!"`).

**Docker** solves this by packaging your application JAR, exact JRE runtime, system tools, and libraries inside one immutable, portable **container image** so it behaves identically on every developer's laptop, CI runner, and cloud server. What new problem does Docker create? Containers are **ephemeral**—deleting a container erases any files stored inside it unless mounted to a persistent **volume**, and unpatched base images still accumulate security vulnerabilities over time.

## Images, Containers, Registries, and Volumes

Think of international freight before and after **shipping containers**: previously, dockworkers unpacked bananas, machinery, and glass loosely at every ship and truck transfer. Today, everything locks inside one standardized steel container (`Image` -> `Container`), and cranes/ships move every container identically!

Learn four exact Docker terms step by step:

1. **`Dockerfile`:** The plain-text recipe listing step-by-step instructions (`FROM`, `COPY`, `RUN`, `ENTRYPOINT`) to build your environment.
2. **Docker Image:** The read-only, immutable built template produced by `docker build`. Think of a **Java Class** (`OrderService.class`): sitting on disk, doing nothing yet.
3. **Docker Container:** A live running instance of an Image started via `docker run`. Think of a **`new OrderService()` Object**: running in memory with isolated CPU, memory, and filesystem! You can run 10 isolated containers from 1 image cleanly.
4. **Container Registry:** A shared cloud warehouse (such as **Docker Hub**, **AWS ECR**, or **GitHub Container Registry**) where CI pushes tested images (`docker push myorg/order:v1.4`) and servers pull them (`docker pull`).

```mermaid
flowchart TD
    DF["Dockerfile (Recipe)"] -->|"docker build"| Img["Docker Image (Immutable Template)"]
    Img -->|"docker push"| Reg[("Container Registry (ECR / Hub)")]
    Reg -->|"docker pull & run"| C1["Container Instance 1"]
    Reg -->|"docker pull & run"| C2["Container Instance 2"]
```

## Containers vs Virtual Machines (why Docker boots in < 1 second)

Why use Docker instead of launching Virtual Machines (VMs) on VMware or VirtualBox for every microservice?

```mermaid
flowchart TD
    subgraph VM["Virtual Machines (Heavy)"]
        V1["App A + Bins + Full Guest OS Kernel (2 GB RAM)"] --> Hyp["Hypervisor + Host Hardware"]
    end
    subgraph Cont["Containers (Lightweight)"]
        C1["App A + JRE + Bins (150 MB)"] --> Eng["Docker Engine + Shared Host Linux Kernel"]
        C2["App B + Node + Bins (100 MB)"] --> Eng
    end
```

- A **Virtual Machine** virtualizes entire hardware AND boots a separate **full Guest Operating System + kernel** per app—taking `1–2 GB` of wasted RAM and `30–60 seconds` to boot!
- A **Container** shares the **host machine's Linux kernel** cleanly using Linux **Namespaces** (isolating process IDs, network interfaces, and filesystems) and **cgroups** (capping CPU and memory limits, e.g., `--memory=512m`)—starting in **under 1 second** with tiny overhead!

*(Side note for Windows/macOS laptops: Docker Desktop runs one tiny lightweight Linux VM quietly underneath so Linux containers work natively on your Mac/Windows machine!)*

## Layer caching, persistent volumes, and multi-stage builds

Every instruction in a `Dockerfile` (`FROM`, `COPY`, `RUN`) creates a cached read-only **layer** stacked on top of the previous layer.

Look closely at two critical engineering tricks:

1. **Order Dockerfile steps from least-changed to most-changed:**
   - **Bad order:** `COPY . .` -> `RUN mvn package` -> Changing one Java line invalidates `COPY . .` and forces Maven to re-download `500` dependencies from the internet on every build!
   - **Smart order:** `COPY pom.xml .` -> `RUN mvn dependency:go-offline` -> **THEN** `COPY src ./src` -> `RUN mvn package`! Because `pom.xml` rarely changes, Docker reuses the cached Maven dependencies layer in `0.1s` and rebuilds only your edited Java class!
2. **Data persistence (`Volumes`):** When a container stops and gets removed (`docker rm`), its thin top read-write layer disappears forever! Stateless Spring Boot apps stay happy being wiped cleanly on deploy, **yet databases (`MySQL`, `Redis`, `Kafka`) MUST mount a Docker Volume** (`-v mysql_data:/var/lib/mysql`) stored safely on host disk outside the ephemeral container!
3. **Multi-Stage Builds:** A JDK + Maven build tool image weighs **`~450 MB`** and includes compilers attackers love (`curl`, `bash`, `mvn`). With a **multi-stage Dockerfile**, Stage 1 compiles `app.jar` using the full JDK, and Stage 2 starts fresh from a tiny **`JRE`-only slim image (`~120–180 MB`)**, copying *only* `target/*.jar` and running as a restricted **non-root user**!

```mermaid
flowchart TD
    S1["Stage 1: maven + JDK 21 (Build app.jar)"] -->|"COPY --from=builder app.jar"| S2["Stage 2: Slim JRE 21 + Non-root user (~160 MB)"]
    S2 --> Run["Running Spring Boot Container"]
    DB["MySQL Container"] <-->|"Survives container restarts"| Vol[("Docker Volume on Host Disk")]
```

## Spring Boot connection

Here is a clean, production-grade **multi-stage `Dockerfile`** for a Spring Boot Maven app:

```dockerfile
# --- Stage 1: Build with JDK & cached dependencies ---
FROM maven:3.9-eclipse-temurin-21 AS builder
WORKDIR /app
COPY pom.xml .
RUN mvn dependency:go-offline -B
COPY src ./src
RUN mvn clean package -DskipTests -B

# --- Stage 2: Lean runtime with JRE & non-root user ---
FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
USER appuser
COPY --from=builder /app/target/*.jar app.jar
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "app.jar"]
```

Line by line:
- `AS builder` names Stage 1 so Stage 2 extracts artifacts cleanly without keeping Maven or source `.java` files inside the final production image!
- `COPY pom.xml .` + `mvn dependency:go-offline` caches Maven jars in its own Docker layer so code-only edits rebuild in seconds.
- `eclipse-temurin:21-jre-alpine` swaps the heavy JDK build base for a tiny JRE runtime.
- `adduser` + `USER appuser` ensures Tomcat never runs as Linux `root` inside the container (Defense in Depth!).
- `-XX:MaxRAMPercentage=75.0` instructs the JVM to honor the container's `cgroup` memory cap cleanly instead of reserving host machine RAM blindly!

*(Alternative built directly into Spring Boot 2.3+ / 3.x: run **`./mvnw spring-boot:build-image`**! It uses Cloud Native Buildpacks/Paketo to generate an optimized, layered, non-root OCI image automatically without writing a `Dockerfile` at all!)*

## Real-world example

When a new backend engineer joins a Spring Boot + FFmpeg video-processing project, instead of spending two days installing the exact JDK 21 minor release, Maven, and FFmpeg binaries across macOS, Windows, and Ubuntu, they pull or build the shared Docker image (`docker run -p 8080:8080 myorg/video-api:v1.2`) and immediately run the exact production runtime environment locally—and the exact same tested image promotes unchanged to staging and Kubernetes production!

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Eliminates `"works on my machine"` drift; boots in `< 1s`; easy horizontal scaling (`N` identical containers); clean isolation with CPU/RAM cgroups |
| Disadvantages | Requires patching base OS/JRE images for security CVEs; ephemeral container storage loses data without Volumes; learning curve for networking/debugging inside containers |
| Alternatives | Raw VMs / AMIs (stronger kernel isolation for untrusted multi-tenant code, slower boot & heavier RAM); Bare-metal JAR deploys (`java -jar app.jar` directly on Ubuntu VMs—fine for 1 small app, brittle when native tools or multiple versions coexist) |
| When to choose | Package practically every modern microservice and worker app as a container image before deploying to staging or cloud |

## Confusion trap

### Mistake 1: Confusing a Docker Image with a Docker Container
**Wrong idea:** "Docker Images and Containers are two names for the same running server."
**Correct idea:** An **Image** is the static, read-only file template sitting on disk or in a registry (like a Java class), whereas a **Container** is a live running process launched from that image (like a Java object instance). Deleting a container leaves its underlying image intact!

### Mistake 2: Running a database container without a Docker Volume
**Wrong idea:** "I started MySQL inside Docker, inserted 10,000 test rows, and ran `docker rm -f mysql` to upgrade—why did all my rows vanish?!"
**Correct idea:** A container's writable filesystem vanishes forever the instant the container is deleted! Always attach a persistent **Docker Volume** (or bind mount) at `/var/lib/mysql` so data survives container upgrades and recreations.

### Mistake 3: Building Spring Boot images with `COPY . .` before resolving dependencies (or shipping a `1 GB` JDK image as `root`)
**Wrong idea:** "A 4-line `FROM maven:3.9` Dockerfile copying `.` and running `java -jar` is good enough for production."
**Correct idea:** Shipping compilers, source code, and root privileges in production bloats pull times, expands attack surface, and forces full dependency redownloads on every commit! Use a **multi-stage build** (`JDK` -> slim `JRE`), layer `pom.xml` first, and run as a **non-root `USER`**.

## Interview tip

If asked: **"Why do we package microservices in Docker containers instead of deploying JARs straight onto VMs?"**

Connect **consistency**, **boot speed**, and **horizontal scaling**:
> Docker packages the Spring Boot JAR alongside its exact JRE version and native tools inside one immutable **image** sharing the host Linux kernel—eliminating `"works on my machine"` drift while booting in **under 1 second** compared to `30–60s` for heavy VMs. Because containers are small and identical, orchestrators spin up 20 extra identical containers in seconds during an 8 PM traffic spike, while keeping build tools out via **multi-stage builds**, running non-root, and storing database state safely in **Volumes**.

Follow-up question to expect:
- *"Where do database files live if containers are deleted on every deploy?"* In persistent **Docker Volumes** (or managed cloud databases like RDS/S3 completely outside application containers)!

## Key takeaways

1. A **`Dockerfile`** builds a read-only **Image**; running that Image launches an isolated **Container** stored/shared via a **Registry** (`Docker Hub`, `ECR`).
2. Unlike Virtual Machines (which boot heavy separate guest OS kernels), containers share the host Linux kernel via namespaces and cgroups, booting in `< 1s`.
3. Never store persistent database files inside an ephemeral container layer—always mount a **Docker Volume**.
4. Cache build layers smartly by copying `pom.xml` and fetching Maven dependencies *before* `COPY src`.
5. Use **multi-stage Dockerfiles** (compile in `JDK`, copy only `app.jar` to slim `JRE`), run as **non-root**, and set `-XX:MaxRAMPercentage=75.0`.
6. Spring Boot also supports `./mvnw spring-boot:build-image` (Cloud Native Buildpacks) to produce optimized container images automatically.

## Quick check

### Image or container: which one is running?
The **container** is the live running process instance, whereas the **image** is the immutable read-only template used to launch one or more containers.

### Where should database data live when running MySQL inside Docker?
Inside a persistent **Docker Volume** (mounted to `/var/lib/mysql`) stored on the host outside the container's ephemeral writable layer so data survives container removal and upgrades.

### Why are containers faster and lighter than Virtual Machines?
Containers share the host operating system's Linux kernel instead of booting a full separate guest OS kernel per app, cutting startup from ~30–60 seconds to under 1 second and saving gigabytes of RAM.

### Why use a multi-stage Dockerfile for Spring Boot?
Stage 1 uses the full JDK + Maven to compile `app.jar`, and Stage 2 copies *only* `app.jar` into a much smaller JRE runtime image—shrinking image size dramatically and removing build tools from production.

### Why copy `pom.xml` and run `mvn dependency:go-offline` before `COPY src` in a Dockerfile?
Because Docker caches each step as a layer; when only Java source code changes, Docker reuses the cached Maven dependency layer instead of re-downloading hundreds of JARs.

### What happens if you leave `-XX:MaxRAMPercentage` unset or run as `root`?
Running as `root` widens container breakout risk, and configuring `-XX:MaxRAMPercentage=75.0` ensures the JVM sizes heap safely inside the container's cgroup memory ceiling instead of hitting OOM kills.

## Next

Next: **Docker Compose** — Docker packages one Spring Boot app cleanly inside a container, yet real backends run Spring Boot + MySQL + Redis + Kafka together! How do we wire multiple containers, shared networks, health-checked startup order, and local dev volumes with **one single `compose.yaml` file**?
