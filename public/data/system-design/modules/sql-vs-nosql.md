## What and why

After Modules 1 through 6, our architecture has grown significantly:

Browser -> CDN -> Active/Standby Load Balancer -> Stateless Spring Boot Servers -> Redis Cache + MySQL.

So far, every feature we built stores its persistent records inside one relational database: **MySQL**. For users, orders, and payments, MySQL works wonderfully.

Now imagine your product grows and you need to store very different kinds of features:
- Shopping carts that hold arbitrary product attributes.
- A fast-moving activity feed receiving 50,000 sensor or message writes every second.
- A social graph asking *"Which friends of my friends live in Bengaluru?"*

Can one relational SQL table structure handle every workload well, or are there cases where forcing data into rigid rows and columns slows your system down?

Think of a workshop with tools. A Swiss Army knife can cut cardboard, tighten a screw, and open a bottle—but if your job is cutting 1,000 wooden planks a day, you pick a dedicated power saw. Databases work the same way: **the right database comes from the shape of your data and how your app reads and writes it.**

## How SQL works (and what ACID means)

A **SQL (relational) database** such as **MySQL** or **PostgreSQL** stores data in strict **tables** made of rows and columns, connected with foreign keys and `JOIN` queries.

Every row in `orders` follows the exact same columns (`id`, `user_id`, `total_cents`, `status`, `created_at`). If a developer tries to insert an order with a string instead of a number, or with a `user_id` that does not exist in `users`, MySQL rejects it immediately.

Its superpower is **ACID transactions**:

- **A — Atomicity (all or nothing):** All queries inside a transaction succeed together, or all roll back together.
- **C — Consistency (rules stay valid):** Database constraints (`NOT NULL`, `UNIQUE`, foreign keys, balances >= 0) are never left broken.
- **I — Isolation (no half-baked interference):** Concurrent transactions do not step on each other and show partial uncommitted balances.
- **D — Durability (survives crashes):** Once MySQL replies "Committed", the data is safely flushed to disk logs—even if power fails 1 second later.

Let's walk through a `₹500` bank transfer between User A (starts with `₹1,000`) and User B (starts with `₹200`):

```mermaid
sequenceDiagram
    participant A as "Spring Boot (@Transactional)"
    participant DB as "MySQL (ACID)"
    A->>DB: "BEGIN TRANSACTION"
    A->>DB: "UPDATE accounts SET bal = bal - 500 WHERE id = A"
    A->>DB: "UPDATE accounts SET bal = bal + 500 WHERE id = B"
    Note over A,DB: "Suppose step 2 fails due to lock or error"
    A->>DB: "ROLLBACK"
    DB-->>A: "A stays ₹1,000, B stays ₹200 (zero money lost)"
```

Without Atomicity, User A would lose `₹500` while User B never received it. With SQL ACID transactions, either total money stays `₹1,200` (`700 + 500`), or nothing changes (`1000 + 200`).

**Where SQL struggles:** SQL shines on one machine (or one primary + read replicas). Once data grows past what one machine can store or write, splitting tables across 10 servers (**Sharding**) breaks easy cross-table `JOIN`s and slows multi-server ACID locks dramatically.

## The four NoSQL database families

**NoSQL ("Not Only SQL")** databases emerged to solve two problems: **massive horizontal write/storage scale across many machines**, and **flexible data shapes** without rigid migrations. Instead of one model, NoSQL has four main families:

```mermaid
flowchart TD
    Q{"Primary Data & Access Pattern?"} -->|"Strict schema + ACID + JOINs"| SQL["SQL (MySQL / PostgreSQL)"]
    Q -->|"Fast simple lookup by key"| KV["Key-Value (Redis / DynamoDB)"]
    Q -->|"Nested JSON / varying attributes"| DOC["Document (MongoDB)"]
    Q -->|"Massive writes by partition + sort key"| WC["Wide-Column (Cassandra)"]
    Q -->|"Deep many-hop connections"| GR["Graph (Neo4j)"]
```

