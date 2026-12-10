## What and why
CAP explains the choice a distributed system faces when its machines cannot talk to each other.

## How it works
**Consistency** here means every read sees the latest write. **Availability** means every request to a working node gets a non-error response. **Partition tolerance** means the system keeps going despite lost network messages. Partitions happen, so during one you choose: reject or delay some requests (CP), or answer with possibly old data (AP). When there is no partition, the trade is usually between latency and consistency (the PACELC idea).

```mermaid
flowchart TD
    N{Network partition?} -->|No| B[Balance latency and consistency]
    N -->|Yes| C{What matters more?}
    C -->|Correct data| CP[CP: refuse some requests]
    C -->|Always answer| AP[AP: serve possibly stale data]
```

## Spring Boot connection
A single MySQL instance is not where CAP applies much. It matters once you add replicas or several services holding data.

## Real-world example
A bank balance usually favours correctness. A like counter can safely be a little behind.

## Trade-offs
CP protects correctness at the cost of errors during faults. AP keeps the app usable but needs a way to reconcile differences.

## Confusion trap
It is not "pick any two" in everyday operation. The forced choice is during a partition. CAP consistency also differs from the C in ACID.

## Interview tip
Apply the choice per feature, not to the whole product.

## Quick check
### What must you choose between during a partition?
Consistency or availability.
### Is CAP's C the same as ACID's C?
No. ACID's C is about keeping data rules valid.
