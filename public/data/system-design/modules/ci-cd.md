## What and why

Welcome to the **51st and final module** of your System Design curriculum! Across Stages 1 through 6, we mastered single-server bottlenecks, databases, distributed systems, microservices, resilience, 13 full case studies, Docker, AWS, and Kubernetes.

Now imagine releasing changes manually on Friday evening: a developer runs `mvn package` on their laptop, forgets to run integration tests, pushes `myorg/order:latest` manually, runs `kubectl apply`, and crashes production checkout! Worse, someone pushed a destructive `ALTER TABLE DROP COLUMN` right before noticing the bug—so rolling back the JAR still crashes against the altered database!

**CI/CD (Continuous Integration & Continuous Delivery/Deployment)** turns releasing code from a stressful manual ritual into a fast, repeatable, automated safety pipeline—catching broken tests early, shipping identical immutable artifacts per Git commit, releasing safely via **Rolling / Blue-Green / Canary** strategies, and enforcing **zero-downtime backward-compatible migrations**.

## Continuous Integration vs Continuous Delivery vs Deployment

Think of an automated automobile assembly line: every part passes robotic weld checks and brake diagnostics **automatically (`CI`)**, arrives polished at the shipping bay ready to drive with one manager signature (**`Continuous Delivery`**), or rolls automatically onto dealer floors once final automated track tests pass (**`Continuous Deployment`**).

1. **Continuous Integration (`CI`):** Every single commit or Pull Request automatically triggers:
   - Code compile + static checks (`Checkstyle`/`SpotBugs`)
   - Unit + integration tests (`./mvnw verify`, ideally with Testcontainers!)
   - Security vulnerability scan + immutable Docker image build tagged with the **Git commit SHA** (`myorg/order:a8f31c9`, never mutable `:latest`!).
2. **Continuous Delivery (`CD`):** Every green build deploys automatically to **Staging / Preview** and produces a verified release artifact ready for production via **one manual approval click**.
3. **Continuous Deployment (`CD`):** Even that manual gate is automated—if all unit, integration, contract, and post-deploy smoke tests pass, changes flow straight to production automatically!

```mermaid
flowchart TD
    Push["Git Push / PR"] --> Build["Compile & ./mvnw verify"]
    Build --> Test["Unit + Integration Tests"]
    Test --> Img["Build & Scan Image (:git-sha)"]
    Img --> Stg["Deploy Staging / Preview"]
    Stg --> Gate{"Manual Approve (Delivery) or Auto (Deployment)?"}
    Gate --> Prod["Rollout to Production + Monitor"]
```

## Deployment strategies: Rolling, Blue-Green, and Canary

How does CD actually swap `v1` for `v2` in production without downtime—and **how do you roll back fast if `v2` breaks**?

1. **Rolling Update:** Kubernetes gradually replaces `v1` pods with `v2` pods (say, `25%` at a time), waiting for Readiness probes at each step.
   - *Pros:* Needs near-zero extra server hardware.
   - *Cons:* `v1` and `v2` serve users side-by-side temporarily; **rollback** takes `1–3 minutes` to re-roll `v1` pods back up.
2. **Blue-Green Deployment:** Maintain two identical environments: **`Blue` (`v1`, serving 100% live users)** and **`Green` (`v2`, freshly deployed & smoke-tested idle)**. Once `Green` passes health checks, flip the Load Balancer/Router switch from `Blue -> Green` in 1 second!
   - *Pros:* **Instant 1-second rollback** (`Green -> Blue`!) and zero version mixing!
   - *Cons:* Requires `2x` compute capacity briefly during release windows.
3. **Canary Release:** Route **only `5%` of live users** (or internal employee accounts first) onto `v2` (`Canary`), while `95%` stay on `v1`. Watch **Prometheus `5xx` errors and `p99` latency** (Stage 4 Monitoring!) for `10–15 minutes`. Healthy? Ramp `5% -> 25% -> 100%`. Errors spike? Route `100%` back to `v1` immediately, protecting `95%` of users!

```mermaid
flowchart TD
    Strat["Choose Rollout Strategy"] --> Blue["Blue-Green: Flip LB 100% Blue <-> Green (1s rollback, 2x compute)"]
    Strat --> Can["Canary: Send 5% traffic to v2 + watch Prometheus -> ramp or abort"]
    Strat --> Roll["Rolling: Replace pods 1-by-1 cleanly (lowest compute cost)"]
```

## Safe database migrations: why code rollback does NOT undo SQL

Here is one of the deadliest real-world outage traps:

You deploy `v2` alongside a Flyway migration `V5__rename_phone_column.sql` running `ALTER TABLE users DROP COLUMN phone; ADD COLUMN mobile VARCHAR(20);`. Ten minutes later, `v2` hits a critical bug—you roll Kubernetes **back to `v1`** in 30 seconds! Now `v1` runs `SELECT phone FROM users` and **100% of users crash** because `phone` no longer exists in MySQL! **Rolling back application containers NEVER rolls back database schema edits!**

