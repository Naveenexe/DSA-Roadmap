## What and why
When one Redis server cannot hold the data or the traffic, the cache is spread across several.

## How it works
Redis Cluster divides keys into **16,384 hash slots**. Each primary node owns some slots and can have replicas that take over if it fails. Clients learn the slot map and talk to the right node. Replication is asynchronous, so a failover can lose recent writes. A **hot key** still lands on one node; reduce it with a short local cache or by keeping several copies.

```mermaid
flowchart TD
    App[App servers] --> P1[Primary 1: some slots]
    App --> P2[Primary 2: some slots]
    App --> P3[Primary 3: some slots]
    P1 --> R1[Replica 1]
    P2 --> R2[Replica 2]
    P3 --> R3[Replica 3]
```

## Spring Boot connection
Spring Data Redis supports clusters through `spring.data.redis.cluster.nodes`.

## Real-world example
A large shop can keep sessions, carts and popular product data in a Redis cluster shared by all app servers.

## Trade-offs
More memory and throughput, but multi-key operations only work when the keys share a slot. Use hash tags such as `cart:{42}` for that.

## Confusion trap
Redis Cluster does not use classic ring-based consistent hashing. It uses fixed slots.

## Interview tip
Mention what happens if the cache goes down: the database needs protection from the sudden load.

## Quick check
### How many hash slots does Redis Cluster have?
16,384.
### What is a hot key?
A key receiving far more traffic than others.
