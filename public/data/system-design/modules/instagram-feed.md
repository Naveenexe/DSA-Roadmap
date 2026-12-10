## What and why
Show each user recent posts from accounts they follow.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** post, follow, read feed quickly; slight staleness allowed.

**Estimates (assumed):** 100 million feed reads a day is about 1,200 a second.

**API:** `POST /posts`, `GET /feed?cursor=`.

**Data model:** `posts`, `follows`, cached `feed:{userId}` list of post ids.

**Deep dive:** **Fan-out on write** pushes a post to followers' feeds: fast reads, costly for celebrities. **Fan-out on read** gathers at request time. A hybrid pushes normal accounts and pulls very large ones. Media goes to object storage and a CDN.

```mermaid
flowchart LR
    P[New post] --> K[(Queue)] --> F[Fan-out workers] --> C[(Feed cache)]
    R[Reader] --> A[Feed service] --> C
    A --> D[(Posts)]
```

## Spring Boot connection
Kafka consumers writing Redis lists or sorted sets.

## Real-world example
Social feeds often mix precomputed and on-demand results.

## Trade-offs
Precomputing trades storage and write work for fast reads.

## Confusion trap
Storing full posts in every feed wastes space; store ids.

## Interview tip
Raise the celebrity problem yourself.

## Quick check
### What is the weakness of fan-out on write?
Huge follower counts.
### What is kept in the feed cache?
Post ids.
