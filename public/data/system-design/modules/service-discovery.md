## What and why

In our previous lesson on Monolith vs Microservices, we saw how extracting `Payment Service` from a monolith turns an in-memory Java method call into a network request (`POST http://.../charge`).

Now a practical headache hits immediately. In the old monolith, Spring knew the exact method address in RAM. Once `Payment Service` runs as **4 auto-scaling containers** in the cloud, those containers scale up to 10 pods during evening traffic, crash and restart at random times, and receive brand-new IP addresses (`10.0.2.14`, `10.0.2.88`, `10.0.5.3`) every single time!

What breaks if `Order Service` puts `payment.url=http://10.0.2.14:8080` inside `application.yml`? The moment that container restarts or scales down, `10.0.2.14` disappears and every checkout fails—and even if it stays alive, your `Order Service` ignores the other 3 healthy `Payment` containers sitting idle!

**Service Discovery** solves this by tracking live healthy instances dynamically so callers find them by logical name (like `payment-service`) instead of brittle IP addresses. What new problem does this create? You must now keep that registry accurate and available—and handle the brief window where a registry still lists a crashed instance before noticing it died.

## How a Service Registry works step by step

Think of calling a colleague whose mobile number changes whenever they swap SIM cards. Instead of writing a fixed phone number on paper, you look up `"Payment Desk"` in a **live company directory** that automatically updates whenever a phone signs onto or leaves the network.

Every **Service Registry** runs the same three-step lifecycle:

1. **Register on startup:** When a new `Payment` container boots and passes its Spring Boot `/actuator/health` readiness check, it sends a request to the Registry: *"Hi, I am `payment-service` at `10.0.2.14:8080`."*
2. **Send heartbeats:** Every `30 seconds` (an assumption; varies by tool), the instance sends a tiny `"I am alive"` heartbeat (or the platform probes its `/health` endpoint).
3. **Deregister or evict on failure:** On graceful shutdown, the instance sends *"Remove me"* before stopping Tomcat. If it crashes abruptly (`kill -9` or power loss), the Registry misses 3 heartbeats (for example, `90 seconds`) and automatically **evicts** `10.0.2.14:8080` from the directory.

## Client-Side vs Server-Side discovery

There are two ways a caller (`Order Service`) turns `"payment-service"` into a real IP address and picks one healthy instance:

### Option 1 — Client-Side Discovery

Here, the **calling service itself** asks the Registry for the full list of live `payment-service` IPs (`[10.0.2.14, 10.0.2.19, 10.0.3.8]`), caches that list locally in RAM, and uses a client-side load-balancing library (like round-robin) to pick one directly. Classic example: **Netflix Eureka + Spring Cloud LoadBalancer**.

```mermaid
flowchart TD
    P1["Payment Pod 1 (10.0.2.14)"] -->|"1. Register + Heartbeat"| Reg[("Service Registry (Eureka)")]
    P2["Payment Pod 2 (10.0.2.19)"] -->|"1. Register + Heartbeat"| Reg
    Ord["Order Service (+ Client LB Cache)"] -->|"2. Poll list for payment-service"| Reg
    Ord -->|"3. Direct call (round-robin)"| P1
    Ord -->|"3. Direct call (round-robin)"| P2
```

- **Advantage:** Zero extra network proxy hop on every request; callers talk straight to pods and can apply smart custom routing (such as preferring same-zone pods).
- **Disadvantage:** Every microservice needs discovery client libraries compiled in (tricky if one service uses Java, another uses Go, and another uses Python), and each caller holds a local cache that can be `30 seconds` stale!

### Option 2 — Server-Side Discovery

Here, `Order Service` stays completely dumb about registries and instance lists! It just calls one stable logical DNS name or Load Balancer endpoint—for example, `http://payment-service:8080`—and **the infrastructure platform** (AWS Application Load Balancer, Nginx, or a **Kubernetes Service** via `kube-proxy` / CoreDNS) resolves and forwards the request to one healthy backend pod.

```mermaid
flowchart TD
    Ord["Order Service (zero registry library)"] -->|"1. Call http://payment-service:8080"| LB["Platform LB / K8s Service"]
    Reg[("Platform Control Plane / CoreDNS")] -->|"Keeps endpoints updated"| LB
    LB -->|"2. Route to healthy pod"| P1["Payment Pod 1"]
    LB -->|"2. Route to healthy pod"| P2["Payment Pod 2"]
```

- **Advantage:** Works identically across **every programming language** (Java, Node, Go, Python) with zero client discovery libraries inside your application code.
- **Disadvantage:** Adds a network/load-balancer hop (though kernel/eBPF routing in modern Kubernetes adds near-zero latency), and you depend heavily on your cloud or Kubernetes platform.

## Failure cases: stale caches, JVM DNS caching, and registry outages

Even with Service Discovery, three production glitches happen regularly:

