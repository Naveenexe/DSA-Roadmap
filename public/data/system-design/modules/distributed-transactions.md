## What and why

In our previous lesson on Delivery Guarantees and Idempotent Consumers, we used a single database's `@Transactional` block to make wallet updates and event deduplication atomic inside one service.

Now assume our system grows into separate services—or separate sharded databases—for **Order**, **Payment**, and **Inventory**. A customer clicks **Place Order**:

1. `Order Service` saves the new order in `Orders DB` (`PENDING`).
2. `Payment Service` charges `₹2,000` in `Payments DB` (`CHARGED`).
3. `Inventory Service` tries to reserve 1 pair of sneakers in `Inventory DB`—and discovers **0 items left in stock**!

In a monolith with one MySQL database, Spring's `@Transactional` would roll back Steps 1, 2, and 3 together cleanly. Across three separate databases owned by three separate services, a single local `@Transactional` **cannot touch `Payments DB` or `Inventory DB`**. Now the shopper's card has been charged `₹2,000` for an out-of-stock order!

What breaks if we ignore cross-service failures? Money gets charged without inventory, orders hang forever in half-finished states, and customer support handles angry manual refunds every day. How do distributed systems keep multi-service workflows consistent—either via **Two-Phase Commit** or **Sagas with the Transactional Outbox**?

## Why Two-Phase Commit (2PC) breaks down at microservice scale

The classical textbook solution for multi-database transactions is **Two-Phase Commit (2PC)** led by a central transaction coordinator:

- **Phase 1 (Prepare / Vote):** Coordinator asks `Orders DB`, `Payments DB`, and `Inventory DB`: *"Lock these rows on disk and promise you can commit."* Each DB acquires exclusive locks and replies `YES` or `NO`.
- **Phase 2 (Commit / Abort):** Only if **all** participants reply `YES`, the coordinator tells everyone `COMMIT`. If even one replies `NO`, everyone runs `ABORT`.

Why do modern web microservices avoid 2PC?

1. **Blocking on coordinator crash:** If the coordinator crashes right after Phase 1 while participants already replied `YES`, every database holds row locks **indefinitely** waiting to learn whether to commit or abort.
2. **Slow tail latency:** Everyone moves at the speed of the slowest database over the network, holding locks across multiple round-trips (`50–200 ms`), crushing throughput under load.
3. **Incompatible APIs:** External services (such as Stripe, Razorpay, or an airline partner API) do not expose 2PC `PREPARE` / `COMMIT` lock hooks at all!

Because holding distributed locks does not scale, modern microservices replace 2PC with **Sagas**.

## How the Saga pattern works (forward vs compensating actions)

Think of booking a holiday package across three independent agencies: Flight, Hotel, and Car Rental. You reserve the Flight first (`Booked!`), then try to book the Hotel (`Sold out!`). You cannot ask the airline to magically erase history with an SQL `ROLLBACK`. Instead, you submit a **cancellation request** (a brand-new business action) to refund your flight!

A **Saga** breaks one large distributed workflow into a sequence of **small local ACID transactions**, one per service. Every local step updates its own database and emits a success or failure signal to trigger the next step.

- If every step succeeds, the saga completes.
- If Step 3 fails, the saga executes **compensating actions** backward (Step 2 undo -> Step 1 undo) to leave business state consistent again.

```mermaid
sequenceDiagram
    participant O as Order Service
    participant P as Payment Service
    participant I as Inventory Service
    O->>P: 1. Charge Rs 2000
    P-->>O: 2. Charged OK
    O->>I: 3. Reserve sneakers
    I-->>O: 4. Out of stock! (Failure)
    O->>P: 5. Compensate: Refund Rs 2000
    P-->>O: 6. Refunded
    O->>O: 7. Mark Order CANCELLED
```

Notice two crucial realities about Sagas:

1. **A compensating action is NOT a database rollback:** It is a brand-new forward transaction (a `Refund` record or `+1` stock adjustment) that stays visible in audit logs and must itself be **idempotent** in case the refund command is retried!
2. **No Isolation (`I` in ACID is missing):** Between Step 2 (payment charged) and Step 7 (order cancelled), another screen reading the customer's account sees `Payment: CHARGED` and `Order: PENDING`. Your UI and downstream services must tolerate temporary intermediate states (like `PENDING` / `CANCELLING`).

