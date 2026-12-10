## What and why
Compose starts several containers together from one file, useful for local development.

## How it works
`compose.yaml` lists services, ports, environment and volumes. Services reach each other by service name on a shared network. A health check with `depends_on` conditions can delay the app until the database is ready.

```mermaid
flowchart LR
    You -->|port 8080| A[app]
    A --> M[(mysql)]
    A --> R[(redis)]
```

## Spring Boot connection
Set the JDBC URL to `jdbc:mysql://mysql:3306/shop`, using the service name. Spring Boot also has Docker Compose support for development.

## Real-world example
`docker compose up` starts your app, MySQL and Redis in one step.

## Trade-offs
Very simple, but mainly for one host and not a full production platform.

## Confusion trap
Inside a container, `localhost` means that container, not your database.

## Interview tip
Present Compose as the development setup, not the scaling solution.

## Quick check
### How do services address each other?
By service name.
### Does plain depends_on mean the database is ready?
No, it only orders start-up.
