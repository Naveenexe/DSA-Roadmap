## What and why

In our previous lesson on Service Communication and Feign Client, we tuned explicit timeouts (`readTimeout: 3000`) alongside database pools, Redis cluster hosts, and Kafka topics. Now imagine maintaining **10 separate Spring Boot microservices** across **4 environments** (`local`, `dev`, `staging`, `prod`).

That gives `40` separate `application.yml` setups! Suppose security rotates a token endpoint, or you need to raise `Order Service`'s Feign read timeout from `3000 ms` to `4500 ms` in `prod` without changing Java code.

What breaks if every service bundles static settings inside its own JAR?
1. Changing a simple timeout or feature toggle forces **rebuilding and redeploying** services (and updating 10 Git repos if shared settings change).
2. Different environments drift accidentally (`staging` tests with pool size `50` while `prod` silently runs `10`).
3. Worst of all: developers accidentally commit database passwords or API keys straight into `application-prod.yml` in plain Git!

A **Config Server** (or platform-native config/secret stores) centralizes non-secret settings per application and environment profile so the **exact same JAR/container image** runs safely everywhere. What new problem does this create? The Config Server itself becomes startup-critical infrastructure, and changing a Git file still leaves running JVMs using old in-memory values unless refreshed explicitly!

## How centralized configuration works step by step

Think of a chain of coffee shops across India. Instead of baking prices onto every metal wall sign when coffee beans get pricier, every branch downloads its daily price list (`menu-prod.json`) from one central headquarters board when opening in the morning—while keeping the store safe combination locked inside a separate **physical safe** (a Secret Manager), never pinned on the public board!

```mermaid
flowchart TD
    Git[("Git Config Repo (non-secret YAML)")] --> CS["Config Server (HA)"]
    CS -->|"Config on boot / refresh"| A["User Service"]
    CS -->|"Config on boot / refresh"| B["Order Service"]
    SM[("Secret Manager (Vault / AWS Secrets)")] -->|"Encrypted passwords & keys"| A
    SM -->|"Encrypted passwords & keys"| B
```

Trace the precedence and loading steps when `order-service` starts with `--spring.profiles.active=prod`:

1. `order-service` starts up and contacts `Config Server` (`http://config-server:8888/order-service/prod`).
2. `Config Server` reads a central **Git config repository** (versioned, code-reviewed, auditable history!) and merges files cleanly from general to specific:
   - `application.yml` (shared defaults across all services: Kafka brokers, metrics prefix)
   - `order-service.yml` (Order-specific defaults across all environments)
   - `order-service-prod.yml` (**highest priority** production overrides: larger DB pool, `prod` Redis hosts)
3. Separately, sensitive credentials (MySQL passwords, Stripe secret keys, JWT signing keys) come from a **Secret Manager** (HashiCorp Vault, AWS Secrets Manager, or Kubernetes Secrets backed by KMS encryption), **never** plaintext Git!
4. Notice why keeping the JAR environment-free matters: the **exact same build artifact** promoted from `staging` runs in `prod` with zero code recompile—only the profile and external secrets change!

## Refreshing live settings without restarting pods

A classic surprise awaits newcomers: **editing a YAML value in Git does NOT automatically update running Spring Boot apps!** Spring reads `application.yml` once at startup and injects `@Value` strings into singleton beans sitting in RAM.

To update a running Spring Boot service dynamically without restarting pods:

```mermaid
sequenceDiagram
    participant Dev as Operator / CI
    participant Git as Git Config Repo
    participant CS as Config Server
    participant Ord as Order Service (@RefreshScope)
    Dev->>Git: 1. Commit readTimeout = 4500ms
    Dev->>Ord: 2. POST /actuator/refresh (or Spring Cloud Bus event)
    Ord->>CS: 3. Fetch latest order-service/prod config
    CS-->>Ord: 4. Return updated properties
    Note over Ord: Re-initialize only @RefreshScope beans cleanly
```

Step by step:
1. Operator commits `app.checkout.max-retries=5` in Git.
2. Either a webhook/operator calls `POST /actuator/refresh` on `Order Service` (for 1 pod) **or** sends one `POST /actuator/busrefresh` (**Spring Cloud Bus** over Kafka/RabbitMQ) so **all 20 pods** refresh simultaneously!
3. Spring compares old vs new properties and destroys + lazily recreates beans annotated with **`@RefreshScope`** (or binds mutable `@ConfigurationProperties`).
4. Crucial catch: core infrastructure beans like `HikariDataSource` connection pools or `static` constants rarely rewire safely mid-flight—for pool sizes or datasource URLs, a clean rolling pod restart is safer than hot refresh!

## Failure modes and Kubernetes alternatives

Centralizing configuration solves config drift, yet introduces two operational questions:

1. **What if Config Server is down when `Order Pod 5` boots during a traffic spike?** If Config Server goes offline or restarts, a brand-new autoscaled pod fails startup (`fail-fast`) or boots with missing settings! Mitigation: deploy **2+ stateless Config Server replicas** behind a service VIP/load balancer, configure client boot retries (`fail-fast=true` with backoff retries so pods never boot silently with half-loaded defaults!), and ensure Git host outages don't block Config Server (`clone-on-start` local cache).
2. **Do you even need a custom Config Server on Kubernetes?** On **Kubernetes**, the platform already includes **`ConfigMap`** (for non-secret YAML/env vars) and **`Secret`** (paired with External Secrets Operator syncing from AWS Secrets Manager / Vault). Using Kubernetes native `ConfigMap`s eliminates maintaining a separate Java Config Server—and Spring Boot 3+ natively supports `spring.config.import=configtree:/etc/config/`!

```mermaid
flowchart TD
    Choice{"Where are services deployed?"} -->|"Kubernetes Platform"| K8s["K8s ConfigMap + External Secrets Operator"]
    Choice -->|"Self-managed VMs / Multi-platform Java"| SCC["Spring Cloud Config Server + Vault"]
```

## Spring Boot connection

If running **Spring Cloud Config**, you set up one small Config Server app and point every microservice client at it.

**1. Config Server (`spring-cloud-config-server`):**

```java
@SpringBootApplication
@EnableConfigServer
public class ConfigServerApplication {
    public static void main(String[] args) {
        SpringApplication.run(ConfigServerApplication.class, args);
    }
}
```

```yaml
# Config Server's application.yml
server:
  port: 8888
spring:
  cloud:
    config:
      server:
        git:
          uri: https://github.com/myorg/platform-config.git
          default-label: main
          clone-on-start: true
```

**2. Microservice Client (`spring-cloud-starter-config`):**

```yaml
# Order Service's application.yml
spring:
  application:
    name: order-service
  profiles:
    active: prod
  config:
    import: "optional:configserver:http://config-server:8888"
management:
  endpoints:
    web:
      exposure:
        include: refresh,health
```

```java
@RestController
@RefreshScope
public class CheckoutLimitsController {

    // Re-injected cleanly whenever /actuator/refresh runs!
    @Value("${app.checkout.max-items:10}")
    private int maxItems;

    @GetMapping("/limits")
    public int currentMaxItems() {
        return maxItems;
    }
}
```

Line by line:
- `spring.config.import: "optional:configserver:..."` replaces the older Spring Boot 2 `bootstrap.yml` style cleanly in Spring Boot 3+ (drop `optional:` in production when you want missing Config Server connectivity to fail fast rather than silently ignoring central settings!).
- `spring.application.name: order-service` + `profiles.active: prod` tells Config Server to serve `order-service-prod.yml` merged on top of `order-service.yml` and `application.yml`.
- `@RefreshScope` wraps the bean in a proxy so `POST /actuator/refresh` swaps in the new `maxItems` value without restarting the JVM (protect `/actuator/refresh` internally—never expose actuator endpoints publicly through the API Gateway!).

## Real-world example

Think of any growing multi-environment engineering team following the **Twelve-Factor App ("Store config in the environment")** methodology: developers build **one immutable Docker container image** (`order-service:v1.4.2`) in CI. That exact same image boots in `qa`, `staging`, and `prod`—reading `staging` Kafka brokers and test flags in staging, and `prod` Redis/MySQL settings plus AWS Secrets Manager passwords in production—eliminating *"works in staging, failed because of a manual prod config edit"* incidents.

## Trade-offs

| Approach | Advantages | Disadvantages | When to choose |
| :--- | :--- | :--- | :--- |
| **Spring Cloud Config Server (+ Git + Vault)** | Git PR audit trail, rollback history, Spring `@RefreshScope` integration, works on raw VMs | Another server/cluster to deploy, monitor, and make HA; `/actuator/refresh` requires care | Spring Cloud ecosystems outside Kubernetes or multi-VM fleets needing centralized Spring Boot profiles |
| **Kubernetes ConfigMap + Secret / Vault** | Built into Kubernetes; zero extra Java server to run; works cleanly across Java, Go, Node, Python | Less dynamic live `@RefreshScope` without restart/reloader (`Reloader` or `configtree` reload); K8s Secrets need encryption-at-rest / External Secrets | Default choice whenever deploying microservices onto Kubernetes |

## Confusion trap

### Mistake 1: Storing database passwords and API keys in the Git config repo
**Wrong idea:** "Our Git config repository is private, so putting `spring.datasource.password=ProdSecret123` in `order-prod.yml` is fine."
**Correct idea:** Anyone with repo clone rights—or a single leaked CI log or laptop backup—gains production database access forever inside Git commit history! Always store passwords and private keys inside a dedicated **Secret Manager** (Vault, AWS Secrets Manager, GCP Secret Manager), never plaintext Git.

