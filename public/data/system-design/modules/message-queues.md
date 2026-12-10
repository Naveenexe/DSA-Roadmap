## What and why
A message queue lets one service hand work to another without waiting for it. Placing an order should not fail just because the email service is slow.

## How it works
A **producer** sends a message to a broker and a **consumer** processes it later. In Kafka, messages are appended to a **topic**, split into **partitions**. Order is guaranteed only within a partition, so use a key such as `orderId` to keep related messages together. A **consumer group** shares partitions among its members, and each consumer records its **offset**, the position it has read to. Kafka keeps messages for a retention period, so they can be replayed.

Queues such as RabbitMQ focus on delivering tasks to workers and removing them once acknowledged.

```mermaid
flowchart LR
    O[Order service] --> T[(Topic: orders)]
    T --> E[Email consumers]
    T --> I[Inventory consumers]
    T --> A[Analytics consumers]
```

## Spring Boot connection
Use Spring for Apache Kafka: `KafkaTemplate` to send and `@KafkaListener` to consume.

## Real-world example
Kafka was created at LinkedIn to move large streams of activity data.

## Trade-offs
Services are decoupled and traffic spikes are absorbed. In return, results arrive later, and you must run a broker and handle duplicates and failed messages (a **dead-letter topic**).

## Confusion trap
More consumers than partitions in one group does not add speed. The extra consumers sit idle.

## Interview tip
Say which work must be synchronous (taking payment) and which can wait (sending the receipt).

## Quick check
### Where is ordering guaranteed in Kafka?
Within a single partition.
### What is a consumer group?
Consumers that divide a topic's partitions between them.
