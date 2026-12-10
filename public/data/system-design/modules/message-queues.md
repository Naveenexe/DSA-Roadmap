## What and why

In our previous lesson on Back-of-the-Envelope Estimation, we calculated how many requests per second our servers, caches, read replicas, and shards must handle during normal hours and 3x to 5x peak spikes. Our architecture now has a load balancer, stateless Spring Boot app servers, Redis caches, read replicas, and sharded databases.

Now imagine a user clicks **Place Order** on your e-commerce app. In a basic CRUD design, one `@PostMapping("/orders")` controller method runs five steps back-to-back on the same HTTP thread:

1. Save the order row in MySQL (`30 ms`).
2. Deduct stock in the inventory service (`50 ms`).
3. Send a confirmation email through an external SMTP provider (`800 ms`).
4. Generate a PDF invoice (`400 ms`).
5. Record an event in the analytics database (`120 ms`).

The user waits `1,400 ms` just to see a confirmation page. Worse, if the email provider stalls for `10 seconds` during a sale, Tomcat request threads fill up waiting on email, and customers cannot place orders at all.

What breaks if we do not fix this? A non-critical task (sending email or logging analytics) crashes your core revenue path (taking orders), and a 3x flash-sale spike overwhelms slow workers.

A **message queue** (such as Apache Kafka or RabbitMQ) solves this by letting the order service drop follow-up work into a durable buffer and reply right away. What new problem does this create? Follow-up tasks finish later (eventually), messages can arrive twice or fail repeatedly, and your team must run and monitor a broker cluster.

## How a message queue works step by step

Think of a busy restaurant counter. When you pay, the cashier does not stop taking orders to cook your burger. Instead, the cashier prints an order ticket, clips it onto the kitchen rail, and hands you a receipt in `5 seconds`. Cooks pull tickets at their own steady pace.

In software, the **producer** is the cashier (your Order service), the **broker** is the ticket rail (Kafka or RabbitMQ), and the **consumer** is a cook (Email, Inventory, or Analytics workers).

```mermaid
flowchart TD
    User["Customer Browser"] -->|"1. POST /orders"| OrderSvc["Order Service (Producer)"]
    OrderSvc -->|"2. Save order in MySQL"| OrderDB[("MySQL Orders Shard")]
    OrderSvc -->|"3. Publish OrderCreated event"| Topic[("Broker Topic: orders")]
    OrderSvc -->|"4. Return 201 Created (40 ms)"| User
    Topic --> Email["Email Consumers"]
    Topic --> Inv["Inventory Consumers"]
    Topic --> Ana["Analytics Consumers"]
```

Notice the two phases here. The synchronous path (steps 1 to 4) finishes in roughly `40 ms` because a MySQL insert and a broker append are both fast operations. The asynchronous workers fan out afterwards, so slow SMTP servers never block checkout.

Assume a flash sale pushes **3,000 orders/sec** into your Order service for 60 seconds, while your Email worker can only send **500 emails/sec**:

1. In second 1, the Order service appends `3,000` `OrderCreated` events to the broker and returns `201 Created` to all `3,000` buyers.
2. The Email workers send `500` emails in second 1. The remaining `2,500` events stay safely stored on disk inside the broker.
3. After 60 seconds, `180,000` orders arrived and `30,000` emails went out. The unread backlog (**consumer lag**) is `150,000` messages.
4. Once the burst ends, Email workers drain those `150,000` queued messages over the next 5 minutes without dropping one email.

Smoothing sudden bursts like this is called **load leveling**.

## Topics, partitions, offsets, and consumer groups in Kafka

Not all brokers store messages alike. Traditional queues like **RabbitMQ** push tasks to workers and delete each message once acknowledged (**ack**). Event streaming logs like **Apache Kafka** append messages to an immutable disk log and keep them for a retention window (such as 7 days), even after consumers read them.

Let's define Kafka's four key terms with small numbers:

