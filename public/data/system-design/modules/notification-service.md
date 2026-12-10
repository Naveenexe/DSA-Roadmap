## What and why
Send email, SMS and push messages for other services.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** several channels, preferences, retries, no duplicates.

**Estimates (assumed):** 10 million a day is about 115 a second; assume peaks of 10 times.

**API:** `POST /notifications` with user, template and event id.

**Data model:** `notifications(id, event_id unique, user_id, channel, status)`, `preferences`.

**Deep dive:** Separate queues stop a slow provider blocking other channels. Retry with backoff, then dead-letter. Deduplicate by event id. Respect preferences and provider limits; give urgent codes priority.

```mermaid
flowchart LR
    S[Services] --> A[Notification API] --> Q[(Queues per channel)]
    Q --> E[Email worker]
    Q --> M[SMS worker]
    Q --> P[Push worker]
    E & M & P --> V[Providers]
```

## Spring Boot connection
Kafka listeners with a unique constraint on `event_id`.

## Real-world example
An order confirmation is a typical use.

## Trade-offs
Asynchronous delivery is resilient but not instant.

## Confusion trap
A provider accepting a message does not mean it reached the user.

## Interview tip
Mention preferences and duplicates.

## Quick check
### Why one queue per channel?
To isolate failures.
### How are duplicates stopped?
By unique event ids.
