## What and why
Networks fail between "work done" and "acknowledgement sent", so messages can be lost or repeated.

## How it works
- **At most once:** may be lost, never repeated.
- **At least once:** not lost, may repeat. The usual choice.
- **Exactly once:** possible only within defined limits, such as Kafka transactions. It does not cover external side effects like sending email.

Make consumers **idempotent**: give each event an id and record processed ids under a unique constraint, in the same transaction as the work.

```mermaid
flowchart TD
    M[Event arrives] --> C{Id already processed?}
    C -->|Yes| S[Skip and acknowledge]
    C -->|No| W[Do work and save id in one transaction]
    W --> A[Acknowledge]
```

## Spring Boot connection
Create a `processed_events` table with a unique `event_id`, and use `@Transactional`.

## Real-world example
A payment event delivered twice must credit a wallet once.

## Trade-offs
Deduplication adds a write per message and the id table needs clean-up.

## Confusion trap
Acknowledging before processing loses messages on a crash.

## Interview tip
Say "at-least-once delivery with idempotent consumers".

## Quick check
### Why can messages repeat?
The acknowledgement can be lost after the work is done.
### How do you handle repeats?
Record event ids and skip ones already processed.
