## What and why
Chat and live tracking need the server to send updates without waiting to be asked.

## How it works
- **Polling:** the client asks every few seconds. Simple and wasteful.
- **Long polling:** the server holds the request until there is news.
- **Server-Sent Events:** one-way stream from server to client over HTTP.
- **WebSocket:** a persistent two-way connection.

With many servers, a shared channel such as Redis Pub/Sub or Kafka carries a message to the server holding the recipient's connection.

```mermaid
flowchart LR
    A[User A] <--> S1[Socket server 1]
    S1 --> Bus[(Pub/Sub)]
    Bus --> S2[Socket server 2]
    S2 <--> B[User B]
```

## Spring Boot connection
Spring offers `spring-boot-starter-websocket` and `SseEmitter`.

## Real-world example
A live order tracker can use SSE, while chat typically uses WebSockets.

## Trade-offs
Lower delay, but open connections consume memory and complicate load balancing and deployment.

## Confusion trap
Redis Pub/Sub does not store messages. Offline users need them saved separately.

## Interview tip
Pick the simplest option that meets the delay requirement.

## Quick check
### When is SSE enough?
When only the server needs to push.
### How do two socket servers exchange messages?
Through a shared channel such as Pub/Sub.