### 1. Key-Value stores (Redis, Amazon DynamoDB)
Stores a giant distributed hash map of `(key -> value)` pairs.
- **Example:** `session:tok_88a -> {"userId": 42, "role": "USER"}` or `cart:user_42 -> [...]`.
- **Advantage:** Microsecond-to-low-millisecond reads/writes by key; scales effortlessly across clusters by hashing keys.
- **Disadvantage:** Cannot efficiently run `WHERE total > 500 AND city = 'Pune'` queries unless you build secondary keys carefully.

### 2. Document databases (MongoDB)
Stores data as self-contained **JSON-like documents** (`BSON`) inside collections rather than normalized rows across 5 tables.
- **Example:** An e-commerce catalog where one document is a T-shirt (`{"size": "L", "fabric": "Cotton"}`) and the next document in the exact same collection is a Laptop (`{"ramGb": 16, "cpu": "M3"}`). No awkward 50-column sparse table with mostly `NULL`s!
- **Advantage:** Matches nested Java objects directly; zero painful `ALTER TABLE` migrations when optional fields change; horizontal sharding built in.
- **Disadvantage:** Cross-document joins (`$lookup`) are slow compared to SQL `JOIN`, and duplicating data inside documents (denormalization) means updating a shared field (like a brand name) touches many documents.

### 3. Wide-Column stores (Apache Cassandra, ScyllaDB)
Organizes data into partitioned rows indexed by a **Partition Key** (which node stores the data) and **Clustering Columns** (how rows are sorted on disk). You design tables **strictly around the queries you plan to run**, duplicating data across query tables if needed!
- **Example:** Storing billions of IoT sensor events or chat messages partitioned by `(chat_room_id, message_timestamp DESC)`.
- **Advantage:** Masterless architecture handles huge write volumes linearly by adding nodes with no single point of failure.
- **Disadvantage:** No `JOIN`s, no ad-hoc filtering on non-key columns, and eventual consistency by default—if a new product screen needs a totally new query pattern, you often build a brand-new table and backfill it.

### 4. Graph databases (Neo4j)
Stores **nodes** (people, pages, accounts) and **edges** (follows, works_at, transferred_to) as first-class physical pointers on disk.
- **Example:** *"Find friends of friends who work at Stripe and live in Bengaluru."* In SQL, a 4-hop self-`JOIN` on a 10-million-user table explodes in memory; in Neo4j, traversing pointers follows only connected edges.
- **Advantage:** Blazing fast for deep multi-hop relationship queries, fraud rings, and recommendation graphs.
- **Disadvantage:** Hard to partition (split) a tightly connected graph across many machines without slow network hops between servers.

## Comparing SQL and NoSQL side by side

Notice how real products rarely choose *only one* database across the entire company (**Polyglot Persistence**):

```mermaid
flowchart TD
    APP["E-Commerce Spring Boot Backend"] -->|"Orders & Payments (ACID)"| SQL[("MySQL")]
    APP -->|"Product Specs (Flexible JSON)"| DOC[("MongoDB")]
    APP -->|"Sessions & Hot Cache (<1ms)"| KV[("Redis")]
```

| Dimension | SQL (MySQL / PostgreSQL) | NoSQL (MongoDB / Cassandra / DynamoDB) |
| --- | --- | --- |
| **Schema** | Strict upfront table columns | Flexible or partition-key driven |
| **Joins** | Fast built-in relational `JOIN`s | Avoided—data embedded/denormalized |
| **Transactions** | Strong multi-row ACID default | Usually single-record atomic; multi-item limited/slower |
| **Scaling path** | Vertical first + Read Replicas; sharding is manual/hard | Horizontal sharding built in across commodity nodes |
| **Best for** | Money, inventory, bookings, relations | Catalogs, sessions, high-rate logs, feeds, graphs |

## Spring Boot connection

In Spring Boot 3, **MySQL + Spring Data JPA** remains the strongest default for core transactional features (`orders`, `payments`, `users`). Notice how `@Transactional` guarantees ACID rollback in Spring:

