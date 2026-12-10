## What and why

In Module 7 (**SQL vs NoSQL**), we saw why core transactional data like `users` and `orders` belongs in **MySQL** for ACID safety and clean relational queries.

Now trace what happens six months after launch. Your `orders` table grows from `500` rows to **`10,000,000` rows**. Suddenly, your user profile page calling:

```sql
SELECT * FROM orders WHERE user_id = 42 ORDER BY created_at DESC LIMIT 20;
```

jumps from `3 ms` to **`3,500 ms`**! Remember Module 2: HikariCP's 10 connections stall behind 3.5-second queries, Tomcat threads pile up, and the whole app feels broken.

Why did MySQL suddenly slow down 1,000x? Because without an **index**, MySQL has no shortcut to find `user_id = 42`—it reads **all 10,000,000 rows from first to last** (**Full Table Scan**)!

Think of a 1,000-page printed textbook on computer networks. If I ask *"Find every page mentioning DNS"*, without an index you must flip through pages 1, 2, 3... all the way to page 1,000. With the alphabetical **Index** at the back of the book, you look up `"D -> DNS"` in seconds and jump straight to pages `18, 104, 312`.

A **database index** is that alphabetical shortcut: a separate sorted data structure that lets MySQL jump directly to matching rows in milliseconds instead of reading the entire table.

## How B-Tree indexes work in MySQL InnoDB

Most SQL indexes use a **B+Tree** (a balanced tree kept automatically sorted by key). Let's trace small numbers to see why B+Tree speed feels magical:

- Suppose your `orders` table holds **10,000,000 rows**.
- **Without an index (Full Table Scan):** MySQL checks up to `10,000,000` rows (`O(N)` work—seconds on disk/buffer pool).
- **With a B+Tree index:** Each tree node holds hundreds of keys/pointers (`fan-out ~500`), so a tree storing 10,000,000 entries is only **3 or 4 levels tall**! MySQL follows just **3 to 4 page hops** (`O(log N)` work—under `1 ms`) straight to the matching leaf pages!

```mermaid
flowchart TD
    Q["Find 'Rohan'"] --> R["Root Node: M"]
    R -->|"Rohan < M"| L["Branch: A to L"]
    R -->|"Rohan >= M"| RG["Branch: M to Z"]
    L --> L1["Leaf: A..F"]
    L --> L2["Leaf: G..L"]
    RG --> R1["Leaf: M..S (Found Rohan!)"]
    RG --> R2["Leaf: T..Z"]
```

### Clustered Index vs Secondary Index (InnoDB detail)
In MySQL's **InnoDB** storage engine, there are two types of indexes:
1. **Clustered Index (Primary Key `id`):** The table *itself* is physically stored inside the `id` B+Tree, sorted by `id`. Looking up `WHERE id = 500` takes one tree search and gives you the full row immediately.
2. **Secondary Index (e.g. on `email` or `user_id`):** A separate B+Tree sorted by `email` whose leaf nodes store `(email -> primary_key_id)`. When you run `SELECT * FROM users WHERE email = 'a@b.com'`, InnoDB searches the `email` B+Tree to find `id = 500`, then does a second quick hop into the Clustered Index (`id = 500`) to grab `name`, `phone`, and remaining columns!

```mermaid
flowchart TD
    Q["SELECT * FROM users WHERE email='a@b.com'"] --> SEC["1. Search Secondary Index (email -> id=500)"]
    SEC --> PRI["2. Lookup Primary Clustered Index (id=500 -> full row)"]
```

*(Bonus optimization: if a query only needs columns already inside the index, like `SELECT id FROM users WHERE email = 'a@b.com'`, InnoDB skips step 2 completely—called a **Covering Index**!)*

## Composite indexes and the leftmost prefix rule

Real Spring Boot queries rarely filter by only one column. Most look like:

```sql
SELECT * FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

You can create a **Composite Index** spanning two columns: `(user_id, created_at)`. InnoDB sorts entries **first by `user_id`**, and for rows with the **same `user_id`**, sorts them by **`created_at`**.

Think of a printed phone directory sorted by `(LastName, FirstName)`:
- Finding everyone named **`LastName = Sharma`**: super fast! All `"Sharma"` entries sit together in one contiguous block.
- Finding **`LastName = Sharma AND FirstName = Rahul`**: super fast! Inside the `"Sharma"` block, first names are already sorted!
- Finding everyone with **`FirstName = Rahul`** *(ignoring `LastName`)*: **broken!** `"Rahul"` appears scattered inside `"Agarwal"`, `"Gupta"`, `"Patel"`, and `"Sharma"`—you have to read almost the entire directory!

This is the **Leftmost Prefix Rule**: an index on `(a, b, c)` speeds up filters on `(a)`, `(a, b)`, and `(a, b, c)`, **but does NOT help queries filtering only on `(b)` or `(c)`**.

```mermaid
flowchart TD
    IDX["Composite Index: (user_id, created_at)"] --> Q1["WHERE user_id = 42 -> Uses Index (Fast!)"]
    IDX --> Q2["WHERE user_id = 42 ORDER BY created_at DESC -> Uses Both (Super Fast!)"]
    IDX --> Q3["WHERE created_at > '2026-01-01' -> Skips Prefix, Full Scan (Slow!)"]
