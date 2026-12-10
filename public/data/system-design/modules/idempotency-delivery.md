## What and why

In our previous lesson on Consistency Models, we saw how storage systems promise whether readers see strong, read-your-writes, or eventual updates. Now step back to our **Message Queues and Kafka** pipeline and our API endpoints sitting behind load balancers.

Suppose Kafka delivers event `evt-991` (`Credit ₹500 to Wallet #42`) to a Spring Boot worker. Watch what happens in the exact 2 milliseconds between finishing work and confirming it:

1. Worker reads `evt-991` from Partition 0 (offset `500`).
2. Worker adds `₹500` to Wallet `#42` in MySQL and commits (`Balance: ₹1,000 -> ₹1,500`).
3. Worker sends `Ack / Commit offset 500` toward Kafka—and **crashes or hits a network timeout right before the ack reaches the broker**.
4. Kafka assumes `evt-991` never finished, assigns Partition 0 to a healthy worker, and delivers `evt-991` **a second time**.
5. The second worker blindly runs `+₹500` again (`Balance: ₹1,500 -> ₹2,000`).

The customer just got free `₹500` out of thin air! The same bug happens over HTTP when a mobile user taps **Pay Now** on shaky train Wi-Fi, times out waiting for `200 OK`, and retries the exact same `POST /payments` call twice.

What breaks if we do not handle this? Either you ack early and **silently lose** payments on crashes, or you retry and **double-charge or double-credit** users. Because networks cannot guarantee a packet arrives cleanly once without retries, distributed systems solve this with **at-least-once delivery paired with idempotent consumers**.

## The three delivery guarantees step by step

Think of mailing an important contract by courier:

- **At-most-once ("fire and forget"):** You drop the letter in a mailbox without tracking. If the truck catches fire, the letter disappears forever—it is never delivered twice, yet it **may be lost**. In code, this happens if a consumer commits offset `500` *before* updating MySQL (or sets producer `retries = 0`). Use only for loss-tolerant data like high-volume click telemetry or debug metrics.
- **At-least-once (the practical default):** You request delivery confirmation; if no receipt comes back in 10 seconds, you resend a copy. The message is **never lost**, yet the receiver **may get duplicates** if your receipt gets lost on the return trip. Used by nearly every payment, order, and notification queue.
- **Exactly-once:** Every message affects state *as if* processed once—neither lost nor duplicated. Crucial nuance: true end-to-end "exactly once" across the open internet is mathematically impossible because of the **Two Generals' Problem** (no final ack can itself be 100% acknowledged). Kafka's `"exactly-once semantics" (EOS)` only works **inside closed Kafka-to-Kafka boundaries** (reading one Kafka topic, writing another Kafka topic + committing consumer offsets inside one Kafka transaction). It **cannot** wrap an external REST API, an SMTP email server, or a separate MySQL commit!

```mermaid
sequenceDiagram
    participant K as Kafka Broker
    participant W1 as Worker 1 (crashes)
    participant DB as MySQL Wallet DB
    participant W2 as Worker 2
    K->>W1: Deliver evt-991 (offset 500)
    W1->>DB: Credit +500 (COMMITTED!)
    Note over W1: Crashes before committing offset 500
    K->>W2: Redeliver evt-991 (at-least-once)
    W2->>DB: Needs idempotency check to avoid +500 again!
```

Look closely at that third step. Once `DB` committed `+500` and `W1` vanished before telling `K`, **no broker setting on earth** can undo `DB` without looking inside `DB` itself. That is why ack timing alone cannot prevent duplicates.

## Why ack timing alone fails: ack-before vs ack-after

Let's test both naive ack timings with small numbers (`1,000` events/sec):

1. **Naive Option A — Ack before processing:** Worker reads `evt-991`, immediately commits offset `500`, then starts crediting MySQL. If the container gets OOM-killed 5 ms later, MySQL never updated, yet Kafka thinks offset `500` is done forever. **Result: silent data loss.**
2. **Naive Option B — Ack after processing:** Worker reads `evt-991`, credits MySQL, then commits offset `500`. Zero data loss—until a crash hits between MySQL commit and Kafka commit. **Result: duplicate execution on redelivery.**