Also remember the **pivot transaction** rule: put the hardest-to-undo step (or un-cancellable step) carefully, and design steps as *compensatable* (can refund), *pivot* (the commit point—after this passes, remaining steps must succeed via retries), and *retriable* (steps after the pivot, like sending receipt emails, that are guaranteed to succeed eventually with retries).

## Choreography vs Orchestration sagas

There are two ways services coordinate a Saga:

1. **Choreography (event-driven, no central boss):** Each service listens to Kafka events and emits its own next event—`OrderService` emits `OrderCreated` -> `PaymentService` listens, charges, and emits `PaymentCharged` -> `InventoryService` listens, reserves, or emits `InventoryFailed` -> `PaymentService` listens and refunds. Good for small flows (2 to 3 steps) with loose coupling; messy once you reach 6+ steps because no single file shows the full workflow and cyclic loops are easy to trigger accidentally.
2. **Orchestration (central coordinator):** One **Saga Orchestrator** service tells each participant what to do next (`Charge`, `Reserve`, or on failure `Refund`), often storing state in a DB state machine (`STARTED -> CHARGED -> FAILED -> REFUNDED`).

```mermaid
flowchart TD
    Orch["Order Saga Orchestrator"] -->|"1. Command: Charge"| Pay["Payment Service"]
    Pay -->|"2. Reply: Charged"| Orch
    Orch -->|"3. Command: Reserve"| Inv["Inventory Service"]
    Inv -->|"4. Reply: Out of Stock"| Orch
    Orch -->|"5. Compensate: Refund"| Pay
```

| Aspect | Choreography (Events) | Orchestration (Coordinator) |
| :--- | :--- | :--- |
| Control | Decentralized across listeners | Single orchestrator tracks state |
| Adding steps | Simple for 2–3 steps; chaotic past 5 steps | Clear workflow logic in one place |
| Risk | Hidden dependencies, event cycles | Orchestrator can become complex ("smart hub") if overloaded with domain rules |
| Best fit | Small decoupled workflows | Complex multi-step checkouts, booking pipelines |

## Closing the dual-write gap with the Transactional Outbox

Wait—one sneaky failure breaks both Sagas and plain Kafka producers! Look closely at Step 1 in `OrderService`:

1. Insert `Order (status = PENDING)` into `Orders DB`.
2. Call `kafkaTemplate.send("orders", event)`.

What happens if `Orders DB` commits cleanly and the pod loses power `1 ms` **before** `kafkaTemplate.send` reaches Kafka? The order sits stuck in `PENDING` forever because `PaymentService` never received the event! Conversely, if you publish to Kafka first and `Orders DB` rolls back on a validation check, `PaymentService` charges money for an order that does not exist!

This is the **Dual-Write Problem**, and the **Transactional Outbox** pattern fixes it cleanly:

1. Add an `outbox_events` table inside **`Orders DB`** (the exact same MySQL database as `orders`).
2. Inside one `@Transactional` method, insert the `orders` row **AND** insert an `outbox_events` row (`payload`, `topic`, `status = NEW`). Now DB write and event recording are 100% atomic!
3. A background **relay worker** (either a Spring `@Scheduled` poller querying `outbox_events` or a Change Data Capture tool like **Debezium** reading MySQL binlogs) reads new outbox rows and publishes them to Kafka reliably (**at-least-once**).
4. Once Kafka confirms `ack`, mark the outbox row `SENT` (and downstream consumers rely on idempotency if the relay crashes right before marking `SENT`).

```mermaid
flowchart TD
    Svc["OrderService (@Transactional)"] -->|"1. Atomic local commit"| DB[("MySQL: orders + outbox_events")]
    Relay["Outbox Relay / Debezium CDC"] -->|"2. Poll or tail binlog"| DB
    Relay -->|"3. Publish (at-least-once)"| Kafka[("Kafka Topic")]
    Kafka --> Cons["Idempotent Consumer (Payment)"]
```

## Spring Boot connection

Here is a practical **Transactional Outbox** setup in Spring Boot so local DB saves and Kafka events never diverge:

```java
@Service
public class OrderCheckoutService {

    private final OrderRepository orderRepo;
    private final OutboxRepository outboxRepo;

    public OrderCheckoutService(OrderRepository orderRepo, OutboxRepository outboxRepo) {
        this.orderRepo = orderRepo;
        this.outboxRepo = outboxRepo;
    }

    @Transactional
    public Order placeOrder(OrderRequest req) {
        Order saved = orderRepo.save(new Order(req.userId(), req.sku(), "PENDING"));
        // Same DB transaction commits both the order AND the outbox event row.
        OutboxEvent evt = OutboxEvent.newEvent(
            "order-events",
            saved.getId().toString(),
            toJson(new OrderCreatedEvent(saved.getId(), req.amount()))
        );
        outboxRepo.save(evt);
        return saved;
    }
}
```

And the relay publisher running on a schedule (with `SELECT ... FOR UPDATE SKIP LOCKED` when running multiple pods):

```java
@Component
public class OutboxRelayScheduler {

    private final OutboxRepository outboxRepo;
    private final KafkaTemplate<String, String> kafkaTemplate;

    public OutboxRelayScheduler(
            OutboxRepository outboxRepo,
            KafkaTemplate<String, String> kafkaTemplate) {
        this.outboxRepo = outboxRepo;
        this.kafkaTemplate = kafkaTemplate;
    }

    @Scheduled(fixedDelay = 200)
    @Transactional
    public void publishPendingEvents() {
        List<OutboxEvent> batch = outboxRepo.claimBatchForPublish(50);
        for (OutboxEvent evt : batch) {
            // Wait synchronously for broker ack before marking SENT.
            kafkaTemplate.send(evt.getTopic(), evt.getAggregateKey(), evt.getPayload()).join();
            evt.markSent();
        }
    }
}
```

Line by line:
- `@Transactional` on `placeOrder` guarantees `orders` and `outbox_events` commit together—neither can exist without the other.
- `@Scheduled(fixedDelay = 200)` wakes every 200 ms after the prior run completes, grabbing up to `50` unsent rows (`FOR UPDATE SKIP LOCKED` avoids two app pods claiming the same outbox row).
- `.join()` waits for Kafka's broker acknowledgment before `evt.markSent()` commits, turning failures into safe retries (paired with idempotent consumers downstream).

## Real-world example

Booking a multi-step trip (flight + hotel + airport taxi) is the textbook Saga story. If the airline ticket succeeds (`₹12,000` charged) and the partner hotel API returns `No rooms available`, the travel orchestrator triggers a compensating `CancelFlight + Refund` command to the airline service and marks the itinerary `FAILED` instead of stranding the traveler with an unwanted ticket.

In an **illustrative design** for a scalable e-commerce checkout handling `500 orders/sec`, an **Orchestrator Saga** paired with the **Transactional Outbox** ensures `Orders`, `Payments`, and `Inventory` never lock each other across slow network calls while recovering deterministically when stock runs out or a worker crashes mid-checkout.

## Trade-offs

| Pattern | Advantages | Disadvantages | When to choose |
| :--- | :--- | :--- | :--- |
| **Saga (Orchestration / Choreography)** | Scales without cross-DB locks; works across external APIs and different DB engines | No isolation (dirty/pending reads visible mid-saga); must code and test compensating actions | Microservices checkouts, travel bookings, multi-step fulfillment |
| **Two-Phase Commit (2PC)** | Strong ACID atomicity across compatible DBs | Coordinator failure blocks locks; high tail latency; external REST APIs cannot join | Legacy tightly coupled DBs on the same fast LAN with tiny concurrency |
| **Transactional Outbox** | Eliminates DB-vs-Kafka dual-write split atomically | Adds outbox table + cleanup + relay/CDC lag (`50–200 ms`); delivers at-least-once | Practically every service publishing domain events to Kafka or RabbitMQ |

## Confusion trap

### Mistake 1: Thinking a compensating action is an automatic database rollback
**Wrong idea:** "In a Saga, if Step 3 throws an exception, Spring rolls back Steps 1 and 2 automatically."
**Correct idea:** Steps 1 and 2 already committed their local DB transactions! You must write explicit forward **compensating actions** (refund payment, restock item, cancel booking) that create new compensating records.

