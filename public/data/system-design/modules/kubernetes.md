## What and why

In our previous lesson on AWS Basics, we placed stateless app containers across multiple Availability Zones inside private VPC subnets. Now imagine running **8 microservices**, each scaled to **6 Docker containers** (`48` containers total) across **10 AWS EC2 worker servers**.

Manual shell scripts and single-host `docker compose` fall apart immediately here:
1. If Worker Server #4 crashes at 2:30 AM taking `5` `order-service` containers with it, who automatically schedules 5 replacements onto healthy servers?
2. If you release `order-service:v2`, how do you swap containers one by one—waiting until each new JVM finishes booting Spring Boot *before* sending user traffic—and pause automatically if `v2` crashes on startup?

**Kubernetes (K8s)** solves this by acting as a cluster-wide **container orchestrator**—treating 10 separate machines as one unified pool of CPU and RAM, maintaining your desired replica counts continuously, handling internal service discovery, and managing zero-downtime rolling updates. What new problem does Kubernetes create? Operating Kubernetes clusters (`control plane`, `etcd`, `Ingress`, `YAML` manifests, resource tuning) carries real complexity that slows down tiny 2-person teams unnecessarily!

## Pods, Deployments, Services, and Ingress step by step

Think of an airport operations control tower: you state *"Keep 3 `order-service` planes flying safely,"* and the tower monitors live telemetry continuously—launching replacements whenever one plane lands for maintenance or breaks down.

Learn Kubernetes' four foundational building blocks:

1. **Pod:** The smallest deployable unit in Kubernetes—wrapping your **1 running Docker container** (and occasionally a tiny sidecar helper like a log/proxy agent) with its own temporary Pod IP (`10.244.1.18`). Pods are **mortal**: when a Pod dies or updates, Kubernetes creates a brand-new Pod with a brand-new IP rather than repairing the old one!
2. **Deployment:** The manager declaring **desired state** (for example: *"Keep `3` healthy replicas of `myorg/order-service:v1.4` running at all times"*). If Node 2 crashes killing 1 Pod, the Deployment notices `2 != 3` and immediately launches a replacement Pod on Node 5!
3. **Service (`ClusterIP`):** Since Pod IPs change constantly, a **Service** provides **one stable virtual IP + internal DNS name** (e.g., `http://order-service:8080`) that load-balances automatically across *only* currently healthy, ready Pods—remember our Stage 3 **Service Discovery** lesson!
4. **Ingress:** The cluster's Layer-7 HTTP/HTTPS front door (backed by NGINX/ALB/Envoy) mapping external URLs like `https://api.shop.com/orders/**` onto internal Services (`order-service:8080`).

```mermaid
flowchart TD
    Ext["External Users"] --> Ing["Ingress Controller (api.shop.com)"]
    Ing -->|"/orders/**"| Svc["Service: order-service (Stable DNS & VIP)"]
    Svc --> P1["Pod 1 (v1.4)"]
    Svc --> P2["Pod 2 (v1.4)"]
    Svc --> P3["Pod 3 (v1.4)"]
    Dep["Deployment (replicas: 3)"] -.->|"Maintains & updates"| P1
    Dep -.->|"Maintains & updates"| P2
    Dep -.->|"Maintains & updates"| P3
```

## Liveness vs Readiness probes and zero-downtime rollouts

Notice two health questions every Spring Boot pod must answer inside Kubernetes (`Kubelet` probes):

- **Readiness Probe (`/actuator/health/readiness`):** *"Is this Pod ready to receive live user requests right now?"*
  - A Spring Boot JVM needs `8–15 seconds` to initialize Spring context and HikariCP DB pools. Until Readiness returns **`200 OK`**, Kubernetes **keeps the Pod's IP OUT of the Service load balancer** so users never see `Connection refused`! If a Pod temporarily gets overwhelmed or loses Redis, failing Readiness pauses traffic cleanly without killing the JVM!
- **Liveness Probe (`/actuator/health/liveness`):** *"Is this container deadlocked or hopelessly stuck?"*
  - If Liveness fails repeatedly (say, 3 consecutive timeouts), Kubelet **kills and restarts** the container completely! Never point Liveness at external DBs like MySQL—if MySQL blinks for 5 seconds, having Liveness restart all 20 Spring Boot pods simultaneously makes an outage much worse!

Watch how **Readiness probes power Zero-Downtime Rolling Deployments**:

```mermaid
sequenceDiagram
    participant Dep as Deployment Controller
    participant Svc as K8s Service Endpoints
    participant V1 as Old Pod (v1.4)
    participant V2 as New Pod (v1.5)
    Note over Svc,V1: V1 serves 100% of live traffic cleanly
    Dep->>V2: Start New Pod v1.5
    Dep->>V2: Poll /actuator/health/readiness
    V2-->>Dep: 503 Unavailable (still booting Spring...)
    Note over Svc,V2: Service keeps V2 OUT of rotation!
    V2-->>Dep: 200 OK (Spring ready!)
    Dep->>Svc: Add V2 to Service & drain V1 gracefully (SIGTERM)
    Note over V1: Finishes in-flight requests, then exits cleanly!
```