1. **Topic:** A named stream of events, such as `orders`.
2. **Partition:** Each topic splits into ordered, append-only logs (`Partition 0`, `Partition 1`, `Partition 2`) across broker nodes so one machine never limits writes. Ordering is guaranteed **only within one partition**, never across different partitions.
3. **Message key:** Passing `orderId = 42` as the key lets Kafka compute `hash("42") % 3 = 1`, so `OrderCreated`, `OrderPaid`, and `OrderShipped` for order `42` all land inside `Partition 1` in strict order.
4. **Offset:** Each record inside a partition receives a sequential position (`0`, `1`, `2`, `3`). Each consumer group saves its **offset** (bookmark) per partition.

```mermaid
flowchart TD
    Prod["Producer writes key=order-42"] -->|"hash(key) % 3 = 1"| P1
    subgraph TopicOrders["Topic: orders (3 Partitions)"]
        P0["Partition 0: [0, 1, 2]"]
        P1["Partition 1: [0: Created, 1: Paid, 2: Shipped]"]
        P2["Partition 2: [0, 1]"]
    end
    subgraph EmailGroup["Consumer Group: email-workers"]
        C1["Email Worker 1 (P0, P1)"]
        C2["Email Worker 2 (P2)"]
    end
    subgraph AnalyticsGroup["Consumer Group: analytics-workers"]
        A1["Analytics Worker 1 (P0, P1, P2)"]
    end
    P0 --> C1
    P1 --> C1
    P2 --> C2
    P0 --> A1
    P1 --> A1
    P2 --> A1
```

Two core Kafka rules appear right in this diagram. First, **within one consumer group** (`email-workers`), each partition belongs to only one worker at a time so two workers never email the same customer twice. Second, **independent consumer groups** (`email-workers` and `analytics-workers`) track separate offsets, so both groups read the full stream without deleting each other's events.

What happens if you add a 4th pod to `email-workers` while `orders` has only 3 partitions? Workers 1, 2, and 3 handle one partition each, and Worker 4 sits **idle** doing zero work. To run more parallel workers in one group, you must increase the partition count.

## Comparing Kafka and RabbitMQ

Kafka and RabbitMQ solve different primary workloads:

| Feature | Apache Kafka (Event Log) | RabbitMQ (Task Queue) |
| :--- | :--- | :--- |
| Delivery model | Consumers **pull** batches by offset | Broker **pushes** messages to workers |
| After read | Kept on disk for retention window (replayable) | Removed from queue after `ack` |
| Parallel scaling | Capped by topic partition count | Add competing workers on one queue anytime |
| Routing | Topic + key hash to partition | Rich exchanges (`direct`, `topic`, `headers`) |
| Best fit | High-throughput streams, audit logs, multi-group fan-out | Background jobs, per-message routing, priority/delay queues |

Pick **RabbitMQ** for classic background tasks (such as resizing photos) needing flexible routing, priority queues, or dynamic worker scaling without partition limits. Pick **Kafka** when several independent services consume the same business events, when strict per-key order at high throughput matters, or when you want to replay older events to populate a new database or search index.

## Failure cases and dead-letter topics

Queues absorb spikes, yet they introduce four failure scenarios you must design for.

First, **a poison message traps a worker in a crash loop**. Suppose offset `500` holds malformed JSON that throws an unhandled exception before committing offset `500`. Kafka re-delivers offset `500` after restart, crashing forever and stalling `501` and `502` behind it. Fix this with bounded retries (say, 3 attempts with backoff) followed by routing the broken record into a **Dead-Letter Topic (DLT)** such as `orders-dlt`, then committing offset `500` so the main partition moves on.

```mermaid
stateDiagram-v2
    [*] --> Consuming: Read offset 500
    Consuming --> Acked: Processing succeeds
    Acked --> [*]: Commit offset 500
    Consuming --> Retrying: Exception thrown (attempt 1..3)
    Retrying --> Consuming: Backoff elapsed
    Retrying --> DeadLetterTopic: Retries exhausted
    DeadLetterTopic --> [*]: Send alert and advance to 501
```