Because losing orders or money is unacceptable, **Option B (`at-least-once`) wins**—and the consumer makes duplicate runs harmless via **idempotency**.

## Idempotent consumers and HTTP idempotency keys

In math and APIs, an operation is **idempotent** if running it 1 time or 10 times produces the exact same end state: `f(f(x)) = f(x)`. Pressing an elevator call button is idempotent (pressing 5 times still calls the elevator once); toggling a light switch is *not* idempotent.

How do we turn a non-idempotent wallet credit (`balance = balance + 500`) into an idempotent consumer?

Give every event a unique **`event_id`** (such as UUID `evt-991`) created once by the producer, and store processed IDs in a **`processed_events`** table with a **UNIQUE / PRIMARY KEY constraint on `event_id` inside the EXACT SAME `@Transactional` database commit as the business change**.

```mermaid
flowchart TD
    In["Event evt-991 arrives"] --> Tx["Start @Transactional DB Transaction"]
    Tx --> Check{"INSERT event_id into processed_events"}
    Check -->|"Duplicate Key Error"| Skip["Rollback or Skip work"]
    Skip --> Ack1["Commit Kafka offset (safe duplicate)"]
    Check -->|"Inserted cleanly"| Work["Update wallet +500"]
    Work --> Commit["Commit DB Transaction"]
    Commit --> Ack2["Commit Kafka offset"]
```

Why must `processed_events` and the wallet update share the **same local database transaction**? Imagine checking Redis instead of MySQL: if MySQL commits `+500` and your app crashes before marking Redis, duplicates still slip through! Putting `processed_events` in the same ACID database makes "credit wallet + record `event_id`" all-or-nothing.

The same principle protects **REST APIs** (like Stripe or Razorpay payment endpoints) against client retries on shaky mobile networks:

1. The mobile app generates a UUID `Idempotency-Key: pay-8821-abc` **before** sending `POST /payments` (and reuses that exact same key on automatic retries).
2. The server looks up `Idempotency-Key` in an `idempotency_keys` table:
   - First time seeing `pay-8821-abc`? Lock the key (`IN_PROGRESS`), charge once, store the JSON response (`COMPLETED`), and return `201 Created`.
   - Seen again while `COMPLETED`? Skip charging and immediately return the stored `201 Created` body!

```mermaid
stateDiagram-v2
    [*] --> NewKey: POST /payments with Idempotency-Key
    NewKey --> InProgress: Lock key in DB
    InProgress --> Completed: Charge succeeds & save response
    Completed --> Completed: Duplicate retry -> return saved JSON
    InProgress --> Failed: Payment gateway declined -> unlock or save failure
```

Also watch out for **natural uniqueness vs synthetic IDs**: if inserting `orders (order_number UNIQUE)`, a `UNIQUE` constraint on `order_number` gives free idempotency without a separate table. When updates add or subtract numbers (`balance += 500`), a `processed_events` table (or an explicit `ledger_entries (transaction_id UNIQUE)`) is essential.

## Spring Boot connection

Let's wire a complete idempotent Kafka consumer in Spring Boot using JPA and `@Transactional`.

First, the deduplication entity mapped to a table with a `UNIQUE` constraint:

```java
@Entity
@Table(name = "processed_events")
public class ProcessedEvent {

    @Id
    @Column(name = "event_id", nullable = false, updatable = false)
    private String eventId;

    @Column(nullable = false)
    private Instant processedAt;

    protected ProcessedEvent() {}

    public ProcessedEvent(String eventId, Instant processedAt) {
        this.eventId = eventId;
        this.processedAt = processedAt;
    }
}
```

Next, the transactional wallet service and Kafka listener:

```java
@Service
public class WalletCreditService {

    private final ProcessedEventRepository processedRepo;
    private final WalletRepository walletRepo;

    public WalletCreditService(
            ProcessedEventRepository processedRepo,
            WalletRepository walletRepo) {
        this.processedRepo = processedRepo;
        this.walletRepo = walletRepo;
    }

    @Transactional
    public void applyCreditOnce(WalletCreditEvent event) {
        // Insert first (or check inside transaction); unique PK rejects duplicates atomically.
        int inserted = processedRepo.insertIgnore(event.eventId(), Instant.now());
        if (inserted == 0) {
            // Already processed earlier: exit cleanly without touching wallet!
            return;
        }
        walletRepo.addBalance(event.walletId(), event.amount());
    }
}
```

```java
@Component
public class WalletKafkaListener {

    private final WalletCreditService creditService;

    public WalletKafkaListener(WalletCreditService creditService) {
        this.creditService = creditService;
    }

    @KafkaListener(topics = "wallet-credits", groupId = "wallet-workers")
    public void onMessage(WalletCreditEvent event, Acknowledgment ack) {
        creditService.applyCreditOnce(event);
        // Acknowledge ONLY after DB transaction commits safely.
        ack.acknowledge();
    }
}
```

Line by line:
- `ProcessedEvent` stores `eventId` as the primary key (`@Id`), guaranteeing database-level uniqueness even if two threads race concurrently.
- `insertIgnore(...)` runs a native `INSERT IGNORE INTO processed_events ...` (MySQL) or `ON CONFLICT DO NOTHING` (PostgreSQL). Returning `0` rows affected proves another run already committed that `eventId`.
- `@Transactional` wraps both the `processed_events` insert and `walletRepo.addBalance(...)` together: either both commit or both roll back.
- `ack.acknowledge()` fires only after `applyCreditOnce` commits, ensuring `at-least-once` safety with manual ack (`AckMode.MANUAL_IMMEDIATE`).

## Real-world example

Payment platforms such as **Stripe** publicly document the `Idempotency-Key` HTTP header pattern so merchants retrying timed-out `POST /v1/charges` requests over flaky networks never accidentally bill a shopper twice. Stripe caches the response status and body tied to that key (commonly expiring keys after 24 hours).

In an **illustrative design** for a digital wallet service processing **2,000 top-ups/sec**, a Kafka consumer reads `WalletTopUpEvent` records and writes both a ledger row (`transaction_id UNIQUE`) and `processed_events` inside one MySQL transaction before committing offsets. Even during rolling Kubernetes deployments where pods get restarted mid-batch and Kafka redelivers the last 50 messages, duplicate `transaction_id` inserts affect `0` rows, guaranteeing every wallet receives its top-up **at most and at least once in effect**.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Prevents silent data loss AND duplicate charges/credits; works cleanly with standard databases and Kafka without fragile 2PC |
| Disadvantages | Adds 1 extra DB insert/check per event; `processed_events` table grows over time and needs periodic pruning (TTL cleanup jobs) |
| Alternatives | At-most-once (skip retries/dedup — acceptable only for loss-tolerant logs/metrics); Kafka EOS (only works inside Kafka-to-Kafka streams) |
| When to choose | Use **at-least-once + idempotent consumers** for virtually all payments, orders, inventory, and wallet events |

## Confusion trap

### Mistake 1: Acknowledging a message before processing it
**Wrong idea:** "Commit the Kafka offset first as soon as the message arrives so it never re-triggers."
**Correct idea:** If the worker crashes 10 ms later before finishing DB work, the message is permanently lost. Always process and commit the DB first, then acknowledge.

### Mistake 2: Believing Kafka's "exactly-once" stops duplicate emails or double HTTP calls
**Wrong idea:** "I turned on `enable.idempotence=true` and Kafka transactions, so my email sender and third-party payment calls run exactly once."
**Correct idea:** Kafka EOS covers Kafka producer -> broker -> Kafka consumer/producer pipelines. Once your listener sends an email over SMTP or calls an external bank API, Kafka cannot roll back that external side effect; you still need an idempotency key on the downstream side.

