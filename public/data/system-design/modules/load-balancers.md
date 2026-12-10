## What and why

So far, our architecture looks like this:

Browser -> DNS -> Spring Boot Server -> MySQL.

In Modules 1, 2, and 3, we traced how a request travels, measured latency and p99 bottlenecks, and built a clean, paginated, idempotent REST API. When traffic is light—say 50 or 200 users—one Spring Boot server handles everything cleanly.

Now suppose traffic grows from 100 users to **10,000**, **100,000**, and eventually **1,000,000** users.

Suppose one Spring Boot server can handle **1,000 requests per second**, and suddenly **2,000 requests per second** arrive during a flash sale. Two things break immediately:

1. **Overload:** Tomcat's 200 worker threads saturate, memory fills with queued requests, CPU hits 100%, and users get slow responses or timeouts.
2. **Single point of failure (SPOF):** Even at low traffic, if that one machine crashes, reboots for an OS patch, or deploys a new JAR, **100% of your users experience downtime**.

Our naive fix is buying a bigger server (**Vertical Scaling**: moving from 4 CPUs to 32 CPUs). That works early on, but machines cost exponentially more as they get huge, hit physical hardware ceilings, and still leave **one** single point of failure.

The better fix is **Horizontal Scaling**: running multiple identical Spring Boot instances side by side. But this creates a new question: how does a browser know whether to call Server 1, Server 2, or Server 3—and how does it avoid a crashed server?

That is what a **Load Balancer** solves. A Load Balancer sits in front of your servers, receives every incoming request, and distributes traffic across healthy instances.

## How a load balancer sits in our architecture

Instead of users talking directly to one application machine, every client sends requests to the Load Balancer's public IP address. The Load Balancer keeps an internal list of backend servers and forwards each request to one of them:

```mermaid
flowchart TD
    U["Users (2,000 req/s)"] --> LB1["Active Load Balancer"]
    LB2["Standby Load Balancer (Failover)"] -.->|"Takes over if Active fails"| LB1
    LB1 -->|"667 req/s"| S1["Spring Boot Instance 1"]
    LB1 -->|"667 req/s"| S2["Spring Boot Instance 2"]
    LB1 -->|"667 req/s"| S3["Spring Boot Instance 3"]
    S1 --> DB[("Shared MySQL")]
    S2 --> DB
    S3 --> DB
```

Walk through the small numbers here:
- **Without a Load Balancer:** `2,000 req/s` crush 1 server whose limit is `1,000 req/s`.
- **With a Load Balancer + 3 servers:** Each Spring Boot instance only sees about `667 req/s`—comfortably inside its `1,000 req/s` ceiling, with room to handle a spike or deploy updates without dropping users.
- **Standby Load Balancer:** What breaks if there is only **one** Load Balancer box? Then the Load Balancer itself becomes a single point of failure! Production systems always run a **redundant pair** (Active + Standby, or active-active across availability zones using DNS / floating IPs) so if the primary balancer fails, traffic shifts automatically.

## Load balancing algorithms

How does the Load Balancer pick `S1`, `S2`, or `S3` for the next incoming request? Several algorithms exist, each fitting a different workload.

### 1. Round Robin
Requests go to each server in repeating sequence: Request 1 -> `S1`, Request 2 -> `S2`, Request 3 -> `S3`, Request 4 -> `S1`.
- **Example:** 6 identical `/users/{id}` calls split cleanly into 2 requests per server.
- **Advantage:** Dead simple to implement and predict; spreads count evenly when requests cost similar work.
- **Disadvantage:** Assumes all servers have equal hardware capacity and every request finishes in roughly the same time.

### 2. Weighted Round Robin
When `S1` is a large 16-CPU machine and `S2`/`S3` are smaller 4-CPU machines, you assign weights (`S1 = 4`, `S2 = 1`, `S3 = 1`). Out of every 6 requests, 4 go to `S1`, 1 goes to `S2`, and 1 goes to `S3`.
- **Advantage:** Matches traffic share to uneven server sizes during hardware upgrades.
- **Disadvantage:** Still ignores whether one server is currently stuck on slow heavy requests.

