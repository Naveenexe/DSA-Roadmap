## What and why
Many services and environments make scattered configuration hard to manage.

## How it works
A configuration server serves settings from one place, often a Git repository, per application and profile. **Secrets** such as passwords belong in a secret manager, not plain Git.

```mermaid
flowchart LR
    G[(Git config)] --> C[Config server]
    C --> A[User service]
    C --> B[Order service]
    V[(Secret manager)] --> A
    V --> B
```

## Spring Boot connection
Spring Cloud Config provides the server; clients use `spring.config.import=configserver:`. Refresh needs `@RefreshScope` and a trigger.

## Real-world example
The same build runs in test and production with different configuration.

## Trade-offs
Central, versioned settings, but the server's availability matters at start-up.

## Confusion trap
Changing a file in Git does not automatically update running services.

## Interview tip
Kubernetes ConfigMaps and Secrets are a valid alternative.

## Quick check
### Where should passwords be stored?
In a secret manager.
### What does a profile do?
Selects settings for an environment.