### Mistake 2: Expecting Saga transactions to be isolated
**Wrong idea:** "Other users will never see an order in `PENDING` or half-paid state during a Saga."
**Correct idea:** Because each local step commits before the next begins, other requests can read intermediate states (`PENDING`, `CANCELLING`). Build your APIs and UI around explicit state transitions and retries.

### Mistake 3: Calling `kafkaTemplate.send()` right inside `@Transactional` without an Outbox
**Wrong idea:** "Putting `kafkaTemplate.send()` at the bottom of my `@Transactional` method guarantees MySQL and Kafka stay in sync."
**Correct idea:** Kafka is not part of the MySQL transaction! Either Kafka succeeds and MySQL validation fails on commit, or MySQL commits and the process dies before Kafka finishes sending. Use the **Transactional Outbox** so both state and event commit inside the same DB transaction.

## Interview tip

If asked: **"How do you handle a transaction that spans Order, Payment, and Inventory microservices?"**

Do not just draw the happy path! Walk through the failure path and dual-write fix:
> One `@Transactional` cannot span three separate databases, and 2PC holds slow blocking locks and breaks on external payment gateways. Instead, I use a **Saga** (orchestrated for a 3+ step checkout) where each service commits a local transaction and publishes via a **Transactional Outbox**. On the failure path—say Payment charges `₹2,000` and Inventory reports out of stock—the orchestrator triggers an idempotent **compensating action** to refund Payment and transitions the Order to `CANCELLED`. Meanwhile, the UI safely shows intermediate `PENDING` state.

Follow-up question to expect:
- *"What if your refund command gets delivered twice?"* Link right back to our previous lesson: the compensating `Refund` action must itself be **idempotent** using `processed_events` or a unique `refund_id`.

## Key takeaways

1. A single Spring `@Transactional` only protects one database; workflows spanning independent services need **2PC** or **Sagas**.
2. **Two-Phase Commit (2PC)** locks resources across network calls and stalls if the coordinator crashes, making it unsuitable for most microservices.
3. A **Saga** runs a chain of local transactions; when one fails, **compensating actions** undo prior committed steps with new forward business operations.
4. Sagas sacrifice isolation (**I** in ACID), so APIs and UIs see explicit intermediate states like `PENDING` and `CANCELLED`.
5. Use **Choreography** (event listeners) for small 2–3 step flows and **Orchestration** (a coordinator state machine) when workflows grow complex.
6. Writing to a database and publishing to Kafka separately creates a **dual-write bug** where crashes leave them out of sync.
7. The **Transactional Outbox** commits both business data and an `outbox_events` row in the same local transaction, then a relay or Debezium CDC publishes safely to Kafka.
8. Every Saga action and compensating action must be **idempotent** because outbox relays deliver at-least-once.

## Quick check

### What is a compensating action in a Saga?
A new forward business transaction (such as issuing a refund or releasing reserved inventory) that reverses the business effect of an earlier committed local transaction when a later step fails.

### What problem does the Transactional Outbox pattern solve?
It solves the dual-write problem between a local database and a message broker by saving both the business entity and the event row in the exact same ACID database transaction before a relay publishes to Kafka.

### Why do microservices generally avoid Two-Phase Commit (2PC)?
Because 2PC holds exclusive locks across multiple network round-trips, suffers from coordinator crash blocking, and cannot include external REST/payment gateways that lack prepare/commit protocols.

### What is the difference between Saga Choreography and Orchestration?
In Choreography, services listen and emit events with no central coordinator; in Orchestration, one central orchestrator commands each step and triggers compensations on failure.

### Do Sagas provide full ACID isolation?
No. Each local step commits immediately, meaning other queries can observe intermediate states (`PENDING` or `CANCELLING`) until the Saga finishes or compensates.

### Why must compensating actions be idempotent?
Because outbox relays and message brokers deliver commands **at-least-once**, so a retried refund or cancel command must refund or cancel only once.

## Next

Next: **Leader Election and Consensus** — across our Kafka partitions, Redis Cluster primaries, DB primaries, and Saga orchestrators, one critical question remains: when the current leader machine crashes, how do distributed nodes safely elect **exactly one** new leader without splitting into two competing leaders?