### Mistake 2: Assuming a `git push` updates running microservices instantly
**Wrong idea:** "I updated `max-items: 20` in Git config, so every live server now uses `20`."
**Correct idea:** Config Server reads the new Git value, yet running Spring Boot pods still hold `10` in memory until either `/actuator/refresh` (with `@RefreshScope`), Spring Cloud Bus, or a rolling pod restart picks it up.

### Mistake 3: Leaving `/actuator/refresh` exposed to the public internet
**Wrong idea:** "Enabled `management.endpoints.web.exposure.include=refresh` in YAML, all done!"
**Correct idea:** Any external caller hitting `POST /actuator/refresh` repeatedly could trigger config reloads and CPU spikes—always block `/actuator/**` at the API Gateway or bind actuator to an internal-only management port.

## Interview tip

If asked: **"How do you manage configuration and secrets across 15 microservices and multiple environments?"**

Give a practical, platform-aware answer:
> Keep configuration strictly **outside** the application JAR so one immutable build promotes identically from dev to staging to production. Store **non-secret settings** (timeouts, feature toggles, hosts) per service and profile in **Kubernetes `ConfigMaps`** (or **Spring Cloud Config Server** backed by a code-reviewed Git repo with `@RefreshScope`), and store **passwords, tokens, and keys** in a **Secret Manager** (like HashiCorp Vault or AWS Secrets Manager)—never plaintext Git. Also remember to restrict refresh endpoints internally and know when a clean rolling pod restart is safer than hot reload.

Follow-up question to expect:
- *"What happens if Config Server crashes while a service is autoscaling up?"* Run multiple HA Config Server replicas with retry/backoff on client startup—or lean on Kubernetes `ConfigMap`s already hosted reliably by the cluster control plane.

## Key takeaways

1. Hardcoding configs per environment inside JARs forces slow rebuilds and causes dangerous environment drift.
2. A **Config Server** merges shared defaults (`application.yml`), service configs (`order-service.yml`), and environment profile overrides (`order-service-prod.yml`) from one central source.
3. One immutable container/JAR artifact runs identically across `dev`, `staging`, and `prod` by changing only external profile configs and secrets.
4. **Never commit plaintext secrets** (DB passwords, JWT keys, API keys) to Git; always isolate them in a **Secret Manager** such as Vault or AWS Secrets Manager.
5. Git edits do not update live JVM RAM automatically—Spring Cloud requires `@RefreshScope` + `/actuator/refresh` (or Spring Cloud Bus), while deep pool changes warrant a rolling restart.
6. Keep Config Server highly available so newly autoscaled pods never fail startup.
7. On Kubernetes, native **`ConfigMap` + `Secret`** (plus External Secrets Operator) are often simpler and language-agnostic compared to operating a separate Spring Cloud Config Server.

## Quick check

### Where should passwords, database credentials, and API keys be stored?
Inside a dedicated **Secret Manager** (such as HashiCorp Vault, AWS Secrets Manager, or encrypted Kubernetes Secrets via External Secrets), never inside a Git config repository.

### What does a Spring profile (such as `prod` or `staging`) do?
A profile selects environment-specific configuration overrides (like `order-service-prod.yml` over `order-service.yml`) so the exact same compiled build runs in test, staging, and production.

### Does committing a YAML change to Git automatically update running microservices?
No. Running Spring Boot instances keep startup values in memory until triggered via `/actuator/refresh` (with `@RefreshScope`), Spring Cloud Bus, or a rolling pod restart.

### What is a modern cloud-native alternative to Spring Cloud Config Server on Kubernetes?
Kubernetes **`ConfigMap`** for non-secret settings and **`Secret`** (ideally synced from Vault or cloud secret managers), which work identically across Java, Go, Python, and Node without running a separate config server.

### Why should the Config Server itself be deployed with high availability (2+ replicas)?
Because newly booting or autoscaling microservice pods fetch configuration at startup; if a single Config Server crashes, new pods cannot boot cleanly.

### Why should `/actuator/refresh` never be exposed through the public API Gateway?
Exposing `/actuator/**` publicly allows untrusted internet callers to trigger configuration reloads or inspect internal runtime state; keep actuator endpoints restricted to internal management networks.

## Next

Next: **Timeouts and Retries** — we have completed Stage 3 Microservices! Entering **Stage 4 (Reliability and Security)**: even with clean config, gateways, and service discovery, microservices fail in subtle ways when one dependency stalls silently. How do strict timeouts, exponential backoff, jitter, and retry budgets keep one slow service from taking down everything else?
