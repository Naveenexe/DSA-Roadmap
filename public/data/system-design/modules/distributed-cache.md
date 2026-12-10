## What and why
Design your own in-memory key-value cache across many nodes.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** get, set, TTL, scale out, survive a node failure.

**Estimates (assumed):** 1 TB of data on 64 GB nodes with headroom needs about 20 primaries, plus replicas.

**API:** `GET key`, `SET key value ttl`, `DELETE key`.

**Data model:** hash map plus a doubly linked list for least-recently-used eviction.

**Deep dive:** Place keys with consistent hashing. Replicate each node and promote on failure. Expire keys lazily on access and by periodic sampling. Protect hot keys with extra copies.

```mermaid
flowchart TD
    C[Client library] -->|hash key| N1[Node 1]
    C --> N2[Node 2]
    C --> N3[Node 3]
    N1 --> R1[Replica]
    N2 --> R2[Replica]
    N3 --> R3[Replica]
```

## Spring Boot connection
The LRU structure mirrors the LeetCode LRU Cache problem; `LinkedHashMap` can model it in Java.

## Real-world example
Redis and Memcached are real systems to compare with.

## Trade-offs
Asynchronous replication is fast but may lose recent writes.

## Confusion trap
Losing a node can flood the database with misses.

## Interview tip
Connect it to your DSA practice on LRU.

## Quick check
### Which structures give O(1) LRU?
Hash map and doubly linked list.
### How are keys placed?
Consistent hashing.
