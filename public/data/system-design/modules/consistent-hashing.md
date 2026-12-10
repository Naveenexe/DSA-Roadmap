## What and why
With `hash(key) % N`, changing the number of servers moves most keys. Consistent hashing moves only a small share.

## How it works
Servers and keys are placed on a ring of hash values. A key belongs to the next server clockwise.

```mermaid
flowchart LR
    A((Server A)) --> B((Server B)) --> C((Server C)) --> A
    K1[Key 1] -.-> B
    K2[Key 2] -.-> C
    K3[Key 3] -.-> A
```

If Server B is removed, only its keys move to Server C. **Virtual nodes** give each server many positions so load is more even.

## Spring Boot connection
Client libraries and databases usually do this for you. Redis Cluster uses a related but different scheme: 16,384 fixed hash slots assigned to nodes.

## Real-world example
Amazon's Dynamo paper and Apache Cassandra use consistent hashing to distribute data.

## Trade-offs
Cheap scaling of nodes, at the cost of more complex routing. A single very hot key is still a problem.

## Confusion trap
It limits how many keys move; it does not remove the need to move them.

## Interview tip
Bring it up for distributed caches and key-value stores.

## Quick check
### What is the problem with modulo hashing?
Changing N remaps most keys.
### Why use virtual nodes?
To spread load more evenly.