## Resource requests, limits, and HPA autoscaling

Two CPU/RAM settings prevent noisy pods from crashing neighbors on shared worker nodes:
- **`requests` (`cpu: 250m`, `memory: 512Mi`):** Guaranteed minimum resources Kubernetes uses when choosing which EC2 worker node can fit the Pod.
- **`limits` (`memory: 1Gi`):** Hard ceiling! If a leaky Pod allocates past `1Gi`, the Linux kernel **OOMKills** only that Pod so sibling pods on the same VM survive! Always match JVM `-XX:MaxRAMPercentage=75.0` to the Pod memory `limit`.

Pair Deployments with a **HorizontalPodAutoscaler (HPA)** (`minReplicas: 2`, `maxReplicas: 20`, `targetCPU: 70%`) to scale Pod counts automatically up and down with traffic—and note Kubernetes cannot fix a broken **stateful** singleton app storing sessions in local JVM RAM (`use Redis!`), because spinning up 10 pods breaks local session affinity!

```mermaid
flowchart TD
    Probe{"Kubernetes Health Check"} -->|"Readiness fails"| Stop["Remove Pod from Service traffic (Wait to recover)"]
    Probe -->|"Liveness fails"| Kill["Restart Pod Container cleanly"]
    Load["CPU / Traffic spikes > 70%"] --> HPA["HPA scales Deployment: 3 -> 8 Pods"]
```

## Spring Boot connection

Spring Boot 2.3+ / 3.x natively understands Kubernetes probes and **graceful shutdown** right inside `application.yml`:

```yaml
# application.yml inside Spring Boot microservice
server:
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
management:
  endpoint:
    health:
      probes:
        enabled: true
  health:
    livenessstate:
      enabled: true
    readinessstate:
      enabled: true
```

And the matching **Kubernetes `Deployment` + `Service` manifest (`k8s/order-deployment.yaml`)**:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-service
spec:
  replicas: 3
  selector:
    matchLabels:
      app: order-service
  template:
    metadata:
      labels:
        app: order-service
    spec:
      containers:
        - name: order-service
          image: myorg/order-service:v1.5
          ports:
            - containerPort: 8080
          resources:
            requests:
              cpu: "250m"
              memory: "512Mi"
            limits:
              memory: "1Gi"
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            initialDelaySeconds: 10
            periodSeconds: 5
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: 8080
            initialDelaySeconds: 30
            periodSeconds: 10