```

Also remember **Module 3 (Cursor Pagination)**: `WHERE user_id = 42 AND id < 90000 ORDER BY id DESC LIMIT 20` uses `(user_id, id)` cleanly—every page from page 1 to page 100,000 stays under `5 ms`!

## When indexes fail or slow your system down

Indexes are not free magic. Watch out for two critical failure cases:

### 1. Queries that silently bypass an existing index
Even if `created_at` or `email` is indexed, MySQL ignores the index when you write:
- **Functions on the indexed column:** `WHERE YEAR(created_at) = 2026` disables the index. Write a range instead: `WHERE created_at >= '2026-01-01' AND created_at < '2027-01-01'`.
- **Leading wildcards:** `LIKE '%gmail.com'` cannot use a standard B+Tree sorted from the left character (`LIKE 'rahul%'` *can*).
- **Low-cardinality boolean columns:** Indexing `is_deleted` where 99% of rows are `false` rarely helps—reading 99% via an index does extra random hops compared to scanning sequentially.

### 2. The hidden write penalty (why you never index every column)
Every time your Spring Boot app runs `INSERT`, `UPDATE`, or `DELETE` on `orders`, MySQL cannot just append the row once—it must update the Clustered Index **plus every single Secondary Index** on that table to keep B+Trees sorted!

Suppose a table has **10 secondary indexes**: 1 `INSERT` actually triggers **11 separate B+Tree updates** plus extra disk/RAM consumption (bloating the InnoDB Buffer Pool so hot rows get evicted!).

## Spring Boot connection

In Spring Boot, declare deliberate indexes using **Flyway SQL migrations** (best for production control) or JPA `@Table(indexes = ...)`, and always verify with `EXPLAIN`:

```java
@Entity
@Table(
    name = "orders",
    indexes = {
        @Index(name = "idx_orders_user_created", columnList = "user_id, created_at")
    }
)
public class Order {
    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "user_id", nullable = false)
    private Long userId;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;
}
```

Line-by-line explanation:
- `@Table(name = "orders", indexes = ...)`: Instructs Hibernate schema generation (if enabled in dev) about required indexes—note that in production you should manage DDL via **Flyway** (`V2__add_orders_user_created_idx.sql`) rather than `spring.jpa.hibernate.ddl-auto=update`.
- `@Index(name = "idx_orders_user_created", columnList = "user_id, created_at")`: Builds a composite index ordered by `user_id` first, then `created_at`—matching `findTop20ByUserIdOrderByCreatedAtDesc(Long userId)`.

In Flyway (`V2__add_orders_idx.sql`) and while debugging in MySQL CLI:

```sql
CREATE INDEX idx_orders_user_created ON orders (user_id, created_at DESC);

EXPLAIN SELECT id, total_cents, created_at
FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

When reading `EXPLAIN` output:
- `type: ALL` and `key: NULL` -> **Danger!** Full Table Scan across all rows.
- `type: ref` or `range` and `key: idx_orders_user_created` -> **Healthy!** B+Tree index used cleanly.

## Real-world example

Think of an **"Order History"** screen on Amazon or Zomato showing *"Your latest 20 orders"*. Out of 50 million total platform orders across millions of customers, Customer #42 only owns 35 orders. With `(user_id, created_at DESC)` indexed, MySQL jumps straight to those exact 20 rows in ~`1 ms` regardless of whether total platform orders double next year!

## Trade-offs

- **Advantages:** Turns `O(N)` multi-second scans into `O(log N)` sub-millisecond lookups; cuts MySQL CPU and disk I/O dramatically; enforces uniqueness (`UNIQUE INDEX` for emails and Module 3 idempotency keys).
- **Disadvantages:** Slows down `INSERT`, `UPDATE`, and `DELETE` (every modified indexed column updates its B+Tree); consumes extra disk space and precious InnoDB Buffer Pool RAM; adds lock overhead on heavy write tables.
- **Alternative:** For wildcard text search (`"%blue wireless headphones%"`) or multi-filter faceting across 15 optional attributes, offload search to a dedicated **Full-Text Search Engine** (like Elasticsearch / OpenSearch) instead of piling 15 indexes onto MySQL.
- **When to choose:** Index `FOREIGN KEY`s (`user_id`), `UNIQUE` business keys (`email`, `idempotency_key`), and columns appearing frequently in `WHERE`, `JOIN`, and `ORDER BY` clauses of your slow queries.

## Confusion trap

### Mistake 1: "Let's index every column on the table just in case!"
- **Wrong idea:** More indexes = always faster database.
- **Correct idea:** Unused indexes waste gigabytes of disk and RAM, slow every `INSERT`/`UPDATE`/`DELETE`, and push genuinely hot working data out of MySQL's memory buffer pool. Index **query patterns**, not random columns.