1. **Stale list hits a dead pod:** Suppose `Payment Pod 2` crashes at second `0`. Between second `0` and second `90`, while the registry waits for missed heartbeats and `Order Service`'s local cache refreshes, `Order Service` still sends requests to dead `Pod 2`! Fix: always pair discovery with **short connection timeouts** (`500 ms`), **idempotent retries** (retry onto `Pod 1`), and **circuit breakers**.
2. **Registry temporary outage:** What if the Registry itself restarts for 2 minutes? Good client-side registries let `Order Service` keep using its **last known cached IP list** (and in Eureka, **self-preservation mode** pauses mass evictions if >15% of heartbeats vanish suddenly during a network blip so a flaky switch does not wipe out healthy servers!).
3. **Aggressive DNS caching:** Server-side discovery via DNS (`payment-service.internal`) can break if an old HTTP client or JVM caches one resolved IP forever! Ensure low DNS TTL (`5–30s`) or Kubernetes virtual cluster IPs (where the Service VIP itself stays constant while `iptables`/`IPVS` updates backend pods seamlessly).

```mermaid
sequenceDiagram
    participant Ord as Order Service
    participant Reg as Service Registry
    participant P2 as Payment Pod 2 (crashes)
    participant P1 as Payment Pod 1 (healthy)
    Note over P2: Pod 2 crashes abruptly!
    Ord->>P2: Call cached IP (connect timeout)
    P2--xOrd: Connection refused!
    Note over Ord: Fail fast & retry next instance
    Ord->>P1: Retry idempotent request
    P1-->>Ord: 200 OK
    Reg->>Reg: Evict Pod 2 after missed heartbeats
    Reg-->>Ord: Next poll returns [Pod 1] only
```

## Spring Boot connection

Which Spring Boot setup you write depends on where you deploy!

### Case A — Running on Kubernetes (Server-Side Discovery, recommended default)

On Kubernetes, creating a `Service` named `payment-service` automatically registers healthy Pods matching its label selector into CoreDNS (`http://payment-service:8080`). You need **no Eureka server and zero extra Spring Cloud registry dependencies**!

```yaml
# application.yml inside order-service (deployed on Kubernetes)
services:
  payment:
    base-url: http://payment-service:8080
```

```java
@Configuration
public class HttpClientConfig {

    @Bean
    public RestClient paymentRestClient(@Value("${services.payment.base-url}") String baseUrl) {
        return RestClient.builder()
            .baseUrl(baseUrl)
            .build();
    }
}
```

Line by line:
- `http://payment-service:8080` looks like a fixed URL, yet it points to a **Kubernetes Service virtual IP / DNS name** backed dynamically by whatever `payment` pods currently pass readiness probes—never a single pod IP!

### Case B — Self-managed VMs / Spring Cloud Netflix Eureka (Client-Side Discovery)

When running VMs or containers outside Kubernetes without platform DNS routing, add `spring-cloud-starter-netflix-eureka-client` (plus `spring-cloud-starter-loadbalancer`):

```yaml
spring:
  application:
    name: payment-service
eureka:
  client:
    service-url:
      defaultZone: http://eureka-1:8761/eureka/
```

```java
@Configuration
public class DiscoveryClientConfig {

    @Bean
    @LoadBalanced
    public RestClient.Builder loadBalancedRestClientBuilder() {
        return RestClient.builder();
    }
}
```

```java
// Inside OrderService calling by registered spring.application.name:
PaymentResponse res = restClientBuilder.build()
    .post()
    .uri("http://payment-service/payments")
    .body(req)
    .retrieve()
    .body(PaymentResponse.class);
```

Line by line:
- `spring.application.name: payment-service` is the exact logical name registered in Eureka.
- `@LoadBalanced` tells Spring Cloud LoadBalancer to intercept `"payment-service"` in the URL, fetch live IPs from Eureka's client cache, and round-robin across healthy instances automatically.

## Real-world example

- **Kubernetes Services & CoreDNS:** Nearly every modern cloud-native team deploys microservices onto Kubernetes, where a Kubernetes `Service` watches Pod readiness probes (`/actuator/health/readiness`) and maintains a stable virtual IP + DNS record (`order-service.prod.svc.cluster.local`), replacing standalone Java registries like Eureka cleanly across polyglot services.
- **Netflix Eureka & Consul:** Pioneered when Netflix scaled thousands of ephemeral AWS EC2 instances before container orchestrators existed; **HashiCorp Consul** similarly provides multi-language discovery backed by a **Raft** consensus cluster (connecting straight back to our Stage 2 Consensus lesson!).

## Trade-offs

| Discovery Model | Advantages | Disadvantages | When to choose |
| :--- | :--- | :--- | :--- |
| **Platform / Server-Side (Kubernetes DNS, AWS ALB)** | Language-agnostic; zero client SDK bloat; simple `RestClient` URLs | Relies on platform/LB layer; extra hop on external LBs | Default choice whenever deploying on Kubernetes, ECS, or cloud platforms |
| **Client-Side (Eureka + Spring Cloud LoadBalancer)** | Direct 1-hop pod-to-pod calls; smart client zone routing; works on raw VMs | Requires client library per language; local client cache adds brief staleness | Pure Java/Spring Cloud stacks on raw VMs without Kubernetes |