Second, **consumer lag climbs silently**. If producers emit `2,000` events/sec while workers handle `1,200` events/sec, backlog grows by `800` events every second. If lag exceeds the retention period (say, 7 days), old unprocessed events vanish. Monitor lag metrics continuously and scale partitions and workers early.

Third, **duplicate delivery occurs after a crash**. A worker reads offset `500`, sends an email, and crashes just before saving offset `500`. Its replacement receives offset `500` again. Consumers must therefore be safe to re-run (we cover **idempotent consumers** in detail soon).

Fourth, **dual-write mismatch between MySQL and Kafka**. If MySQL commits order `42` and the network drops right before `kafkaTemplate.send(...)`, your database has an order with no Kafka event. Writing the event to an `outbox` table inside the **same MySQL transaction** and forwarding rows to Kafka (**Transactional Outbox**) closes that gap.

## Spring Boot connection

Spring Boot connects via **Spring for Apache Kafka** (`spring-kafka`).

In `pom.xml` (check your Spring Boot parent POM for managed versions):

```xml
<dependency>
    <groupId>org.springframework.kafka</groupId>
    <artifactId>spring-kafka</artifactId>
</dependency>
```

Configuration in `application.yml`:

```yaml
spring:
  kafka:
    bootstrap-servers: kafka-1:9092,kafka-2:9092
    producer:
      acks: all
      retries: 3
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.springframework.kafka.support.serializer.JsonSerializer
    consumer:
      group-id: email-workers
      auto-offset-reset: earliest
      enable-auto-commit: false
```

Line by line:
- `bootstrap-servers`: seed broker addresses so clients discover every partition leader in the cluster.
- `acks: all`: wait until the leader and all in-sync replicas write the event before confirming.
- `auto-offset-reset: earliest`: start from offset `0` if a brand-new group has no saved offset yet.
- `enable-auto-commit: false`: commit offsets only after the listener succeeds, never on a blind timer.

Producer and consumer code:

```java
@Service
public class OrderEventPublisher {

    private final KafkaTemplate<String, OrderCreatedEvent> kafkaTemplate;

    public OrderEventPublisher(KafkaTemplate<String, OrderCreatedEvent> kafkaTemplate) {
        this.kafkaTemplate = kafkaTemplate;
    }

    public void publish(OrderCreatedEvent event) {
        // Key = orderId keeps all events for this order in one partition.
        kafkaTemplate.send("orders", String.valueOf(event.orderId()), event);
    }
}
```

```java
@Component
public class EmailNotificationListener {

    @RetryableTopic(attempts = "3", dltStrategy = DltStrategy.FAIL_ON_ERROR)
    @KafkaListener(topics = "orders", groupId = "email-workers")
    public void onOrderCreated(OrderCreatedEvent event) {
        sendReceipt(event.customerEmail(), event.orderId());
    }
}
```

Line by line:
- `kafkaTemplate.send(topic, key, event)` hashes `event.orderId()` to pick a deterministic partition and serializes the payload.
- `@KafkaListener` subscribes `email-workers` to `orders`.
- `@RetryableTopic` runs 3 attempts before sending failing payloads to `orders-dlt`, keeping healthy orders moving.

## Real-world example