### 3. Least Connections
The Load Balancer tracks how many open requests each server is currently handling and picks the server with the fewest active connections.
- **Example:** `S1` has 100 active connections (many slow PDF export requests), `S2` has 50, and `S3` has 10. The next request goes straight to `S3`.
- **Advantage:** Prevents piling slow work onto an already busy machine when request durations vary widely.
- **Disadvantage:** Requires the balancer to maintain active connection counts per backend.

### 4. IP Hash
The balancer hashes the client's IP address (`hash(clientIp) % 3`) so the same user IP keeps landing on the same server.
- **Advantage:** Useful when an older legacy app relies on local in-memory cache or sticky routing without shared storage.
- **Disadvantage:** Breaks load balance if thousands of corporate or mobile carrier users share one NAT IP address, and loses stickiness when a server restarts.

## Health checks and zero-downtime restarts

What happens if `Spring Boot Instance 2` crashes or hangs due to an OutOfMemoryError?

Without **health checks**, the Load Balancer stays blind and keeps sending 33% of users to dead `S2`, causing `502 Bad Gateway` errors for 1 in every 3 clicks.

With **active health checks**, the Load Balancer pings each server periodically (for example, `GET /actuator/health` every 5 seconds):

```mermaid
sequenceDiagram
    participant LB as "Load Balancer"
    participant S1 as "Server 1 (Healthy)"
    participant S2 as "Server 2 (Crashed)"
    LB->>S1: "GET /actuator/health"
    S1-->>LB: "200 OK (UP)"
    LB->>S2: "GET /actuator/health"
    S2--xLB: "Timeout / 503"
    Note over LB,S2: "Remove S2 from active pool"
    LB->>S1: "Route user traffic to healthy servers"
```

When `S2` fails 2 or 3 consecutive checks, the Load Balancer removes `S2` from rotation immediately. When `S2` recovers and passes checks again, it rejoins automatically. This also enables **rolling deployments**: take `S2` out, drain in-flight requests cleanly, deploy new code, wait for `200 OK` on `/actuator/health`, then move on to `S1` and `S3` with zero downtime.

## Layer 4 vs Layer 7 load balancing

You will hear engineers mention **L4** and **L7** load balancers (named after layers of the OSI networking model):

- **Layer 4 (Transport Layer — TCP/UDP):** Looks only at IP addresses and port numbers (`srcIp:port -> dstIp:port`). It forwards packets fast without decrypting TLS or reading HTTP URLs. Used when raw packet speed matters most.
- **Layer 7 (Application Layer — HTTP/HTTPS):** Decrypts TLS (TLS termination) and inspects HTTP paths, headers, and cookies. Because it reads the URL, an L7 balancer can route `/api/*` to your Spring Boot pool and `/static/*` to file servers—just like Nginx or AWS Application Load Balancer (ALB).

```mermaid
flowchart TD
    REQ["HTTPS Request (myapp.com/api/orders)"] --> L7["Layer 7 Load Balancer (Reads URL & Headers)"]
    L7 -->|"/api/*"| API["Spring Boot Pool (S1, S2)"]
    L7 -->|"/assets/*"| ST["Static / Asset Server Pool"]
```

## The new problem introduced: stateful sessions break

Load Balancers solve app-server overload and failover—**and immediately introduce a classic bug** if your Spring Boot app stores login state in server memory (`HttpSession`):

1. User logs in. Load Balancer sends Request 1 to `Server 1`. `Server 1` saves `"userId = 42"` in its local RAM.
2. User clicks Profile. Load Balancer picks `Server 3` for Request 2.
3. `Server 3` checks its own RAM—sees nothing—and tells the user **"401 Unauthorized — please log in again!"**

Wait: why not just use sticky sessions so every user stays glued to `Server 1`? Sticky sessions weaken scaling (uneven traffic) and still log everyone out whenever `Server 1` deploys or crashes.

