## What and why
CI/CD automates testing and releasing, so changes ship safely and often.

## How it works
**Continuous integration** builds and tests every change. **Continuous delivery** keeps it ready to release; **continuous deployment** releases automatically. Strategies: **rolling**, **blue-green** (switch between two environments), **canary** (small share of users first).

```mermaid
flowchart LR
    P[Push] --> B[Build] --> T[Test] --> I[Image] --> S[Staging] --> A{Approve} --> Pr[Production]
```

## Spring Boot connection
A GitHub Actions workflow can run `./mvnw verify`, build the image and push it.

## Real-world example
Chainline on Vercel gets preview deployments for branches before merging.

## Trade-offs
Faster, repeatable releases, but pipelines and tests need maintenance.

## Confusion trap
Rolling back code does not roll back a database migration. Keep migrations compatible with the old version.

## Interview tip
Mention rollback with every deployment strategy.

## Quick check
### What is a canary release?
Releasing to a small share of users first.
### What runs on every change in CI?
Build and tests.
