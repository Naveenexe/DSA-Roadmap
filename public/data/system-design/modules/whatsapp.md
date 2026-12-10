## What and why
A chat app delivering messages between users in near real time.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** one-to-one and group chat, offline delivery, sent and delivered status.

**Estimates (assumed):** 50 million daily users x 40 messages = 2 billion a day, about 23,000 a second.

**API:** WebSocket events `send`, `ack`, `read`.

**Data model:** `messages(conversation_id, message_id, sender, body, time)` partitioned by conversation; connection registry in Redis.

**Deep dive:** Persist before acknowledging. Order messages per conversation. The client sends its own message id so retries do not duplicate. Large groups need fan-out through queues. With end-to-end encryption the server stores ciphertext.

```mermaid
flowchart LR
    A[Sender] <--> S1[Chat server]
    S1 --> DB[(Message store)]
    S1 --> Bus[(Message bus)]
    Bus --> S2[Chat server]
    S2 <--> B[Receiver]
    S2 -.offline.-> P[Push service]
```

## Spring Boot connection
Spring WebSocket with Kafka between instances.

## Real-world example
WhatsApp offers end-to-end encryption.

## Trade-offs
Wide-column stores handle heavy writes but limit query flexibility.

## Confusion trap
A global message order is unnecessary; order per conversation.

## Interview tip
Trace one message including the offline case.

## Quick check
### What happens if the receiver is offline?
Store it and send a push; deliver on reconnect.
### What do clients send to avoid duplicates?
A message id.
