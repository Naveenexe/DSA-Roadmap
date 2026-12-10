## What and why

In our previous lesson on Docker, we packaged a single Spring Boot application cleanly inside an immutable container image. Now try running your whole system locally on your laptop: your Spring Boot app needs **MySQL**, **Redis**, and maybe **Kafka** running right beside it!

Starting four containers manually with long `docker run -p ... -e ... -v ... --network ...` flags every morning is tedious and error-prone. Worse, when beginners launch `app` and `mysql` separately and configure `jdbc:mysql://localhost:3306/shop`, Spring Boot crashes immediately with **`Connection refused`**! Why? Inside the `app` container, `localhost` points to the `app` container itself—NOT MySQL!

**Docker Compose** solves this by letting you define your entire multi-container development stack—apps, databases, caches, shared networks, persistent volumes, environment variables, and startup health checks—inside **one declarative `compose.yaml` file**, started with a single `docker compose up` command. What new limitation does Compose create? Docker Compose runs on **one single machine** with no multi-node auto-healing or cluster autoscaling, so it is a development/testing tool rather than a production Kubernetes replacement.

## How compose.yaml wires containers, networks, and volumes

Think of an orchestra conductor holding **one musical score (`compose.yaml`)**: instead of instructing the drummer, pianist, and violinist in separate emails every rehearsal, one score coordinates all three players in the same hall, tunes them together, and lets them talk cleanly!

```mermaid
flowchart TD
    You["Developer Laptop (Browser)"] -->|"localhost:8080"| App["Container: app (port 8080)"]
    subgraph Net["Docker Compose Bridge Network"]
        App -->|"jdbc:mysql://mysql:3306/shop"| MySQL[("Container: mysql (port 3306)")]
        App -->|"redis://redis:6379"| Redis[("Container: redis (port 6379)")]
    end
    MySQL <-->|"Persists data"| Vol[("Named Volume: mysql_data")]
```

Notice four key features automatically handled by `compose.yaml`:

1. **Shared private network & Service DNS:** Compose automatically creates a private virtual Docker network for your project and registers each service's name (`mysql`, `redis`, `app`) inside Docker's internal DNS! Inside `app`, connecting to **`mysql:3306`** or **`redis:6379`** routes cleanly across the virtual bridge straight to those containers!
2. **`ports` vs internal access:** Mapping `"8080:8080"` exposes `app` to your laptop browser at `localhost:8080`. Note you do not even *need* to publish Redis or MySQL ports to your laptop host unless your local GUI (`DBeaver` / `RedisInsight`) connects from outside Docker!
3. **Named `volumes`:** Declaring `mysql_data:/var/lib/mysql` preserves database tables safely across `docker compose down` and `docker compose up` restarts (only `docker compose down -v` deletes volumes!).
4. **`environment` injection:** Pass environment overrides (`SPRING_PROFILES_ACTIVE=docker`, DB credentials) cleanly without hardcoding laptop paths inside `application.yml`.

## The `localhost` trap inside containers

Always remember why **`localhost` breaks between two Docker containers**:

```mermaid
flowchart TD
    Fail["App uses jdbc:mysql://localhost:3306"] --> Loop["Loops inside App container -> Nothing on 3306! (FAIL)"]
    Pass["App uses jdbc:mysql://mysql:3306"] --> DNS["Compose DNS resolves 'mysql' -> MySQL container 3306 (OK!)"]
```

Every container owns its own isolated **network namespace** (`127.0.0.1` loopback belongs solely to that container!). Always connect container-to-container using the **Compose service name** (`mysql`, `redis`, `kafka`), reserving `localhost` strictly for requests sent from your laptop host browser into published ports!

## Startup order vs actual readiness (`depends_on` + `healthcheck`)

Here is a trap nearly every Java developer hits on Day 1: you add `depends_on: [mysql]` to `app`, run `docker compose up`, and **Spring Boot still crashes** 3 seconds later with `HikariPool - Communications link failure`!

Why? Plain **`depends_on`** ONLY guarantees Docker called `start` on the `mysql` container process—it does **not** wait `8–12 seconds` for MySQL to initialize schemas and start listening on TCP `3306`!

Fix this cleanly with a **`healthcheck`** on MySQL paired with `condition: service_healthy`:

```mermaid
sequenceDiagram
    participant DC as Docker Compose
    participant DB as mysql Container
    participant App as app Container (Spring Boot)
    DC->>DB: Start mysql container
    Note over App: Waits cleanly while mysql runs init scripts...
    DC->>DB: Poll healthcheck: mysqladmin ping (every 5s)
    DB-->>DC: Exit 0 (Status = HEALTHY!)
    DC->>App: Now start Spring Boot app!
    App->>DB: Connect jdbc:mysql://mysql:3306/shop -> Instant success!
```

Walk through those 4 steps: Docker starts `mysql` first, polls `mysqladmin ping` every `5 seconds` until MySQL actually accepts queries (`healthy`), and *only then* launches your Spring Boot container—so HikariCP connects cleanly on the very first attempt!

## Spring Boot connection

Here is a clean **`compose.yaml`** running a Spring Boot app alongside MySQL 8 and Redis 7:

```yaml
services:
  mysql:
    image: mysql:8.0
    environment:
      MYSQL_DATABASE: shop
      MYSQL_ROOT_PASSWORD: devpassword
    ports:
      - "3306:3306"
    volumes:
      - mysql_data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "localhost", "-pdevpassword"]
      interval: 5s
      timeout: 3s
      retries: 10

  redis:
    image: redis:7-alpine
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5

  app:
    build: .
    ports:
      - "8080:8080"
    depends_on:
      mysql:
        condition: service_healthy
      redis:
        condition: service_healthy
    environment:
      SPRING_DATASOURCE_URL: jdbc:mysql://mysql:3306/shop
      SPRING_DATASOURCE_USERNAME: root
      SPRING_DATASOURCE_PASSWORD: devpassword
      SPRING_DATA_REDIS_HOST: redis

volumes:
  mysql_data:
```

Line by line:
- `services.mysql` defines a `healthcheck` running `mysqladmin ping` up to `10` retries so `depends_on: condition: service_healthy` truly waits until SQL accepts queries.
- `SPRING_DATASOURCE_URL: jdbc:mysql://mysql:3306/shop` and `SPRING_DATA_REDIS_HOST: redis` address the peer containers by **service name** (`mysql`, `redis`), avoiding the `localhost` trap!
- `volumes: mysql_data:` declares a persistent volume surviving container restarts.
- **Bonus in Spring Boot 3.1+:** Adding `spring-boot-docker-compose` (`spring.docker.compose.enabled=true` in dev) makes running `./mvnw spring-boot:run` directly on your laptop automatically start `compose.yaml` (`mysql` + `redis`) and inject the right `localhost:3306` / `6379` properties for fast IDE debugging—and automatically ignores Compose in packaged production JARs! (Confirm exact Boot 3.x dependency scope in `pom.xml`.)

## Real-world example

Think of onboarding a backend engineer on a new repository: previously, setup guides had 3 pages of *"Install MySQL 8.0, create database `shop`, install Redis 7, update local paths..."* With a committed `compose.yaml` (often spinning up only `mysql`, `redis`, and `kafka` for local IDE debugging, OR the full stack for integration testing via `docker compose up --build`), every teammate gets an identical multi-service environment in under `30 seconds`.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Single `docker compose up` launches whole dev stack; identical dependency versions for every engineer; private service-name DNS networking |
| Disadvantages | Single-host only (no multi-server failover, rolling zero-downtime across machines, or horizontal cluster autoscaling); plain `depends_on` tricks beginners without `healthcheck` |
| Alternatives | Installing MySQL/Redis natively per OS (`brew install` — fast, yet diverges across team OS versions); **Testcontainers** (Java JUnit library spinning up Compose/Docker containers programmatically per automated test!); **Kubernetes / AWS ECS** (for real multi-node production!) |
| When to choose | Use **Docker Compose** as your everyday **local dev and CI integration** tool—never as a multi-node production orchestrator |

## Confusion trap

### Mistake 1: Using `localhost` inside one container to reach another container
**Wrong idea:** "Both `app` and `mysql` are running on my laptop via Compose, so `jdbc:mysql://localhost:3306/shop` works."
**Correct idea:** Inside `app`'s isolated container network namespace, `localhost` refers strictly to `app` itself! Use the **Compose service name** (`jdbc:mysql://mysql:3306/shop`).