## Confusion trap

### Mistake 1: Hardcoding instance IP addresses in config files
**Wrong idea:** "Keeping `10.0.2.14:8080,10.0.2.19:8080` in `application.yml` is fine because we only have two servers."
**Correct idea:** Auto-scaling, container restarts, and rolling deploys replace instance IPs constantly. Always route through a logical service name backed by a registry or platform Service.

### Mistake 2: Adding Netflix Eureka blindly inside Kubernetes
**Wrong idea:** "Spring Microservices tutorials always start with a Eureka Server, so I must deploy Eureka inside Kubernetes too."
**Correct idea:** Kubernetes already includes built-in Service Discovery (CoreDNS + Endpoints + health checks). Running Eureka *inside* Kubernetes duplicates work, adds another stateful cluster to maintain, and ignores non-Java services. Use platform discovery first unless a specific feature demands Eureka.

### Mistake 3: Assuming a registry instantly prevents failed calls when a pod dies
**Wrong idea:** "Once Service Discovery exists, callers will never hit a dead instance."
**Correct idea:** Heartbeat intervals (`30s`) and client polling caches (`30s`) mean registries lag behind crashes by seconds to a minute. Always pair discovery with readiness probes, short connect timeouts, idempotent retries, and circuit breakers.

## Interview tip

If asked: **"How do microservices find each other when instances scale up, crash, and change IP addresses?"**

Give a modern, practical answer:
> First check what the deployment platform already gives you: on **Kubernetes or cloud container platforms**, use **server-side service discovery**—each service gets a stable virtual IP/DNS name (`http://payment-service:8080`) updated automatically from pod readiness probes. When running on raw VMs without platform discovery, use a **service registry** like Consul or **Netflix Eureka** with **client-side discovery** (`@LoadBalanced` in Spring Cloud LoadBalancer), where instances register on startup and send heartbeats. Because cached instance lists can be briefly stale on crashes, always pair discovery with short connect timeouts and idempotent retries.

Follow-up question to expect:
- *"What happens if the Service Registry itself becomes temporarily unreachable?"* Callers fall back to their cached local instance map (and Eureka's self-preservation mode avoids wiping instances during short network glitches).

## Key takeaways

1. Ephemeral cloud containers constantly change IPs, so services must never hardcode instance IP addresses.
2. A **Service Registry** tracks live instances through startup registration, periodic heartbeats, graceful deregistration, and missed-heartbeat eviction.
3. In **client-side discovery** (Eureka + Spring Cloud LoadBalancer), the caller pulls the instance list, caches it, and chooses an instance directly.
4. In **server-side discovery** (Kubernetes Service / CoreDNS / Cloud LB), the caller hits one stable logical DNS name or VIP while the platform routes to healthy pods.
5. Prefer **platform-native discovery** (such as Kubernetes Services) before deploying and operating an extra Eureka registry cluster.
6. Registries lag behind abrupt crashes during heartbeat/polling intervals, so always combine discovery with readiness probes, short timeouts, and retries.
7. Registries like Consul use Raft consensus internally so the directory itself never splits its view of live services.

## Quick check

### What does a service registry store?
It stores the current network addresses (IP and port), health status, and metadata (such as zone or version) of all live, registered instances for each logical service name.

### How does Kubernetes handle service discovery without Eureka?
Kubernetes assigns every Service a stable DNS name and virtual cluster IP, automatically keeping backend endpoints synced with live pods that pass their readiness health probes.

### What is the difference between client-side and server-side service discovery?
In client-side discovery, the caller queries the registry and picks a target IP locally; in server-side discovery, the caller sends traffic to one stable load balancer or DNS endpoint and the platform picks a healthy target.

### Why should you never hard-code instance IPs in `application.yml`?
Because auto-scaling, rolling deployments, and machine restarts assign brand-new IP addresses constantly, causing instant outages when an old IP disappears.

### Why can a caller still hit a dead pod even with service discovery enabled?
Because registries wait for missed heartbeats before evicting crashed pods and client caches poll periodically, creating a brief staleness window handled by fast timeouts and idempotent retries.

### What is Eureka self-preservation mode?
A safety safeguard where Eureka stops evicting instances if a sudden drop in heartbeats exceeds a threshold (suggesting a network partition rather than every service crashing simultaneously).

## Next

Next: **API Gateway** — internal services can now locate and talk to each other dynamically, yet external mobile apps and browsers still should not connect straight to 15 internal microservices or duplicate login checks, CORS, and rate limiting inside every Spring Boot app. How does a single front-door **API Gateway** protect and simplify everything?