### Mistake 2: "My composite index on `(user_id, created_at)` will speed up `WHERE created_at >= '2026-12-01'`."
- **Wrong idea:** A composite index works equally well for any column listed inside it.
- **Correct idea:** By the **Leftmost Prefix Rule**, `(user_id, created_at)` only sorts globally by `user_id` first. Queries omitting `user_id` fall back to scanning the index or whole table unless `created_at` has its own separate index.

### Mistake 3: "Our table has 5 million rows and reads are slow—we need Sharding!"
- **Wrong idea:** Millions of rows automatically require distributed database shards.
- **Correct idea:** Five million indexed rows easily fit inside a single modern MySQL instance in under 1–2 GB and answer indexed queries in `1 ms`. Always check `EXPLAIN` and fix missing indexes **months or years before** considering sharding!

## Interview tip

**Interviewer question:** *"Our `orders` table has 20 million rows and `GET /users/{id}/orders` takes 4 seconds. How do you speed it up?"*

**Strong answer:**
*"First, inspect the query with **`EXPLAIN`** and check MySQL's slow query log before changing infrastructure—most single-table slowdowns come from missing or misaligned indexes."*

Then state the exact fix:
1. Add a composite index on `(user_id, created_at DESC)` (or `(user_id, id DESC)` with cursor pagination) so MySQL jumps straight to that user's newest orders in `O(log N)` time.
2. Select only needed DTO columns (`Covering Index` if possible) rather than `SELECT *` with lazy Hibernate joins.
3. Explicitly note the write trade-off: avoid redundant indexes because each extra index slows writes and consumes RAM.

## Key takeaways

1. Without an index, MySQL performs a **Full Table Scan** (`O(N)`), reading up to every row on disk/buffer.
2. Standard SQL indexes use a **B+Tree**, letting MySQL locate rows among millions in **3–4 page hops** (`O(log N)`).
3. In InnoDB, the primary key is the **Clustered Index** (holds row data); **Secondary Indexes** point to the primary key (`id`).
4. **Composite indexes** follow the **Leftmost Prefix Rule**: `(a, b)` helps `(a)` and `(a, b)`, not `(b)` alone.
5. Functions on columns (`YEAR(created_at)`) and leading wildcards (`'%foo'`) prevent B+Tree usage.
6. Every index speeds up **reads** while slowing down **writes** (`INSERT`/`UPDATE`/`DELETE`) and using extra RAM/storage.
7. Never index every column—index columns used in `WHERE`, `JOIN`, `ORDER BY`, and `UNIQUE` constraints.
8. Run `EXPLAIN` and tune indexes **before** introducing Redis, Replicas, or Sharding.

## Quick check

### Why does a Full Table Scan become catastrophic as a table grows?
Reading every row sequentially scales linearly (`O(N)`): scanning 10,000 rows might finish in 5 ms in memory, but scanning 10,000,000 rows reads gigabytes of pages, taking seconds and saturating disk I/O and HikariCP connections.

### Why do indexes slow down `INSERT`, `UPDATE`, and `DELETE` operations?
Every time a row is inserted, deleted, or has an indexed column modified, MySQL must update not only the primary Clustered Index table, but also rebalance and update **every Secondary Index B+Tree** attached to that table.

### Does a composite index on `(user_id, created_at)` speed up `SELECT * FROM orders WHERE created_at > '2026-01-01'`?
Generally no. By the **Leftmost Prefix Rule**, the B+Tree is sorted primarily by `user_id` first, so filtering solely on `created_at` cannot jump to a contiguous range and usually triggers a full scan.

### How is InnoDB's Clustered Index different from a Secondary Index?
The **Clustered Index** (the primary key `id`) stores the actual row columns right inside its leaf pages. A **Secondary Index** (such as `email`) stores only the indexed value plus the `id`, requiring a second lookup into the Clustered Index unless all requested columns sit in the index (a Covering Index).

### Why does `WHERE YEAR(created_at) = 2026` fail to use an index on `created_at`?
Because the B+Tree stores raw `created_at` timestamps, not precomputed `YEAR(...)` outputs—MySQL would have to compute `YEAR(...)` on every single row. Rewriting it as a range (`created_at >= '2026-01-01' AND created_at < '2027-01-01'`) lets MySQL use the B+Tree directly.

### Why should you verify slow queries with `EXPLAIN` before jumping to Database Sharding?
Sharding introduces massive operational complexity, breaks cross-shard joins, and complicates transactions. Often a slow query on 10–50 million rows is simply missing a single composite index that fixes latency from seconds down to 1 ms on one server.

## Next

**Module 9: Database Replication** — Once queries are indexed cleanly and Redis caches hot keys, what happens when cache misses and fresh SQL reads still push `4,000 reads/sec` at a single MySQL server whose ceiling is `1,000 reads/sec`—or when that single MySQL box crashes?
