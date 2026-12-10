## What and why

In our previous lesson on Object Storage, we wrapped up Stage 2 storage and messaging patterns—from message queues and CAP theorem to unique IDs and S3 buckets. Look at every client-to-server call we built so far: **the client always speaks first**. The browser sends `GET /orders/42`, Spring Boot replies with JSON, and the interaction finishes.

Now imagine building a **live chat room**, a **stock price ticker**, or a **food-delivery map** tracking a scooter moving every 2 seconds. The user opens the screen and waits—they should not click **Refresh** ten times a minute just to see if a friend replied!

What breaks if we only use normal request-response HTTP? Either the user sees frozen, stale data, or the client hammers your API continuously asking *"Anything new yet? Anything new yet?"* At `100,000` online users polling every `2 seconds`, your servers field **50,000 requests/sec** where 98% return empty `[]` responses—burning CPU, battery, and database connections for zero reason.

Four techniques solve real-time updates: **Short Polling**, **Long Polling**, **Server-Sent Events (SSE)**, and **WebSockets**. What new problem do persistent connections create? Holding tens of thousands of open sockets consumes RAM, complicates deployments and load balancers, and breaks when two connected users land on two different backend servers.

## The four real-time approaches step by step

Think of waiting for a parcel delivery at home:
- **Short Polling:** You walk to the front door every 5 minutes to check the porch. Easy to build, tiring and wasteful.
- **Long Polling:** You call the courier and stay silently on the phone until they arrive at the gate, then hang up and call right back for the next parcel.
- **Server-Sent Events (SSE):** You open a one-way intercom speaker where the courier announces every update as it happens (`Order packed`, `Out for delivery`).
- **WebSockets:** You open a full two-way phone call where both sides speak simultaneously anytime.

```mermaid
flowchart TD
    Need["Need live updates from server"] --> Dir{"Need client-to-server fast chat/gaming?"}
    Dir -->|"Yes (two-way)"| WS["WebSockets (full-duplex TCP)"]
    Dir -->|"No (server pushes only)"| Freq{"Updates frequent (< 30s)?"}
    Freq -->|"Yes"| SSE["Server-Sent Events (one-way HTTP stream)"]
    Freq -->|"No / legacy proxy"| Poll["Short or Long Polling"]
```

Walk through each mechanism step by step:

1. **Short Polling:** The frontend runs `setInterval(() => fetch('/messages'), 3000)`. Every 3 seconds, every open tab hits Spring Boot, queries DB/cache, and usually gets `200 OK []`. Easy to scale horizontally (pure stateless HTTP), yet terrible for bandwidth, battery, and `<= 1s` latency.
2. **Long Polling:** The client calls `GET /messages/wait`. Spring Boot holds the HTTP request open (up to `30 seconds`) without replying until either a new message arrives *or* the timeout hits (`204 No Content`). The client immediately sends a new `GET /messages/wait`. Less wasted empty traffic than short polling, still adds HTTP header overhead and connection re-establishment after every single message.
3. **Server-Sent Events (SSE):** Client opens **one long-lived HTTP response** with header `Accept: text/event-stream`. Whenever an event fires, Spring Boot writes a small line (`data: {"status":"DELIVERED"}\n\n`) down that same stream without closing the response! Browsers include `EventSource` out of the box—automatically reconnecting after drops and sending `Last-Event-ID` so missed events replay cleanly. Catch: strictly **one-way** (server to client).
4. **WebSockets:** The browser starts with a normal HTTP request carrying `Upgrade: websocket`. The server replies **`101 Switching Protocols`**, turning that TCP socket into a **persistent, full-duplex binary/text pipe** (`ws://` or encrypted `wss://`). Both browser and server can push tiny frames (`2 bytes` overhead) at any millisecond without HTTP headers. Catch: browsers do not auto-reconnect raw WebSockets with event IDs; your client code must manage heartbeats (`PING`/`PONG`) and exponential-backoff reconnects.