Always use the **Expand and Contract** pattern so `N-1` (old code) and `N` (new code) stay mutually compatible:

```mermaid
sequenceDiagram
    participant DB as MySQL Schema
    participant V1 as App v1 (Running)
    participant V2 as App v2 (New Release)
    Note over DB: Deploy 1 (EXPAND) - Add nullable mobile_col (keep phone_col)
    V1->>DB: Reads & writes phone_col (zero breakage)
    Note over V2: Deploy 2 - Roll out v2 writing both columns
    V2->>DB: Reads mobile_col cleanly and backfills old rows
    Note over DB: Deploy 3 (CONTRACT - days later) - Safe to drop phone_col
```

1. **Expand:** Add the new nullable column (`mobile_col`) while leaving `phone_col` untouched (`v1` keeps running safely!).
2. **Migrate & Dual-Write:** Deploy `v2`, writing both columns and reading `mobile_col` (backfilling existing rows smoothly in batches). Notice: if `v2` crashes here, rolling back to `v1` works **100% safely**!
3. **Contract:** Days later, once `v2` is completely stable and rollback is off the table, run one tiny cleanup PR removing old code references and dropping `phone_col`.

## Spring Boot connection

Combine a **GitHub Actions CI/CD workflow** (`.github/workflows/ci-cd.yml`) running `./mvnw verify` + SHA-tagged container builds with **Flyway** (`spring-boot-starter-flyway` / `flyway-mysql`) for versioned, repeatable SQL migrations:

```yaml
# .github/workflows/ci-cd.yml
name: Spring Boot CI-CD
on:
  push:
    branches: [main]
  pull_request:

jobs:
  build-and-test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "21"
          cache: maven
      - name: Compile & Run Unit + Integration Tests
        run: ./mvnw verify
      - name: Build & Push Immutable SHA Image (main only)
        if: github.ref == 'refs/heads/main'
        run: |
          docker build -t myorg/order-service:${{ github.sha }} .
          echo "Push to ECR/Registry & trigger Canary/Rolling deploy + rollback gate!"
```

```sql
-- src/main/resources/db/migration/V2__add_mobile_nullable.sql (Flyway Expand step!)
ALTER TABLE users ADD COLUMN mobile_number VARCHAR(20) NULL;
```

Line by line:
- `on: pull_request` runs `./mvnw verify` on every PR so broken commits cannot even merge into `main`.
- `cache: maven` preserves `~/.m2` dependencies across CI runs for fast builds.
- Tagging images with `${{ github.sha }}` (never `:latest`) means rollback knows the *exact* previous immutable binary (`v1` SHA) to redeploy in seconds.
- `V2__add_mobile_nullable.sql` runs cleanly once via Flyway on startup—adding a nullable column safely without breaking `v1` pods still running during rolling/canary deploys! (Verify `spring-boot-starter-data-jpa` / `flyway-mysql` compatibility with your Spring Boot 3.x parent POM.)

## Real-world example

Look directly at how this very project (**Chainline on Vercel**) works during development: every push to a branch (`v4`) automatically triggers a **Preview Deployment URL** (`chainline-git-v4-...vercel.app`) where changes, builds, and rendering get verified visually *before* merging into `main` for production! On larger Java microservice teams, **GitHub Actions** (or GitLab CI / Argo Rollouts) similarly runs tests, builds SHA-tagged Docker containers, deploys to Staging, and promotes **5% -> 25% -> 100% Canary** rollouts gated by Prometheus error/latency metrics—triggering automatic rollback the second `5xx` rate spikes!

## Trade-offs

| Strategy | Advantages | Disadvantages | Best Fit |
| :--- | :--- | :--- | :--- |
| **Rolling Update** | Zero extra servers needed; built into Kubernetes Deployments | `v1` and `v2` share live DB concurrently; slower rollback (`1–3 min`) | Standard stateless backend microservices with compatible schemas |
| **Blue-Green** | Instant 1-second traffic flip & rollback; clean non-mixed testing on Green | Briefly requires `2x` compute capacity | Critical monoliths or APIs needing instantaneous rollback certainty |
| **Canary Release** | Limits bug blast radius to `5%` of traffic; catches subtle live errors early | Needs traffic-splitting router + automated metric monitoring gates | High-traffic consumer apps (`Instagram`, `Netflix`, `Zomato`) |

## Confusion trap

### Mistake 1: Assuming rolling back app code also rolls back database schema changes
**Wrong idea:** "If `v2` fails after running `DROP COLUMN` or changing column types, just redeploy `v1` in Kubernetes!"
**Correct idea:** Code rollbacks leave the database schema in its **new** state, breaking `v1` immediately! Keep every schema migration **backward-compatible** (`Expand -> Migrate -> Contract`) across releases so `v1` and `v2` both run safely against the DB during rollouts.

