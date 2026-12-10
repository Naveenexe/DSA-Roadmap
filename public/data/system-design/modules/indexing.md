## What and why
Without an index the database may read every row to find a few. An index is a sorted structure that lets it jump to them.

## How it works
Most indexes are B-trees. In MySQL's InnoDB the table itself is organised by primary key, and other indexes point to that key.

```mermaid
flowchart TD
    Root[Root: M] --> L[A to L]
    Root --> R[M to Z]
    L --> L1[(Rows A to F)]
    L --> L2[(Rows G to L)]
    R --> R1[(Rows M to S)]
    R --> R2[(Rows T to Z)]
```

A **composite index** on `(user_id, created_at)` helps queries filtering by `user_id`, or by both. It generally does not help a query filtering only by `created_at`.

## Spring Boot connection
Declare indexes with `@Table(indexes = ...)` or a migration tool such as Flyway. Run `EXPLAIN` on slow queries.

## Real-world example
"Latest 20 orders of a user" is fast with an index on `(user_id, created_at)`.

## Trade-offs
Reads get faster; writes get slower and storage grows, because every index must be updated.

## Confusion trap
Indexing every column hurts. Index what your queries filter, join and sort on.

## Interview tip
Suggest indexes before suggesting sharding.

## Quick check
### Why do indexes slow down writes?
Each insert or update must also update the indexes.
### Does an index on (a, b) help a filter on only b?
Generally no, because the index is ordered by a first.
