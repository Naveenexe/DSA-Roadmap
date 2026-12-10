## What and why
With several databases or servers, one auto-increment column no longer gives unique ids easily.

## How it works
- **UUID v4:** random, no coordination, poor index locality.
- **UUID v7:** begins with a timestamp, so values are roughly ordered.
- **Snowflake style:** a 64-bit number made of timestamp, machine id and sequence.
- **Range allocation:** each server takes a block of numbers from a central store.

```mermaid
flowchart LR
    T[Timestamp bits] --> ID[64-bit id]
    M[Machine id bits] --> ID
    S[Sequence bits] --> ID
```

## Spring Boot connection
JPA's `GenerationType.UUID` creates UUIDs. For Snowflake-style ids, use a library or a small generator with a unique machine id.

## Real-world example
Twitter introduced the Snowflake scheme to create roughly time-ordered ids across machines.

## Trade-offs
Short numeric ids index well but need machine ids and sensible clocks. UUIDs are easy but larger.

## Confusion trap
Time-ordered does not mean strictly ordered across machines, and a predictable id is not a security measure.

## Interview tip
Say whether ids must be sortable, short or unguessable.

## Quick check
### What is in a Snowflake id?
Timestamp, machine id and sequence number.
### Why can random ids hurt a database?
Inserts land all over the index.