**The clean solution: keep Spring Boot servers stateless.** Store zero user session state in local server RAM and zero uploaded photos on local server disks (`./uploads`). Instead:
- Issue signed **JWT tokens** (checked locally by any server using a shared secret/public key), **or**
- Store session state in a shared **Redis** store accessible by `S1`, `S2`, and `S3`, and store user files in shared **Object Storage** (like S3).

## Spring Boot connection

Making Spring Boot ready to run behind a Load Balancer takes two steps: **stateless config** + **graceful health & shutdown endpoints**.

In `application.properties`:

```properties
# Enable graceful shutdown so in-flight HTTP requests finish before process exits
server.shutdown=graceful
spring.lifecycle.timeout-per-shutdown-phase=30s

# Stateless security (never store HttpSession in server RAM)
# Configured in SecurityFilterChain (below)

# Expose health endpoint for the Load Balancer
management.endpoints.web.exposure.include=health
management.endpoint.health.probes.enabled=true

# Trust X-Forwarded-* headers added by the Load Balancer (HTTPS scheme, real client IP)
server.forward-headers-strategy=framework
```

Line-by-line explanation:
- `server.shutdown=graceful`: When Kubernetes or your deploy script sends SIGTERM to `S2`, Tomcat stops accepting new requests while giving active requests up to `30s` to finish cleanly instead of killing mid-payment.
- `management.endpoint.health.probes.enabled=true`: Activates `/actuator/health/readiness` (is the app ready for traffic?) and `/actuator/health/liveness` (is the JVM alive?).
- `server.forward-headers-strategy=framework`: Ensures Spring Security and controllers read the real user IP (`X-Forwarded-For`) and `https` protocol (`X-Forwarded-Proto`) instead of thinking every user came from the Load Balancer's internal IP over plain HTTP!

And in your Spring Security configuration (Spring Boot 3):

```java
@Bean
SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
    return http
        .sessionManagement(sm -> sm.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
        .build();
}
```

`SessionCreationPolicy.STATELESS` forbids Spring Security from creating an in-memory `HttpSession`, guaranteeing that `S1`, `S2`, and `S3` handle any user interchangeably via JWT or shared token lookup.

## Real-world example

Production web applications commonly pair DNS routing with redundant **Layer 7 Load Balancers** such as **Nginx**, **HAProxy**, or **AWS Application Load Balancer (ALB)** across multiple cloud Availability Zones. If one data center room loses power, health checks detect unreachable instances within seconds and the surviving Load Balancers keep routing traffic to healthy servers in other zones without user intervention.

## Trade-offs

- **Advantages of Horizontal Scaling + Load Balancer:** Scales application capacity linearly by adding servers; eliminates single-server outage; enables zero-downtime rolling deploys; supports smart L7 path routing and TLS offloading.
- **Disadvantages:** Higher machine/cloud cost; extra ~1–2 ms internal network hop; harder debugging (logs are now spread across `S1`, `S2`, `S3`); requires externalizing sessions (`Redis`/JWT) and file uploads; requires a standby Load Balancer so the balancer itself is not a SPOF.
- **Alternative:** **Vertical Scaling** (one bigger machine with more CPU/RAM). Cheaper to operate early on with zero distributed session headaches, until hardware cost or outage risk becomes unacceptable.
- **When to choose:** Add a Load Balancer + at least 2 stateless instances as soon as uptime matters (deploying without dropping active users) or when app CPU/Tomcat threads exceed a single machine's capacity.

## Confusion trap

### Mistake 1: "Adding a Load Balancer and 5 servers fixes all performance problems."
- **Wrong idea:** Scaling Spring Boot scales the whole system indefinitely.
- **Correct idea:** Load Balancers only scale **application servers**. Notice in the first diagram that `S1`, `S2`, and `S3` still talk to the **one shared MySQL database**. If MySQL is already maxed out at `1,000 queries/sec`, adding more app servers will crash MySQL faster.

### Mistake 2: "One Load Balancer guarantees high availability."
- **Wrong idea:** Putting `S1, S2, S3` behind a single Load Balancer means nothing can take the site down.
- **Correct idea:** If you only have one Load Balancer and that single box fails, no user can reach `S1`, `S2`, or `S3`. Production requires an **Active + Standby (or multi-node) Load Balancer** setup.