### Mistake 3: Storing processed IDs in Redis while updating MySQL
**Wrong idea:** "I will keep processed `event_id` keys in Redis to save MySQL writes."
**Correct idea:** Updating MySQL and updating Redis are two separate systems with no single atomic commit. If MySQL commits and the process crashes before Redis writes `SET`, the redelivered message skips deduplication and duplicates the work! Keep `processed_events` in the same DB transaction whenever possible.

## Interview tip

If asked: **"How do you guarantee a payment or wallet message isn't lost and isn't processed twice?"**

Say the classic gold-standard phrase right away:
> **"At-least-once delivery paired with idempotent consumers."** First, configure producers and consumers so messages are only acknowledged *after* the database commit succeeds—preventing message loss. Second, attach a unique `event_id` (or HTTP `Idempotency-Key`) and insert it into a `processed_events` table with a `UNIQUE` constraint inside the exact same ACID `@Transactional` block as the business update. Any duplicate redelivery hits the unique constraint, skips the work cleanly, and acknowledges the message.

Follow-up question to expect:
- *"What if `processed_events` grows to 500 million rows?"* Mention partitioning by day/month or running scheduled retention cleanup after your broker's retention window (e.g., drop rows older than 14–30 days), and ensuring keys stay immutable for active retry windows.

## Key takeaways

1. Network timeouts and worker crashes right before acknowledgments mean brokers and API clients must retry—producing duplicates.
2. **At-most-once** may lose work; **at-least-once** never loses work if retried, at the cost of occasional duplicates.
3. **Exactly-once** in Kafka applies only within closed Kafka-to-Kafka transactional pipelines, never to external HTTP APIs, SMTP emails, or standalone DB commits.
4. Never acknowledge a message before persisting the work; ack-after-work guarantees no silent loss.
5. Make consumers **idempotent** by recording each unique `event_id` inside a `processed_events` table (with a `UNIQUE` key) in the **exact same database transaction** as the business mutation.
6. Protect user-facing REST write endpoints (`POST /payments`) with client-generated **`Idempotency-Key`** headers stored alongside cached responses.
7. Natural unique constraints (such as `order_number UNIQUE`) provide free idempotency on inserts, whereas balance increments need explicit deduplication IDs.
8. Remember to prune old `processed_events` rows safely past your retention window so the deduplication index stays fast.

## Quick check

### Why can messages repeat in a message queue?
A worker can finish updating the database and then crash or time out right before its acknowledgment reaches the broker, causing the broker to redeliver the unacknowledged message to another worker.

### How do you make a Kafka consumer idempotent in Spring Boot?
Attach a unique `event_id` to each event and insert it into a `processed_events` table with a unique primary key inside the exact same `@Transactional` database commit as the business update, skipping work if the ID already exists.

### Why is acknowledging before processing dangerous?
If the consumer crashes after acknowledging the message but before committing its database update, the broker considers the message complete and never sends it again, silently losing data.

### Does Kafka "exactly-once" protect an external email or bank API call?
No. Kafka transactions only keep Kafka topic reads, topic writes, and offset commits atomic inside Kafka; external HTTP or SMTP calls still require downstream idempotency keys.

### What is the difference between `at-most-once` and `at-least-once`?
`At-most-once` never retries (so messages can be lost on failure, never duplicated), whereas `at-least-once` retries until acknowledged (no silent loss, yet duplicates are possible).

### Why must `processed_events` live in the same database as the wallet update?
So inserting the `event_id` and updating the wallet balance succeed or fail together in one ACID transaction; storing IDs in a separate cache like Redis risks crashing between the two commits.

## Next

Next: **Distributed Transactions and Saga** — our single-service consumers handle duplicates safely inside one `@Transactional` database, yet real checkouts span multiple independent services (`Order`, `Payment`, `Inventory`) with separate databases. What happens when step 2 succeeds and step 3 fails?