Apache Kafka was built at **LinkedIn** (as documented by LinkedIn's engineering team) to move massive streams of user activity—profile views, job clicks, and feed updates—plus system metrics into search indexes, caches, and analytics pipelines without brittle point-to-point scripts.

In an **illustrative design** for an online checkout system, card payment runs synchronously over HTTP because the shopper needs an immediate approval or decline. Once payment settles, checkout publishes `OrderPaid` to Kafka. Independent consumer groups—email receipts, warehouse dispatch, PDF invoices, and analytics—process events at their own speed. If the PDF service restarts for 60 seconds, customers still check out cleanly and PDFs catch up right after.

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Decouples slow tasks from API latency; smooths traffic spikes; enables multi-group fan-out and Kafka replay |
| Disadvantages | Results arrive asynchronously; cluster operations and lag monitoring add overhead; must handle duplicates and poison pills |
| Alternatives | Direct HTTP/gRPC calls (when immediate confirmation is required); DB job tables (fine below ~50 jobs/sec) |
| When to choose | Use a queue whenever downstream work takes > 50 ms and does not block the user's immediate response, or when spikes threaten downstream DBs |

## Confusion trap

### Mistake 1: Scaling consumers past the partition count
**Wrong idea:** "Our 4-partition topic is lagging, so scaling consumers from 4 pods to 10 pods will more than double throughput."
**Correct idea:** One partition maps to at most one consumer per group. Pods 5 through 10 sit completely idle unless you also increase partitions.

### Mistake 2: Expecting global topic-wide ordering
**Wrong idea:** "Kafka delivers messages across the entire `orders` topic in exact send order."
**Correct idea:** Order is guaranteed **only inside a single partition**. Always set a partition key (such as `orderId`) when related events must stay ordered.

### Mistake 3: Believing queues prevent duplicates automatically
**Wrong idea:** "Once a message enters Kafka, my worker runs it once and never again."
**Correct idea:** Crashes before offset commits cause **at-least-once** redelivery. Consumers still need idempotent writes.

## Interview tip

If asked: **"Checkout takes 2 seconds because it calls inventory, email, PDF generation, and analytics. How do you fix it?"**

A strong, crisp answer:
> Keep inventory locking and payment capture synchronous because the buyer needs an instant yes or no. Right after the order commits (using a transactional outbox so DB write and event publish stay atomic), emit an `OrderCreated` event to Kafka and return `201 Created` in under 100 ms. Email, PDF generation, and analytics subscribe as independent consumer groups with retries and a dead-letter topic.

Common follow-ups:
- *"How do you keep `OrderPaid` from running ahead of `OrderCreated`?"* Key both by `orderId` so both share one partition.
- *"What if the email worker crashes for 2 hours?"* Kafka keeps events on disk across the retention window; monitor consumer lag and drain once healthy.

## Key takeaways

1. Message queues decouple producers from slow downstream work so traffic bursts or third-party outages do not stall user APIs.
2. **Load leveling** buffers excess events on broker disk so workers drain bursts at a sustainable rate.
3. Kafka appends events to **topics** split into **partitions**, keeping data for a retention period so multiple **consumer groups** can read and replay independently.
4. Kafka guarantees ordering **only within a single partition**, controlled by the message key (such as `orderId`).
5. Within one consumer group, extra consumers beyond the partition count sit idle.
6. RabbitMQ deletes tasks on `ack` and excels at per-message routing; Kafka excels at replayable high-throughput event streams.
7. Poison messages must route to a **Dead-Letter Topic (DLT)** after bounded retries so one bad payload does not block a partition.
8. Spring Boot uses `KafkaTemplate`, `@KafkaListener`, and `@RetryableTopic` to build resilient producers and consumers.

## Quick check

### Where is ordering guaranteed in Kafka?
Ordering is guaranteed only within a single partition. Pass a consistent key such as `orderId` so related events always map to the same partition.

### What is a consumer group?
A consumer group is a set of consumers sharing a topic's partitions so each partition goes to one worker in the group while each group keeps its own independent offsets.

### What happens if a topic has 4 partitions and a group starts 6 consumers?
Four consumers receive one partition each, and two sit completely idle because two instances in the same group cannot read the same partition simultaneously.

### Why use a Dead-Letter Topic (DLT)?
Without a DLT, a failing poison message crashes the worker and re-delivers the same offset forever, blocking every message behind it in that partition.

### When should work stay synchronous instead of using a message queue?
Keep work synchronous when the caller must see the result immediately before moving on—such as checking stock or charging a credit card at checkout.

### What is the Transactional Outbox problem and fix?
Writing to MySQL and publishing to Kafka separately can fail halfway, creating missing events; writing the event into a MySQL `outbox` table inside the same ACID transaction solves it.

## Next

Next: **Distributed Caching and Redis Cluster** — our message queues absorb write bursts, and remember our single Redis cache from Stage 1? What happens when one Redis machine runs out of RAM or CPU and we must split the cache across multiple nodes?