### Mistake 3: "Sticky sessions solve statelessness cleanly."
- **Wrong idea:** Turning on sticky sessions means we can keep storing login state and files on local server RAM/disk.
- **Correct idea:** Whenever a server restarts during a deploy or crashes, every user pinned to that server still loses their session or uploaded files.

## Interview tip

**Interviewer question:** *"Our Spring Boot server is hitting 100% CPU under traffic spikes and goes down every time we deploy. How do you fix it?"*

**Strong answer:**
*"Run multiple **stateless** Spring Boot instances behind a **Layer 7 Load Balancer** (such as Nginx or AWS ALB) configured with active **`/actuator/health` checks** and **graceful shutdown**."*

Immediately cover three details interviewers listen for:
1. **Redundancy for the balancer:** Run an active-standby pair (or multi-AZ cloud ALB) so the Load Balancer is not a single point of failure.
2. **Statelessness:** Move login state to JWT or shared Redis sessions and uploads to Object Storage.
3. **Database check:** Remind the interviewer that scaling app servers increases read/write pressure on the shared MySQL instance—leading straight into Caching and Database Replication.

## Key takeaways

1. A **Load Balancer** distributes incoming requests across multiple backend servers to increase capacity and remove the single-server failure risk.
2. **Horizontal scaling** (adding more machines) scales further and handles crashes better than **vertical scaling** (buying one giant machine).
3. **Round Robin** works for uniform requests; **Weighted Round Robin** handles unequal server sizes; **Least Connections** shines when some requests take much longer than others.
4. **Health checks** (`/actuator/health`) automatically pull crashed instances out of rotation and enable zero-downtime rolling deploys.
5. **Layer 4** routes fast by IP/port; **Layer 7** reads HTTP URLs and headers for smart routing and TLS termination.
6. The Load Balancer itself must have a **standby/redundant setup**, or it becomes a single point of failure.
7. Servers behind a Load Balancer must be **stateless**—use JWT or shared Redis instead of local `HttpSession` RAM.
8. Load Balancers scale application servers, **not** the shared database underneath them.

## Quick check

### Why must application servers behind a Load Balancer be stateless?
Because consecutive requests from the same user can land on different servers (`S1`, then `S3`). If login state or uploaded files live in one machine's local RAM or disk, other servers will treat the user as logged out or missing data, and deployments will wipe active sessions.

### Why is Least Connections often better than Round Robin for uneven workloads?
Round Robin assumes every request takes similar work. If `S1` is stuck running 20 heavy report exports while `S3` is nearly idle, Least Connections routes new quick requests to `S3` instead of blindly piling more onto `S1`.

### What happens if you run only one Load Balancer in front of three Spring Boot servers?
The Load Balancer itself becomes a **single point of failure**. Even if `S1`, `S2`, and `S3` are completely healthy, a crash on that single Load Balancer cuts off 100% of user traffic—so production setups use a standby or multi-node balancer.

### How does Layer 7 load balancing differ from Layer 4?
Layer 4 balances strictly by IP address and TCP/UDP port without reading HTTP contents. Layer 7 understands HTTP, terminates TLS, and can inspect paths (`/api` vs `/images`) or headers to route requests to different server pools.

### What does `server.shutdown=graceful` do in Spring Boot during a deployment?
When the instance receives a shutdown signal, Tomcat stops accepting new requests while allowing currently running requests up to the configured timeout (`30s`) to complete cleanly instead of breaking active API calls mid-response.

### If MySQL is the bottleneck at 1,000 req/s, will adding a Load Balancer and 4 Spring Boot instances help?
No—it can hurt. The 4 app instances can push even more concurrent connections and queries into the exact same single MySQL server, worsening lock waits and timeouts until you reduce DB load with caching or replicas.

## Next

**Module 5: Caching and Redis** — Now that multiple stateless Spring Boot servers behind a Load Balancer can handle `10,000 req/s`, how do we stop every single one of those requests from hammering our `1,000 req/s` MySQL database?