```

Line by line:
- `server.shutdown: graceful` stops accepting *new* requests on `SIGTERM` during a rolling deploy while allowing in-flight checkouts up to `20s` to finish cleanly before JVM exits!
- `management.endpoint.health.probes.enabled: true` activates dedicated `/actuator/health/liveness` and `/actuator/health/readiness` endpoints.
- `initialDelaySeconds: 10` (readiness) and `30` (liveness) prevent Kubelet from killing slow-starting JVMs while Spring Boot initializes!
- `resources.requests` (`512Mi`) and `limits` (`1Gi`) match JVM heap tuning cleanly so pods schedule safely and never get unpredictably evicted.

## Real-world example

During a midday release on a production EKS/GKE cluster running `order-service` (`replicas: 6`), the Deployment spins up `v1.5` pods first; **none** receive live checkout traffic until `/actuator/health/readiness` turns `200 OK` after warming Tomcat and HikariCP. Only after `v1.5` proves healthy does Kubernetes remove `v1.4` pods from the Service, send `SIGTERM`, wait for active requests to drain cleanly, and retire `v1.4` with zero user-visible errors!

## Trade-offs

| Platform | Advantages | Disadvantages | When to choose |
| :--- | :--- | :--- | :--- |
| **Kubernetes (EKS / GKE / AKS)** | Portable across clouds; rich self-healing, rolling updates, Service DNS, HPA autoscaling, multi-team ecosystem | Steep learning curve (YAML, Ingress, RBAC, etcd/cluster upgrades); heavy overhead for small apps | 5+ microservices, multi-team orgs, custom GPU/batch workloads, multi-cloud portability |
| **Managed Container PaaS (AWS ECS / Cloud Run / Render / Vercel)** | Zero cluster control-plane ops; deploys in minutes; built-in TLS & scaling | Less ecosystem flexibility; tied slightly more to host vendor | 1–5 services, startups, small teams prioritizing shipping features over ops |

## Confusion trap

### Mistake 1: Assuming Kubernetes magically scales stateful or poorly designed apps
**Wrong idea:** "Let's deploy our monolith holding user login sessions in local JVM `HttpSession` maps onto Kubernetes with `replicas: 10` so it scales!"
**Correct idea:** Kubernetes routes requests across all 10 pods—so User A logs into Pod 1 and hits Pod 4 on the next click (**401 logged out!**). Apps must still follow stateless design (sessions in Redis, uploads in S3, cron locks via ShedLock) before horizontal pod scaling works!

### Mistake 2: Making the Liveness probe fail when downstream MySQL/Redis blinks
**Wrong idea:** "Make `/actuator/health/liveness` query MySQL so unhealthy DB pods restart automatically!"
**Correct idea:** If MySQL blips for 6 seconds, failing **Liveness** causes Kubernetes to kill and reboot ALL 20 Spring Boot pods simultaneously—turning a 6-second glitch into a 5-minute cold-boot outage! Keep external dependency checks strictly on **Readiness** (or separate monitoring), reserving Liveness strictly for broken internal JVM state (`LivenessState.CORRECT`).

### Mistake 3: Using Kubernetes for a tiny 2-service MVP on Day 1
**Wrong idea:** "Every modern backend must run on Kubernetes from the very first commit."
**Correct idea:** Managing K8s clusters, Ingress controllers, Helm charts, and RBAC takes serious engineering time. For a small modular monolith or 2–3 services, managed platforms like Cloud Run, AWS ECS, Railway, or Vercel ship 5x faster!

## Interview tip

Demonstrate **pragmatic maturity** by pairing Kubernetes strengths with when to avoid overkill:
> **Kubernetes** runs containerized microservices at scale using **Deployments** (maintaining replica counts and zero-downtime rolling updates), **Services** (stable DNS + load balancing across ephemeral Pods), **Ingress** (external HTTP routing), and **HPAs** (autoscaling). For Spring Boot, I configure `server.shutdown: graceful`, memory limits matching `-XX:MaxRAMPercentage`, and separate **`/actuator/health/readiness`** (gating live traffic until booted) from **`/actuator/health/liveness`** (restarting deadlocked JVMs without cascading on DB blips). And crucially—for a small 1–2 service team, I explicitly recommend simpler managed platforms like ECS or Cloud Run before taking on K8s operational complexity.

Follow-up question to expect:
- *"What happens during a rolling update if a Spring Boot pod takes 12 seconds to start?"* Readiness probe blocks Service traffic during those 12 seconds until `200 OK`, while `graceful` shutdown lets old pods finish in-flight requests!

## Key takeaways

1. A **Pod** runs container instances with ephemeral IPs; a **Deployment** guarantees desired replica counts and smooth rolling updates.
2. A **Service** gives changing Pods one stable internal DNS name (`http://order-service:8080`) and load balances across healthy targets; **Ingress** exposes external HTTPS routes.
3. **Readiness probes** control *when a Pod enters Service traffic* (holding traffic during JVM startup); **Liveness probes** decide *when Kubelet restarts a stuck container*.
4. Never tie **Liveness** to external DB health, or minor DB blips will reboot your entire application fleet simultaneously.
5. Configure Spring Boot **`server.shutdown: graceful`**, Actuator K8s health probes, and container memory `requests`/`limits` paired with `-XX:MaxRAMPercentage`.
6. Kubernetes still requires **stateless app design** (externalize sessions to Redis and files to S3) and is often overkill for small early-stage apps compared to ECS/Cloud Run/PaaS.

## Quick check

### What does a Kubernetes Deployment do?
It declares the desired state (container image version and replica count), automatically launches replacement Pods whenever nodes or containers crash, and orchestrates controlled zero-downtime rolling updates.

### What does a Readiness probe control vs a Liveness probe?
**Readiness** controls whether a Pod is added to the Service's load-balancing pool to receive user traffic (blocking calls until Spring finishes booting); **Liveness** detects frozen/broken containers so Kubelet kills and restarts them.

### Why shouldn't Liveness probes fail when an external database temporarily disconnects?
Failing Liveness restarts every application Pod at once; a brief 5-second database hiccup triggers a massive simultaneous JVM restart storm across the cluster.

### What role does a Kubernetes Service play for ephemeral Pods?
Because Pods are replaced with new IP addresses on every crash or deploy, a Service exposes one stable virtual IP and DNS hostname (`order-service:8080`) tracking ready Pods automatically.

### Why is `server.shutdown: graceful` important during Kubernetes rolling updates?
When Kubernetes sends `SIGTERM` to retire an old Pod, graceful shutdown stops accepting *new* connections while letting in-flight HTTP checkouts finish cleanly instead of cutting TCP sockets mid-request.

### Can Kubernetes make a stateful monolith using in-memory `HttpSession` scale horizontally by itself?
No. Without externalizing state (like moving sessions to Redis and uploads to S3), load-balancing requests across multiple Pods logs users out whenever they hit a different Pod.

## Next

Next: **CI/CD** — the final module in our entire 51-lesson System Design course! Kubernetes orchestrates containers reliably once built and pushed, so how does **CI/CD** automate compiling, testing, building immutable tagged images, running preview deployments, rolling out canary releases, and keeping database migrations safe to roll back?