```mermaid
sequenceDiagram
    participant C as Browser Client
    participant S as Spring Boot Server
    C->>S: GET /ws (Upgrade: websocket)
    S-->>C: HTTP 101 Switching Protocols
    Note over C,S: Persistent two-way TCP pipe open
    C->>S: Frame: {"chat":"Hi Bob"}
    S-->>C: Frame: {"from":"Bob","chat":"Hey!"}
    C->>S: Heartbeat PING
    S-->>C: Heartbeat PONG
```

## Scaling persistent connections across multiple servers

Holding `10,000` idle WebSocket connections on one server consumes roughly `50–150 MB` of socket/buffer RAM (an assumption depending on framework buffers and payload sizes). Eventually, one server hits file-descriptor or CPU ceilings and you add **Socket Server 2** behind your Load Balancer.

Now watch what breaks! **Alice** connects to `Socket Server 1` over WebSocket. **Bob** connects to `Socket Server 2`. Alice types `"Hey Bob!"`. Her message arrives at `Socket Server 1`, which checks its in-memory `Map<UserId, WebSocketSession>`—and **Bob is NOT there!** Bob's socket lives inside `Socket Server 2`'s RAM!

```mermaid
flowchart TD
    A["Alice Browser"] <-->|"Open WebSocket"| S1["Socket Server 1"]
    S1 -->|"1. Persist message"| DB[("MySQL Message History")]
    S1 -->|"2. PUBLISH chat:room-9"| Bus[("Redis Pub/Sub")]
    Bus -->|"3. Deliver to subscribers"| S2["Socket Server 2"]
    S2 <-->|"4. Push down Bob's socket"| B["Bob Browser"]
```

Trace the fix step by step:

1. Alice sends `"Hey Bob!"` over her open WebSocket to `Socket Server 1`.
2. `Socket Server 1` saves the message to MySQL/Cassandra first (critical—remember Bob might be offline right now!).
3. `Socket Server 1` publishes the event to a shared message bus such as **Redis Pub/Sub** (or Kafka/NATS) on channel `chat:user-bob` or `chat:room-9`.
4. `Socket Server 2` subscribes to `Redis Pub/Sub`, receives the broadcast in `< 1 ms`, finds Bob's active `WebSocketSession` in local RAM, and pushes `"Hey Bob!"` down Bob's open socket.

Also watch two operational realities at scale:
- **Sticky sessions during handshake:** When using libraries with HTTP fallback transports (like SockJS), enable sticky sessions on the load balancer, though raw `wss://` WebSocket connections automatically stay pinned on one TCP socket once upgraded.
- **Graceful deploys:** Restarting a server with `30,000` live WebSockets disconnects `30,000` clients at once! If all `30,000` immediately reconnect in millisecond `0`, that **thundering herd** can crash your auth service. Add jitter (`random 1–10s`) to client reconnect logic and drain pods gradually.

## Spring Boot connection

Spring Boot gives first-class support for both **SSE** (built right into `spring-boot-starter-web`) and **WebSockets** (`spring-boot-starter-websocket`).

First, **Server-Sent Events (`SseEmitter`)**—ideal for live order updates, dashboards, or streaming AI tokens with zero extra dependency:

```java
@RestController
@RequestMapping("/orders")
public class OrderStreamController {

    private final Map<Long, SseEmitter> emitters = new ConcurrentHashMap<>();

    @GetMapping(value = "/{orderId}/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter streamOrder(@PathVariable long orderId) {
        // Keep connection open up to 5 minutes; clean up map when done or timed out.
        SseEmitter emitter = new SseEmitter(300_000L);
        emitters.put(orderId, emitter);
        emitter.onCompletion(() -> emitters.remove(orderId));
        emitter.onTimeout(() -> emitters.remove(orderId));
        return emitter;
    }

    public void pushStatusUpdate(long orderId, String status) throws IOException {
        SseEmitter emitter = emitters.get(orderId);
        if (emitter != null) {
            emitter.send(SseEmitter.event().id(UUID.randomUUID().toString()).data(status));
        }
    }
}
```