### Mistake 2: Assuming `depends_on: [mysql]` waits until MySQL is ready for SQL queries
**Wrong idea:** "I added `depends_on: mysql`, so Spring Boot won't start until MySQL finishes booting."
**Correct idea:** Plain `depends_on` only checks that Docker **created and started** the MySQL process—while MySQL still spends `10 seconds` initializing InnoDB! Always pair `depends_on` with **`condition: service_healthy`** and a real **`healthcheck`**.

### Mistake 3: Deploying production onto Docker Compose across one VM
**Wrong idea:** "Compose already orchestrates 6 microservices nicely on my dev box, so let's run production with `docker compose up -d` on one EC2 server!"
**Correct idea:** Running everything on one host leaves **zero node-failure redundancy**, cannot zero-downtime autoscale across availability zones, and fails if that single VM needs OS patching. Use Compose for **local development / single-box staging**; move production onto managed cloud services + Kubernetes / ECS.

## Interview tip

Frame Docker Compose sharply around **scope and readiness**:
> **Docker Compose** is my standard tool for **local development and integration testing**—letting any developer spin up Spring Boot, MySQL, Redis, and Kafka from one `compose.yaml` using `docker compose up`. Containers communicate on a shared bridge network by **service name** (`mysql:3306`, never `localhost`), databases persist via **named volumes**, and `depends_on` uses **`condition: service_healthy` with a real `healthcheck`** so Spring Boot waits until MySQL truly accepts queries. For multi-node production scaling and failover, I move from Compose to **Kubernetes or managed AWS services**.

Follow-up question to expect:
- *"What happens to MySQL data if you run `docker compose down` vs `docker compose down -v`?"* `down` stops and removes containers/networks while keeping named volumes safe; adding `-v` wipes the named volumes too!

## Key takeaways

1. **Docker Compose** defines and launches multi-container stacks (`app`, `mysql`, `redis`, `kafka`) from one `compose.yaml` file via `docker compose up`.
2. Containers on the same Compose network resolve each other by **service name** (`jdbc:mysql://mysql:3306/shop`), while `localhost` inside a container loops only back into that same container.
3. Mount **named volumes** (`mysql_data:/var/lib/mysql`) so local database state survives container restarts and recreations.
4. Plain `depends_on` only orders container startup—pair **`condition: service_healthy`** with a **`healthcheck`** (`mysqladmin ping`) so Spring Boot waits until DBs truly accept connections.
5. Spring Boot 3.1+ supports `spring-boot-docker-compose` to auto-start `compose.yaml` infrastructure during local IDE runs.
6. Keep Docker Compose strictly for **local dev and single-host testing**, moving to **AWS / Kubernetes** for multi-node production scaling and high availability.

## Quick check

### How do services inside Docker Compose address each other?
By their **service name** defined in `compose.yaml` (for example `jdbc:mysql://mysql:3306/shop` or host `redis`), resolved automatically via Docker Compose's shared bridge DNS.

### Does plain `depends_on` guarantee the database is ready to accept connections?
No. Plain `depends_on` only waits for the database container process to start; you must define a **`healthcheck`** (like `mysqladmin ping`) and set **`condition: service_healthy`**.

### Why does `localhost:3306` fail inside a Spring Boot container trying to reach a MySQL container?
Because each container has its own isolated network namespace, so `localhost` inside the `app` container points only to `app` itself, not the neighboring `mysql` container.

### How do you preserve MySQL rows across `docker compose down` and `docker compose up`?
Attach a **named Docker volume** (for example `mysql_data:/var/lib/mysql`), which persists outside ephemeral containers unless explicitly wiped with `docker compose down -v`.

### Why shouldn't Docker Compose be used as your production scaling platform?
Docker Compose only manages containers on a **single host machine** without multi-node scheduling, availability-zone failover, or cluster autoscaling.

### How does `spring-boot-docker-compose` help during local IDE development?
When included as a dev dependency in Spring Boot 3.1+, running the app locally from your IDE automatically starts `compose.yaml` containers (`MySQL`, `Redis`) and wires connection properties cleanly.

## Next

Next: **AWS Basics** — Docker and Docker Compose run our containers smoothly on one development laptop; now how do we deploy those containers, databases, Redis caches, and S3 buckets into real multi-zone cloud infrastructure using **AWS** (`VPC`, `EC2/ECS`, `RDS`, `ElastiCache`, `S3`, `ALB`, and `IAM`)?
