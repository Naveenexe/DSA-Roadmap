## What and why
When one database cannot hold the data or the writes, sharding splits rows across several databases.

## How it works
```mermaid
flowchart TD
    A[Application] --> R{Shard router: user_id}
    R --> S1[(Shard 1)]
    R --> S2[(Shard 2)]
    R --> S3[(Shard 3)]
```

- **Range:** ids 1 to 1,000,000 on shard 1. Simple, but new users may pile onto one shard.
- **Hash:** hash the key to pick a shard. Even spread, but range queries touch all shards.
- **Directory:** a lookup table says where each key lives. Flexible, but must stay available.

A good **shard key** spreads load evenly and appears in most queries.

## Spring Boot connection
The application or a proxy (such as ShardingSphere or Vitess) chooses the shard. Joins and transactions across shards become difficult.

## Real-world example
Instagram has described sharding PostgreSQL and generating IDs that include the shard number.

## Trade-offs
Near-linear growth in storage and writes, in exchange for much more operational work.

## Confusion trap
Sharding is a late step. Try indexes, query fixes, caching, replicas and a bigger machine first.

## Interview tip
Name your shard key and say what happens with a very popular key (a hot shard).

## Quick check
### What is the difference between replication and sharding?
Replication copies the same data. Sharding splits different data.
### What makes a shard key bad?
Uneven load, or being absent from common queries.
