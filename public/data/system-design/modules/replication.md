## What and why
Replication keeps copies of a database on other machines, to spread reads and to survive failure.

## How it works
```mermaid
flowchart TD
    App[Application] -->|writes| P[(Primary)]
    App -->|reads| R1[(Replica 1)]
    App -->|reads| R2[(Replica 2)]
    P -.->|changes| R1
    P -.->|changes| R2
```

- **Asynchronous:** the primary does not wait. Fast, but recent writes can be lost on failover.
- **Synchronous:** the primary waits for a replica. Safer, but slower.
- **Failover:** a replica is promoted if the primary dies.
- **Replication lag:** a replica can be behind the primary.

## Spring Boot connection
Routing reads to replicas needs configuration, such as two data sources with `AbstractRoutingDataSource`. `@Transactional(readOnly = true)` alone does not do it.

## Real-world example
A user updates their name and immediately sees the old one because the read went to a lagging replica. Reading their own recent writes from the primary fixes it.

## Trade-offs
More read capacity and better availability, but more cost and possible stale reads.

## Confusion trap
Replicas do not increase write capacity, and they are not backups: a bad delete is copied too.

## Interview tip
Mention replication lag as soon as you add replicas.

## Quick check
### Which node takes writes in primary-replica replication?
The primary.
### Why are replicas not backups?
Mistakes and deletions replicate to them.
