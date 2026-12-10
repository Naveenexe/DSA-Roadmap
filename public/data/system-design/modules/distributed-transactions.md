## What and why
When one action updates several services with separate databases, a single `@Transactional` cannot cover it.

## How it works
**Two-phase commit** asks all participants to prepare, then commit. It can block if the coordinator fails. A **saga** is a chain of local transactions; if a step fails, **compensating actions** undo earlier ones. Sagas can be **orchestrated** by one coordinator or **choreographed** through events. The **outbox pattern** saves the data and the event in one local transaction, and a separate process publishes the event.

```mermaid
sequenceDiagram
    participant O as Order
    participant P as Payment
    participant I as Inventory
    O->>P: Charge
    P-->>O: Charged
    O->>I: Reserve item
    I-->>O: Out of stock
    O->>P: Refund
    O->>O: Mark order cancelled
```

## Spring Boot connection
Write the order and an outbox row in one transaction, then publish the row to Kafka with a scheduled job or a change-data-capture tool.

## Real-world example
Booking a trip: if the hotel fails after the flight is booked, the flight is cancelled.

## Trade-offs
Sagas scale and avoid long locks, but others can see half-finished states and compensation logic must be written.

## Confusion trap
A compensation is a new action, such as a refund, not a database rollback.

## Interview tip
Draw the failure path, not only the successful one.

## Quick check
### What is a compensating action?
A step that reverses the effect of an earlier one.
### What does the outbox pattern solve?
Saving data and publishing its event without losing either.