Line by line:
- `produces = MediaType.TEXT_EVENT_STREAM_VALUE` sets `Content-Type: text/event-stream` so browsers treat it as a live SSE stream.
- `SseEmitter(300_000L)` keeps the response open for 5 minutes and registers cleanup callbacks (`onCompletion`, `onTimeout`) so disconnected clients never leak memory inside `emitters`.

Second, **WebSockets** (`spring-boot-starter-websocket`):

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-websocket</artifactId>
</dependency>
```

```java
@Configuration
@EnableWebSocket
public class WebSocketConfig implements WebSocketConfigurer {

    private final ChatSocketHandler chatHandler;

    public WebSocketConfig(ChatSocketHandler chatHandler) {
        this.chatHandler = chatHandler;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        // Exposes ws://host/ws/chat and ties into Redis Pub/Sub in ChatSocketHandler.
        registry.addHandler(chatHandler, "/ws/chat").setAllowedOrigins("https://myapp.com");
    }
}
```

Line by line:
- `@EnableWebSocket` activates Spring's raw `WebSocketHandler` routing (or `@EnableWebSocketMessageBroker` if you also want STOMP topic subscriptions).
- `.setAllowedOrigins("https://myapp.com")` restricts browser Cross-Site WebSocket Hijacking rather than leaving `"*"` open in production.
- Inside `ChatSocketHandler`, store connected sessions in a thread-safe map, send incoming frames to DB + `StringRedisTemplate.convertAndSend(...)`, and forward incoming Redis Pub/Sub events back to matching local `WebSocketSession`s.

## Real-world example

- **AI chatbots and live order tracking (SSE):** Publicly documented streaming chat interfaces (including major LLM APIs) stream token-by-token answers over **SSE** because data flows strictly from server to browser, works effortlessly over standard HTTP/2 proxies and corporate firewalls, and reconnects automatically via `EventSource`. Likewise, tracking an e-commerce delivery status (`Confirmed -> Packed -> Out for delivery`) fits SSE cleanly.
- **Slack / WhatsApp Web / Multiplayer games (WebSockets):** When both sides emit rapid, small payloads—chat messages, live typing indicators (`"Alice is typing..."`), read receipts, or live cursor positions—full-duplex **WebSockets** backed by a shared Pub/Sub layer (an illustrative design using Redis Pub/Sub or partitioned chat gateways) minimize frame overhead and round-trip latency.

## Trade-offs

| Approach | Latency | Direction | Server State | When to choose |
| :--- | :--- | :--- | :--- | :--- |
| **Short Polling** | Slow (interval lag) | Client -> Server | Stateless | Infrequent updates (every 30–60s), legacy simplicity |
| **Long Polling** | Low | Server -> Client (per req) | Held HTTP request | Rarely needed new today; fallback for locked-down proxies |
| **SSE** | Very low (`< 50 ms`) | One-way (Server -> Client) | Open HTTP stream | Dashboards, notifications, live feeds, AI text streaming |
| **WebSockets** | Ultra-low (`< 10 ms`) | Two-way (Full-duplex) | Stateful TCP session | Chat, multiplayer gaming, live collaborative editing |

## Confusion trap

### Mistake 1: Using Redis Pub/Sub alone as message storage for chat
**Wrong idea:** "When Alice chats Bob, sending through Redis Pub/Sub means Bob will receive it whenever he opens the app tomorrow."
**Correct idea:** Redis Pub/Sub is **fire-and-forget in memory**—it keeps zero history! If Bob's phone is offline when Redis broadcasts, that event vanishes forever. Always persist chat messages in a durable database (or Kafka/Redis Streams) so offline users fetch missed history on reconnect.

### Mistake 2: Picking WebSockets automatically for every live UI feature
**Wrong idea:** "Live sports scores or order status bars need WebSockets."
**Correct idea:** If the browser only *listens* while updates come from the server, **SSE** uses plain HTTP, traverses corporate proxies reliably, requires zero custom frame parsing, and handles browser reconnects via `Last-Event-ID` automatically.

### Mistake 3: Forgetting connection limits and reconnect jitter
**Wrong idea:** "Moving from polling to WebSockets reduces load, so deploy restarts need zero care."
**Correct idea:** Restarting a WebSocket node drops thousands of clients simultaneously; without **randomized backoff reconnect jitter** and graceful connection draining, the reconnect storm can overload login/auth databases immediately.

## Interview tip

If asked: **"How would you push live order updates—or build real-time chat—for 50,000 concurrent users?"**

Pick the right tool for the direction first!
> First match the protocol to communication direction: for one-way live updates (order status, notifications, AI token streaming), **SSE** is lighter and stays over standard HTTP. For bidirectional low-latency chat or collaboration, use **WebSockets** (`HTTP 101` upgrade). Because multiple backend instances hold different users' open sockets in RAM, bridge servers with **Redis Pub/Sub** (after writing messages to durable DB storage for offline delivery), authenticate connections on handshake, and add reconnect jitter during deploys.

Follow-up question to expect:
- *"What happens to unread messages if a user loses subway signal for 5 minutes?"* They miss the live Pub/Sub broadcast, so on WebSocket reconnect (or SSE `Last-Event-ID`), the client runs a catch-up sync query against the message database!

## Key takeaways

1. **Short Polling** wastes bandwidth and DB load checking empty updates repeatedly; **Long Polling** cuts empty polls by holding requests until events fire or time out.
2. **Server-Sent Events (SSE)** stream one-way updates over a single long-lived HTTP `text/event-stream` response with automatic reconnect and `Last-Event-ID`.
3. **WebSockets** upgrade HTTP (`101 Switching Protocols`) to a persistent, two-way TCP tunnel ideal for chat, gaming, and collaborative apps.
4. Both SSE and WebSockets hold stateful connections in server memory, consuming RAM/file descriptors and requiring careful graceful shutdown and reconnect jitter.
5. With multiple servers behind a load balancer, route messages between socket servers through **Redis Pub/Sub** (or Kafka).
6. Redis Pub/Sub does **not** persist messages—always store events in a durable DB before publishing so offline clients recover missed state.
7. Spring Boot provides `SseEmitter` built into Spring Web and `spring-boot-starter-websocket` for WebSocket endpoints.
8. Always choose the lightest protocol that meets your direction and latency requirements—prefer SSE when client-to-server push is unnecessary.

## Quick check

### When is Server-Sent Events (SSE) enough instead of WebSockets?
When updates only flow **one way** from the server to the browser (such as live order tracking, stock tickers, notification streams, or streaming LLM text), because SSE uses standard HTTP with automatic reconnects.

### How do two WebSocket servers exchange messages when User A and User B connect to different pods?
Server 1 saves the message durably and publishes it to a shared broker such as **Redis Pub/Sub**, which broadcasts to Server 2 so Server 2 can push it down User B's open socket.

### Why is Redis Pub/Sub alone unsafe for chat delivery?
Redis Pub/Sub does not store messages on disk or replay missed events; if User B is offline for 10 seconds, the Pub/Sub message is gone forever unless persisted in a database.

### What HTTP status code upgrades a connection to a WebSocket?
`101 Switching Protocols`, returned in response to the client's `Upgrade: websocket` HTTP handshake request.

### Why is short polling problematic at high scale?
With `100,000` connected tabs polling every `2 seconds`, the server answers `50,000 req/sec` continuously even when zero new data exists, wasting CPU, network, and DB connections.

### What happens if 30,000 WebSocket clients reconnect at the exact same millisecond after a deploy?
They trigger a thundering-herd reconnect storm against your auth and socket servers; mitigate it with gradual pod draining and randomized client exponential-backoff jitter.

## Next

Next: **Monolith vs Microservices** — we have completed Stage 2 Distributed Systems! Now step back and ask an architectural question as we enter **Stage 3 (Microservices)**: should all these features run inside **one deployable Spring Boot application**, or split across independent services with separate databases?