```java
@Service
public class TransferService {

    private final AccountRepository accountRepo;

    public TransferService(AccountRepository accountRepo) {
        this.accountRepo = accountRepo;
    }

    @Transactional
    public void transfer(Long fromId, Long toId, BigDecimal amount) {
        Account from = accountRepo.findByIdForUpdate(fromId).orElseThrow();
        Account to = accountRepo.findByIdForUpdate(toId).orElseThrow();

        if (from.getBalance().compareTo(amount) < 0) {
            throw new InsufficientFundsException("Balance too low");
        }
        from.debit(amount);
        to.credit(amount);
        // Any RuntimeException above rolls back BOTH debit and credit automatically
    }
}
```

Line-by-line explanation:
- `@Transactional`: Opens a MySQL transaction at method entry and issues `COMMIT` when the method returns normally—or `ROLLBACK` if any unchecked `RuntimeException` throws midway.
- `findByIdForUpdate(...)`: Acquires a pessimistic database row lock (`SELECT ... FOR UPDATE` in JPA `@Lock(LockModeType.PESSIMISTIC_WRITE)`) so two simultaneous withdrawals cannot read the same balance and overdraft!

If another service handles flexible product catalogs using `spring-boot-starter-data-mongodb`, Spring provides an almost identical repository interface (`MongoRepository<ProductDoc, String>`) with `@Document(collection = "products")`.

## Real-world example

Think of an online store (illustrative polyglot architecture):
- **Orders & Payments** live in **MySQL/PostgreSQL** because deducting wallet balance and creating the order row must succeed or fail together atomically.
- **Shopping Carts & Login Sessions** live in **Redis** because they only ever look up by `userId` or `sessionId` and benefit from `< 1 ms` access and automatic TTL expiry.
- **Product Descriptions & Custom Specs** (electronics vs clothing vs groceries) fit cleanly in a **Document store** like MongoDB without 100 nullable SQL columns.
- **User Clickstreams / Audit Streams** at 50,000 writes/sec fit a **Wide-Column** database like Cassandra (or time-series/append store).

## Trade-offs

- **Advantages of choosing SQL by default:** Strict data integrity catches bugs early; `JOIN`s allow unforeseen future queries without rewriting tables; battle-tested ACID transactions protect revenue and user trust; massive talent pool and Spring Boot JPA tooling.
- **Disadvantages of SQL:** Schema migrations on 100-million-row tables require care; scaling *writes* beyond one primary machine demands complex sharding later.
- **Advantages of NoSQL (when matched to fit):** Native horizontal scaling across dozens of nodes; flexible nested payloads (`MongoDB`) or massive write throughput (`Cassandra`).
- **Disadvantages of NoSQL:** Duplicated data across documents/tables risks drift; weak/absent ad-hoc joins; multi-record transactions cost performance or are missing.
- **When to choose:** **Start with SQL (MySQL/PostgreSQL)** unless a specific workload clearly breaks SQL's strengths—such as extreme write throughput, ultra-flexible nested schemas, or multi-hop graph traversal.

## Confusion trap

### Mistake 1: "NoSQL is always faster than SQL."
- **Wrong idea:** Switching from MySQL to MongoDB automatically makes slow endpoints fast.
- **Correct idea:** A properly indexed MySQL primary-key query reads in under `1 ms` from InnoDB's memory buffer pool, whereas an unindexed collection scan in MongoDB takes **seconds** just like an unindexed SQL table. Speed comes from **indexes, memory hits, and data layout**, not the NoSQL label.

### Mistake 2: "Big companies throw away SQL completely."
- **Wrong idea:** At scale, you must migrate 100% of data to Cassandra or DynamoDB.
- **Correct idea:** Even giant platforms rely heavily on relational databases (often sharded MySQL or PostgreSQL) for financial ledgers, inventory, billing, and identity while pairing them with NoSQL for feeds, logs, and caching.

