## What and why

In our previous case study (Notification Service), we delivered millions of **one-way** push alerts, SMS messages, and emails asynchronously. Now let's design **WhatsApp**: a real-time **two-way chat application** connecting tens of millions of mobile users in **1:1** and **group conversations**, complete with offline queuing, **`Sent` / `Delivered` / `Read` ticks**, media sharing, and **end-to-end encryption (E2EE)**.

Remember from Stage 2 (**WebSockets, SSE and Polling**) why normal REST polling fails for chat: users expect messages in `< 100 ms` when online, and when two friends connect to **two different chat servers**, messages must hop seamlessly between servers—or fall back to push notifications and offline storage if the recipient's phone is in airplane mode! All scale numbers below are **illustrative design assumptions**, not any company's internal figures.

## Functional and non-functional requirements

### Functional requirements
1. **1:1 real-time messaging:** Instant text delivery between two users while online.
2. **Group chats:** Support small-to-medium groups (e.g., up to `256` or `1,024` members).
3. **Offline delivery:** Store messages safely while a receiver has no signal, trigger a push wakeup, and deliver in exact order upon reconnect.
4. **Delivery & read receipts:** Support single check (`Sent` to server), double gray check (`Delivered` to receiver's phone), and double blue check (`Read`).
5. **Media & End-to-End Encryption:** Share photos/videos cleanly without clogging chat sockets, and ensure servers store only unreadable ciphertext.

### Non-functional requirements
- **Low latency:** `< 100 ms` online message delivery.
- **Zero message loss:** Once the sender sees the single `Sent` tick, the message must survive pod restarts.
- **Per-conversation ordering:** Messages inside one chat appear in consistent order (global ordering across the whole planet is unnecessary).
- **High availability (AP for chat UX with durable sync):** Users should always send messages smoothly even during partial network partitions.

## Estimation with arithmetic

Let's size our **assumed** chat platform:
- **Daily users & messages:** Assume **50 million daily active users (DAU)** averaging **40 messages/day** each.
  - Total daily messages = `50,000,000 × 40 =` **`2 billion messages/day`**.
  - Average throughput = `2,000,000,000 / 86,400 ≈` **`23,148 messages/sec`** (let's round to `~23,000/sec`, peaking at `3x` evening hours ≈ **`70,000 messages/sec`**!).
- **Open WebSocket connections:**
  - Assume `20M` users stay connected concurrently at peak. If one tuned Chat Gateway pod holds **`50,000` active sockets**, we need `20,000,000 / 50,000 =` **`400` Chat Gateway pods** globally!
- **Message storage:**
  - Assume average encrypted message row = **`200 bytes`**.
  - `2,000,000,000 × 200 B =` **`400 GB/day`** (if retained long-term, **`~146 TB/year`**—or vastly smaller if messages are deleted from central inbox servers right after receiver acknowledgment, as classic ephemeral chat delivery works!).

## API design

Chat traffic uses a persistent **WebSocket** (`wss://chat.example/ws`) carrying compact JSON/binary frames, paired with REST APIs for auth and media uploads:

1. **Client sends chat message (WebSocket frame):**

```json
{
  "type": "send",
  "clientMsgId": "uuid-88a1-4f9b",
  "conversationId": "conv_42_99",
  "ciphertext": "base64EncryptedPayload...",
  "timestamp": 1796921640000
}
```

2. **Server confirms persisted (`Sent` ✓ frame):** `{ "type": "ack", "clientMsgId": "uuid-88a1-4f9b", "serverMsgId": 9901827364 }`
3. **Receiver sends receipt (`Delivered` / `Read`):** `{ "type": "receipt", "serverMsgId": 9901827364, "status": "DELIVERED" }`
4. **Media pre-sign (REST):** `POST /api/v1/media/presign` -> returns S3 pre-signed URL for encrypted photo/video upload.

## Data model

Chat apps sustain massive write volume (`70,000 writes/sec`), fitting a **wide-column partitioned store (like Cassandra or ScyllaDB)** cleanly alongside Redis for live socket routing:

```sql
-- Wide-column Cassandra model: partitioned by conversation_id, sorted by Snowflake message_id!
CREATE TABLE messages (
    conversation_id TEXT,
    message_id BIGINT,           -- Time-ordered Snowflake ID -> fast chronological range reads!
    sender_id BIGINT,
    ciphertext BLOB,             -- E2EE unreadable server-side
    created_at TIMESTAMP,
    PRIMARY KEY ((conversation_id), message_id)
) WITH CLUSTERING ORDER BY (message_id ASC);
```

- **Redis Connection Registry:** `ws:user:{userId}` -> `{ "gatewayId": "chat-pod-14", "lastHeartbeat": ... }` (`TTL = 90s`, refreshed by WebSocket ping!).
- **Groups & Profiles (Sharded MySQL/Postgres):** `groups(group_id PK)`, `group_members(group_id, user_id)` (indexed by `group_id` so fan-out workers fetch the 256 members fast!).

## Simple design

On Day 1, one Spring Boot WebSocket server keeps connected users in a local `Map` and saves messages to one database:

```mermaid
flowchart TD
    A["Alice"] <-->|"WebSocket"| S1["Single Chat Server"]
    S1 --> DB[("Single DB")]
    S1 <-->|"WebSocket"| B["Bob"]
```

## What breaks as traffic grows

At `23,000–70,000 msgs/sec` and `20M` open WebSockets, five things fail inside the simple design:

1. **Multi-server routing:** Alice lands on `Chat Pod 1`, Bob lands on `Chat Pod 14`. Pod 1 does not hold Bob's socket!
2. **Duplicate retries:** Alice's subway signal drops right after Pod 1 saved her message, before she saw the `Sent` ✓ ack—her phone resends `"Hey!"` and Bob gets two `"Hey!"` bubbles!
3. **Offline loss:** If Bob's phone is off and Pod 1 forgets to store before pushing, `"Hey!"` disappears!
4. **Group blocking:** Looping synchronously over `256` members inside Alice's WebSocket thread freezes Alice's socket!
5. **Media choking sockets:** Sending a `15 MB` video frame down a WebSocket blocks tiny `200-byte` text messages behind it!

## Final architecture

Combine stateless-routing **Chat WebSocket Gateways**, a **Redis Connection Registry**, **Kafka / Per-Node Routing**, **Cassandra Message Store**, **Notification Service** for offline wakeups, and **S3 + CDN** for encrypted media:

```mermaid
flowchart TD
    A["Sender (Alice)"] <-->|"wss://"| G1["Chat Gateway Pod 1"]
    G1 -->|"1. Persist first!"| DB[("Cassandra (by conversation_id)")]
    G1 -->|"2. Lookup Bob's Pod"| Reg[("Redis Socket Registry")]
    G1 -->|"3. Forward via Bus / RPC"| Bus[("Kafka / Pod Queue")]
    Bus --> G2["Chat Gateway Pod 14"]
    G2 <-->|"Online: push frame"| B["Receiver (Bob)"]
    G2 -.->|"Offline: wake phone"| Push["Notification Service (APNs/FCM)"]
```

## Deep dive 1: Tracing online, offline, and Sent/Delivered/Read receipts

Walk step by step through one message from Alice (`Pod 1`) to Bob (`Pod 14` or offline):

```mermaid
sequenceDiagram
    participant A as Alice Phone
    participant G1 as Chat Pod 1
    participant DB as Cassandra Store
    participant G2 as Chat Pod 14 (or Push)
    participant B as Bob Phone
    A->>G1: send(clientMsgId, ciphertext)
    G1->>DB: Persist message (dedup by clientMsgId)
    DB-->>G1: Committed!
    G1-->>A: ack -> Alice shows 1 gray tick (Sent)
    alt Bob is Online on Pod 14
        G1->>G2: Forward message via Kafka/RPC
        G2->>B: Push message frame
        B-->>G2: delivered_ack
        G2->>G1: Relay receipt -> Alice shows 2 gray ticks!
    else Bob is Offline
        G1->>G2: Trigger APNs/FCM silent/alert Push
        Note over B: When Bob reconnects, syncs missed IDs from DB!
    end
```

Notice the strict ordering: **ALWAYS persist to Cassandra (Step 2) BEFORE sending `Sent` ✓ to Alice!** If Alice sees one gray tick, her message is safely on disk even if Bob stays offline for 3 days or Pod 1 crashes 1 ms later!

What about **duplication**? Notice Alice's app generates a UUID **`clientMsgId`** *once* when she taps Send. If Wi-Fi drops before `ack` returns, Alice's phone retries with the **exact same `clientMsgId`**—the server checks a short-TTL dedup set or `(conversation_id, client_msg_id)` so Bob never receives duplicate messages!

## Deep dive 2: Per-conversation ordering, group chat fan-out, and E2EE

1. **Ordering without global clocks:** Two people in Mumbai and New York cannot rely on phone wall clocks (`clock skew`!). Instead, assign a **Snowflake `message_id`** at the server side (or per-conversation sequence counter) partitioned by **`conversation_id`**. All readers display messages sorted cleanly by `message_id` inside that single conversation!
2. **Group chat fan-out (max ~256–1,024 members):** When Alice posts to Group `#99` (`200` members), `Chat Pod 1` saves ONE copy of the message under `conversation_id = group_99` (or per-inbox queues for pure delete-after-delivery), then drops ONE event onto a **Kafka `group-fanout` topic**! Group workers fetch the 200 member IDs, check `Redis Registry` in one pipeline (`MGET`), push live frames to online members' gateways, and trigger Push wakeups for offline members! Notice why WhatsApp caps group sizes around hundreds/low-thousands instead of 50 million followers (unlike Instagram!): group chat fan-out stays completely manageable!
3. **End-to-End Encryption (E2EE) + Media:** Alice's phone encrypts `"Meet at 6?"` locally using Bob's public Signal session key—the Spring Boot server **never** sees plaintext, only storing and forwarding ciphertext! For a `10 MB` video, Alice's phone generates a random symmetric AES key locally, encrypts the video, uploads the encrypted blob straight to **S3 via a Pre-signed URL**, and sends the small `S3 URL + AES key` inside her tiny E2EE chat message!

```mermaid
flowchart TD
    Alice["Alice App"] -->|"1. Encrypt video locally + PUT via Pre-signed URL"| S3[("S3 + CDN (Encrypted Media)")]
    Alice -->|"2. Send S3 URL + AES Key inside E2EE text"| Chat["Chat Gateways + Cassandra"]
    Chat --> Bob["Bob App"] -->|"3. Fetch & decrypt media locally"| S3
```

## Failure handling

```mermaid
flowchart TD
    Fail["Gateway Pod 14 Crashes (50,000 open sockets)"] --> Jitter["Clients back off with random jitter (1-15s)"]
    Jitter --> Reconnect["Reconnect to healthy Chat Pods & update Redis Registry"]
    Reconnect --> Sync["Send lastReceivedMsgId -> Pull missed messages from Cassandra"]
```

1. **Pod crash reconnect storm:** Remember from **WebSockets**—dropping `50,000` connections at once causes a thundering herd unless mobile clients reconnect with **exponential backoff + random jitter** (`1s–15s`).
2. **Reconnect catch-up sync:** Every reconnect frame carries `lastAckedServerMsgId` per conversation (or global cursor); the gateway queries Cassandra (`WHERE message_id > lastAcked`) and catches up any messages sent during the 10-second disconnect!
3. **Presence (`Online` / `Last Seen`) storms:** Broadcasting *"Alice is online"* to 500 contacts every time Alice opens the app for 5 seconds wastes massive traffic! Keep `lastSeen` timestamp in Redis, update passively via 30s heartbeats, and fetch/subscribe **only** for the 1 chat screen Bob currently has open!

## How to present it in a 45-minute interview

- **0–5 min:** Scope 1:1 chat, group size (~250), offline support, `Sent/Delivered/Read`, media, E2EE, and `< 100 ms` delivery.
- **5–10 min:** Quick math (`50M DAU × 40 = 2B msgs/day ≈ 23k/sec` avg, `70k/sec` peak, `400` WebSocket pods at `50k` sockets each).
- **10–25 min:** Draw Gateway WebSocket Pods <-> Redis Socket Registry <-> Kafka/Pod Bus <-> Cassandra (`conversation_id, message_id`) + Notification Push + S3/CDN media.
- **25–38 min:** Trace **online + offline 1:1 flow** (`persist BEFORE Sent ack`, `clientMsgId` idempotency, receipts) and **Group async fan-out + E2EE S3 media**.
- **38–45 min:** Discuss reconnect jitter, missed-message sync on reconnect, presence optimization, and wide-column partitioning hot-spot risks.

## Spring Boot connection

In Spring Boot, WebSocket gateways pair `TextWebSocketHandler` with Redis `StringRedisTemplate` (tracking user -> pod mapping) and `KafkaTemplate` routing messages across pods:

```java
@Component
public class ChatWebSocketHandler extends TextWebSocketHandler {

    private final Map<Long, WebSocketSession> localSessions = new ConcurrentHashMap<>();
    private final StringRedisTemplate redis;
    private final MessageStoreService messageStore;
    private final KafkaTemplate<String, ChatRelayEvent> kafka;
    private final String podId = System.getenv().getOrDefault("HOSTNAME", "chat-pod-1");

    public ChatWebSocketHandler(
            StringRedisTemplate redis,
            MessageStoreService messageStore,
            KafkaTemplate<String, ChatRelayEvent> kafka) {
        this.redis = redis;
        this.messageStore = messageStore;
        this.kafka = kafka;
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage raw) throws Exception {
        SendFrame frame = JsonCodec.decode(raw.getPayload());
        // 1. Persist safely to Cassandra FIRST (idempotent by clientMsgId) BEFORE acknowledging!
        long serverMsgId = messageStore.saveOnce(frame.conversationId(), frame.clientMsgId(), frame.ciphertext());
        session.sendMessage(new TextMessage("{\"type\":\"ack\",\"serverMsgId\":" + serverMsgId + "}"));

        // 2. Lookup receiver's live gateway pod in Redis (or trigger Push if absent).
        String targetPod = redis.opsForValue().get("ws:user:" + frame.recipientId());
        if (targetPod != null) {
            kafka.send("chat-pod-" + targetPod, frame.conversationId(), new ChatRelayEvent(frame, serverMsgId));
        } else {
            kafka.send("notif-push-high", String.valueOf(frame.recipientId()), toPushEvent(frame));
        }
    }
}
```

Line by line:
- `messageStore.saveOnce(...)` saves the ciphertext (deduplicated by `clientMsgId`) **before** sending the single-tick `ack` back to the sender's phone.
- `redis.opsForValue().get("ws:user:" + recipientId)` finds which pod holds Bob's open WebSocket (`chat-pod-14`), publishing directly to that pod's Kafka relay topic (or direct gRPC stream)—and if Bob is absent (`null`), triggers an urgent offline Push notification via Stage 5's Notification Service!

## Real-world example

**WhatsApp** publicly documents using **End-to-End Encryption** (the Signal protocol) so servers route ciphertext without reading messages, and queuing undelivered messages briefly until recipients reconnect. The gateway + Redis registry + Cassandra/wide-column + S3 media design above is an **illustrative design** built from standard real-time distributed primitives rather than claiming exact proprietary server code.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Message database | **Cassandra / ScyllaDB (by `conversation_id`)** | Sharded MySQL | Wide-column scales `70k+ writes/sec` and range scans effortlessly; limits ad-hoc cross-chat joins |
| Pod-to-pod relay | **Per-pod Kafka / gRPC stream via Redis Registry** | Global Redis Pub/Sub broadcast | Targeting only the recipient's gateway pod avoids spamming all `400` pods with every message |
| Media transport | **Client encrypts -> S3 Pre-signed URL -> send key in chat** | Base64 inside WebSocket frames | Keeps WebSocket text pipes fast and small; adds an extra S3 upload step before sending media |

## Confusion trap

### Mistake 1: Trying to sort ALL messages globally across all users
**Wrong idea:** "Assign one global atomic counter across all 50 million users so every message in the database is globally ordered."
**Correct idea:** Users only care about message order **within each single conversation**! Ordering by `(conversation_id, server_message_id)` scales cleanly across shards without any single global bottleneck.

### Mistake 2: Sending `Sent ✓` back before saving the message to disk
**Wrong idea:** "Forward Alice's frame to Kafka first and immediately reply `Sent ✓` for low latency."
**Correct idea:** If the pod crashes 1 ms before persistence while Bob is offline, Alice thinks her message was sent (`✓`), yet it vanished forever! Always **persist first, ack second**.

### Mistake 3: Broadcasting every chat message across all 400 WebSocket pods via Redis Pub/Sub
**Wrong idea:** "Every chat gateway subscribes to one shared Redis Pub/Sub bus."
**Correct idea:** At `70,000 msgs/sec` across `400` pods, naive broadcast wastes CPU on 399 irrelevant pods (`28 million deliveries/sec`)! Look up the recipient's exact `gatewayId` in Redis and deliver **only** to that target pod (plus Push if offline).

## Interview tip

Trace **one message end-to-end**, explicitly highlighting persistence before ack, `clientMsgId` idempotency, and the offline branch:
> Alice sends a frame carrying a client-generated `clientMsgId` over `wss://` to Chat Gateway Pod 1. Pod 1 first **persists the encrypted message to Cassandra** partitioned by `conversation_id` (deduplicating retries by `clientMsgId`) **before** replying `Sent ✓`. Next, Pod 1 checks the **Redis Socket Registry** for Bob: if Bob is online on Pod 14, Pod 1 relays directly to Pod 14 to push `Delivered ✓✓`; if Bob is offline, Pod 1 triggers a silent **Push Notification** and Bob fetches missed messages since `lastAckedId` on reconnect. Large media uploads go straight to **S3 via pre-signed URLs**, keeping chat sockets light.

Follow-up question to expect:
- *"What happens to presence (`Online`) indicators when someone has 500 contacts?"* Explain lazy/on-demand subscription only for the active open chat window rather than broadcasting online flips to 500 users constantly!

## Key takeaways

1. Real-time chat holds millions of persistent **WebSocket (`wss://`)** sockets across hundreds of gateway pods mapped in a **Redis Connection Registry**.
2. **Persist to durable storage BEFORE sending `Sent ✓`** so acknowledged messages survive pod crashes and offline periods.
3. Require a client-generated **`clientMsgId`** so network retries on shaky mobile links never create duplicate message bubbles.
4. Order messages **per conversation** (`PRIMARY KEY ((conversation_id), message_id)` in a write-optimized store like Cassandra), never with one global cross-chat lock.
5. When offline, queue durably in the store, wake the device via **Push Notification**, and sync missed messages on reconnect.
6. Keep WebSockets lightweight: upload encrypted media directly to **Object Storage (S3)** via pre-signed URLs and send only the small link + encryption key in chat frames.
7. With **End-to-End Encryption (E2EE)**, clients encrypt/decrypt locally while servers route only opaque ciphertext.

## Quick check

### What happens if the receiver is offline when a message is sent?
The sender's Chat Gateway persists the message in the conversation store first, confirms `Sent ✓`, sees no active pod in the Redis Socket Registry, and triggers a Push Notification; when the receiver reconnects, it syncs all missed messages cleanly.

### What do clients send on every message to prevent duplicate chat bubbles on retry?
A client-generated unique **`clientMsgId`** (UUID), allowing the server to deduplicate repeated sends when acknowledgments drop over flaky mobile networks.

### Why order messages per conversation instead of globally across the entire app?
Users only read one conversation at a time; partitioning and ordering by `conversation_id` eliminates global coordination locks and lets writes scale horizontally to tens of thousands of messages per second.

### Why should the server persist the message BEFORE returning the single `Sent` checkmark?
If the server acknowledges `Sent` first and crashes before writing to disk while the receiver is offline, the sender believes the message succeeded while the data is permanently lost.

### How does media sharing avoid clogging real-time WebSocket frames?
Clients upload encrypted images/videos straight to Object Storage (S3) via short-lived Pre-signed URLs and transmit only the tiny S3 reference + key over the WebSocket.

### With End-to-End Encryption enabled, what does the backend database store?
Only encrypted **ciphertext blobs** and minimal routing metadata (`conversation_id`, `message_id`, `sender_id`)—never plaintext message text or private decryption keys.

## Next

Next: **Instagram Feed** — in WhatsApp, group fan-out hits at most ~256 members; what happens in a social feed when one celebrity with **50 million followers** posts **one** photo and every follower expects a sub-200 ms home timeline?