### Mistake 2: Deploying mutable `:latest` Docker image tags in production
**Wrong idea:** "Push `myorg/order-service:latest` on every build so Kubernetes YAML never has to change."
**Correct idea:** If two deploys overwrite `:latest`, you cannot tell which commit runs in prod, nodes might cache an older `:latest` unexpectedly, and rolling back breaks completely! Always tag production images with an immutable **`git-sha`** (`v1.4.2-a8f31c9`).

### Mistake 3: Skipping automated staging/integration tests to ship faster
**Wrong idea:** "Unit tests with mocked repositories pass locally—skip integration tests to keep CI under 1 minute."
**Correct idea:** Mocked unit tests miss real SQL syntax bugs, Flyway migration failures, JSON serialization mismatches, and Redis/Kafka serialization bugs! Run real integration tests (`./mvnw verify` with Testcontainers) in CI so broken builds never reach production.

## Interview tip

Always pair **every deployment strategy** with **how you monitor it and how you roll back**:
> Every pull request runs CI (`./mvnw verify` with integration tests), builds an immutable **Git-SHA-tagged** Docker image, and deploys to a Staging/Preview environment first. For production, I prefer a **Canary rollout** (`5% -> 25% -> 100%`) watched by automated Prometheus error and `p99` latency gates—or **Blue-Green** when instant 1-second rollback outweighs `2x` brief compute cost. Most importantly, because rolling back containers does **not** undo database changes, all Flyway schema migrations follow **Expand and Contract** so `v1` remains 100% compatible if we abort `v2` mid-rollout.

Follow-up question to expect:
- *"What if `v2` corrupts new rows subtly rather than crashing with `500`s?"* Keep canary windows long enough (`15–30 min`) to watch business metrics (orders placed/min, conversion rate), add feature flags/kill switches (`Config Server`) for instant feature disable without full code rollback, and maintain verified point-in-time DB backups!

## Key takeaways

1. **Continuous Integration (`CI`)** compiles, runs unit + integration tests, and builds immutable SHA-tagged images on every change.
2. **Continuous Delivery** automates everything up to staging/preview with a manual production approval click; **Continuous Deployment** releases straight to production automatically after green gates.
3. Three core rollout patterns: **Rolling** (low resource cost, mixed versions), **Blue-Green** (instant 1s flip/rollback, `2x` compute), and **Canary** (limits blast radius to `5%` first under metric observation).
4. **Never deploy `:latest` tags** in production—always tag container images with the exact **Git commit SHA** so every version is auditable and cleanly rollbackable.
5. **Code rollback does NOT revert SQL migrations**—always evolve schemas using **Expand and Contract** (add nullable -> dual-write/deploy `v2` -> drop old columns in a later deploy).
6. Combine **GitHub Actions** (`./mvnw verify`), **Flyway**, **Feature Flags**, and **Prometheus SLO rollback triggers** so deployments stay boring, safe, and reversible.

## Quick check

### What is a canary release?
Releasing a new version (`v2`) initially to only a small fraction of users (such as `5%` or internal testers), checking error rates and p99 latency metrics before gradually ramping to `100%` (or rolling back immediately if metrics degrade).

### What runs automatically on every code change in Continuous Integration (CI)?
Compiling the codebase, linting/security scans, running automated unit and integration tests (`./mvnw verify`), and verifying/building a deployable artifact or container image.

### Why is rolling back application code dangerous right after a destructive database migration (`DROP COLUMN`)?
Rolling back Kubernetes containers restores old `v1` code while leaving the database schema permanently altered—causing `v1` queries referencing the dropped column to fail immediately. Use **Expand and Contract** migrations instead!

### What is the main trade-off between Blue-Green deployment and Rolling deployment?
**Blue-Green** swaps 100% of traffic cleanly between two environments for instant 1-second rollbacks, at the cost of briefly needing `2x` server capacity; **Rolling** reuses existing capacity incrementally, at the cost of running `v1` and `v2` simultaneously and slower rollbacks.

### Why should production containers always use immutable Git SHA tags instead of `:latest`?
Immutable tags (`:a8f31c9`) guarantee every server pulls the exact verified build and let CI/CD roll back unambiguously to the prior working SHA; `:latest` creates version drift and broken rollbacks.

### How does Continuous Delivery differ from Continuous Deployment?
Continuous Delivery automates building, testing, and staging so every commit is *ready* to ship with a manual approval step, whereas Continuous Deployment pushes passing changes all the way to production automatically.

## Next

**Course Complete — All 51 Modules Mastered!** You have progressed from a single browser HTTP request (`Stage 1`), databases and scaling (`Stage 1–2`), microservices (`Stage 3`), reliability and observability (`Stage 4`), `13` full system design case studies (`Stage 5`), all the way through Docker, AWS, Kubernetes, and CI/CD (`Stage 6`). Now put these patterns into practice: build a modular Spring Boot service with Docker Compose + Flyway, trace one request across logs/metrics/traces, and practice walking through 45-minute case studies out loud!