### Mistake 3: "I can fix messy relationships in MongoDB later with `$lookup` joins everywhere."
- **Wrong idea:** Document stores handle normalized 8-table joins just like SQL.
- **Correct idea:** Document stores optimize for reading a whole self-contained document in one lookup. If your data has heavy many-to-many joins and frequent updates to shared relations, SQL is cleaner and faster.

## Interview tip

**Interviewer question:** *"Would you use SQL or NoSQL for this system, and why?"*

**Strong answer:**
Never answer *"NoSQL because it scales"* or *"MySQL because I know JPA."* Answer strictly using **data shape, access patterns, consistency needs, and read/write ratio**:
1. *"For **orders, payments, and user balances**, I will use **SQL (PostgreSQL/MySQL)** because we need strict schema constraints, multi-row **ACID transactions**, and relational joins."*
2. *"For **session storage / rate limits / hot cache**, I will use **Redis (Key-Value)** for sub-millisecond key lookups and TTLs."*
3. *"For **massive append-only chat/activity logs**, a **Wide-Column store (Cassandra)** partitions by `(room_id, timestamp)` to absorb horizontal write scale cleanly."*

## Key takeaways

1. Database selection depends on **data structure**, **query/access patterns**, **consistency needs**, and **write vs read scale**.
2. **SQL** (MySQL, PostgreSQL) gives tables, `JOIN`s, foreign-key integrity, and **ACID** transactions (`Atomicity`, `Consistency`, `Isolation`, `Durability`).
3. **Key-Value** stores (`Redis`, `DynamoDB`) give ultra-fast lookup by primary key (`sessions`, `carts`).
4. **Document** stores (`MongoDB`) fit nested JSON records whose optional attributes vary across items (`product specs`).
5. **Wide-Column** stores (`Cassandra`) shine at massive horizontal writes when queries are known upfront and modeled per table.
6. **Graph** databases (`Neo4j`) shine on multi-hop social/fraud relationship traversals.
7. **Polyglot persistence** means picking the best database per feature—for instance, MySQL for payments alongside Redis for sessions.
8. **Start with SQL** unless access patterns clearly require NoSQL's horizontal write scale, flexible documents, or graph traversal.

## Quick check

### Why would you pick SQL over Cassandra for a money-transfer feature?
Money transfers update two balances together and require **ACID Atomicity and Isolation**: if the credit fails or a concurrent request reads midway, SQL rolls back both operations cleanly so money is never lost or double-spent.

### What drives table design in a Wide-Column database like Cassandra?
**The exact queries your app needs to run.** Because Cassandra lacks arbitrary joins and cross-partition filtering, you design each table around a partition key and sort order tailored to one specific query—even duplicating data across multiple tables.

### Give an example where a Document database (like MongoDB) fits better than a SQL table.
An e-commerce product catalog where shirts store sizes and fabric, books store author and ISBN, and laptops store CPU, RAM, and battery specs. Storing nested, variable attributes in JSON documents avoids rigid tables filled with `NULL` columns.

### Is "NoSQL is always faster than SQL" true? Why or why not?
False. Query latency depends primarily on whether data fits in RAM and whether proper **indexes** exist—not the SQL vs NoSQL label. An indexed MySQL query easily outperforms an unindexed MongoDB scan.

### When does a Graph database like Neo4j outperform SQL?
When queries traverse **many hops of relationships** (such as "friends of friends who liked Page X" or detecting multi-step fraud rings), because Graph engines follow stored edge pointers directly instead of joining huge tables repeatedly.

### What is Polyglot Persistence in System Design?
Using multiple specialized databases inside one product—each assigned to the workload it fits best (for example: MySQL for orders and billing, Redis for sessions/cache, and Cassandra or Elasticsearch for logs/search).

## Next

**Module 8: Database Indexing** — Before adding extra database servers or blaming MySQL for slow `3,000 ms` queries, let's look inside MySQL to see how B-Tree indexes turn `10,000,000`-row scans into `1 ms` lookups—and why adding too many indexes hurts writes.
