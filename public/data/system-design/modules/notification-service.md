## What and why

In our previous case study (Pastebin), we designed a high-volume text sharing service combining metadata databases with Object Storage. Now imagine every service across our entire company—`Order Service`, `Auth Service`, `Shipping Service`, and `Marketing`—needs to send **Push Notifications (iOS/Android)**, **SMS messages**, and **Emails** to users.

If `Order Service` calls SMTP directly inside checkout, slow email servers stall order placement. If `Marketing` sends 2 million Black Friday newsletters down the exact same single queue as `Auth Service`'s login OTPs, customers wait 25 minutes for a 2-minute login code! And if a worker crashes right after calling Twilio SMS, retries charge you twice and annoy users with duplicate texts.

A dedicated **Notification Service** solves this by centralizing templates, user preferences, priority queues, provider isolation, rate limits, and idempotent deduplication. All traffic and size numbers below are **illustrative design assumptions**, not any specific company's internal specs.

## Functional and non-functional requirements

### Functional requirements
1. **Multi-channel delivery:** Send **Email**, **SMS**, and **Mobile Push** (APNs for iOS, FCM for Android).
2. **Event-driven & API triggers:** Accept calls from internal microservices via Kafka events or `POST /api/v1/notifications`.
3. **User preferences & quiet hours:** Respect opt-outs (users muting promotional emails while still receiving security OTPs and order receipts).
4. **Templates & localization:** Render reusable parameterized templates (`order_shipped_en`) instead of forcing callers to format HTML/SMS strings.
5. **Delivery status tracking:** Record queued, sent, delivered, or bounced states cleanly.

### Non-functional requirements
- **High availability & zero silent drops:** Critical alerts (`OTP`, `Payment Receipt`) must not get lost on worker crashes.
- **Urgent priority isolation:** Security OTPs must arrive within `< 3 seconds` even during massive 10x marketing blasts.
- **No duplicate alerts:** Sending the same business event twice must notify the user at most once per channel.
- **Channel failure isolation:** An email outage must never slow down SMS or mobile push delivery.

## Estimation with arithmetic

Let's size our **assumed** platform baseline:
- **Daily notification volume:** Assume **10 million notifications per day** (`5M` Push, `3M` Email, `2M` SMS).
  - `10,000,000 / 86,400 ≈` **116 notifications/sec** average.
- **Peak traffic (10x burst assumption during flash sales or match kickoffs):**
  - `116 × 10 ≈` **1,160 notifications/sec** (`~1,200/sec` peak).
- **Storage sizing (90-day active audit retention):**
  - Assume each notification log row + metadata takes **`1 KB`**: `10,000,000 × 1 KB =` **`10 GB/day`**.
  - `90 days × 10 GB/day =` **`900 GB`** hot storage (and archive older logs to cheap S3 Object Storage!).

## API design

1. **Internal send request (or equivalent Kafka event):** `POST /api/v1/notifications`

```json
// Request
{
  "eventId": "ord-42-shipped-email",
  "userId": 8810,
  "priority": "HIGH",
  "channels": ["PUSH", "EMAIL"],
  "templateId": "ORDER_SHIPPED",
  "params": { "orderNumber": "ORD-42", "eta": "Tomorrow 5 PM" }
}

// Response (202 Accepted)
{
  "notificationId": "ntf_991827",
  "status": "QUEUED"
}
```

2. **User preference management:** `PUT /api/v1/users/{userId}/notification-preferences` -> updates `marketingEmailEnabled`, `pushEnabled`, and `quietHoursStart/End`.
3. **Provider webhook callback:** `POST /webhooks/providers/sendgrid` -> updates final delivery/bounce statuses asynchronously.

## Data model

Three core SQL tables (or PostgreSQL/MySQL sharded by `user_id` at larger scale):

```sql
CREATE TABLE notifications (
    id BIGINT PRIMARY KEY,
    event_id VARCHAR(128) NOT NULL,
    user_id BIGINT NOT NULL,
    channel VARCHAR(16) NOT NULL,       -- PUSH, SMS, EMAIL
    priority VARCHAR(16) NOT NULL,      -- HIGH, LOW
    status VARCHAR(24) NOT NULL,        -- QUEUED, SENT_TO_PROVIDER, DELIVERED, FAILED
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_event_channel (event_id, channel)
);

CREATE TABLE user_preferences (
    user_id BIGINT PRIMARY KEY,
    email_marketing BOOLEAN NOT NULL DEFAULT TRUE,
    sms_marketing BOOLEAN NOT NULL DEFAULT TRUE,
    push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    quiet_start_hour TINYINT NULL,
    quiet_end_hour TINYINT NULL
);

CREATE TABLE device_tokens (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    platform VARCHAR(16) NOT NULL,      -- APNS, FCM
    push_token VARCHAR(255) NOT NULL,
    INDEX idx_user_tokens (user_id)
);
```

Notice `UNIQUE KEY uk_event_channel (event_id, channel)`: one `event_id` (`ord-42-shipped`) is allowed once for `EMAIL` and once for `PUSH`, yet attempting a second duplicate `EMAIL` hits the database unique constraint immediately!

## Simple design

Initially, callers invoke one Notification Service API directly, which reads user preferences and calls SendGrid, Twilio, or FCM synchronously:

```mermaid
flowchart TD
    S["Order & Auth Services"] --> API["Notification App"]
    API --> DB[("Notifications + Prefs DB")]
    API --> Prov["Email / SMS / Push Providers"]
```

## What breaks as traffic grows

Four operational breakdowns hit this naive design quickly:

1. **Slow provider head-of-line blocking:** SendGrid takes `3 seconds` or hangs -> worker threads stall -> `SMS` and `Push` stop going out too!
2. **Marketing blasts starve urgent OTPs:** A `2 million` promo email campaign fills the single queue, delaying `5-minute` login OTPs by `30 minutes`!
3. **Duplicate delivery on worker crash:** Worker calls Twilio (`SMS sent, ₹0.20 billed!`) and crashes before recording `"SENT"`; Kafka redelivers and bills/spams the user twice!
4. **Provider rate-limit bans:** Firing `1,200 req/sec` suddenly at an SMS gateway limited to `200/sec` triggers `429 Too Many Requests` failures across all messages!

## Final architecture

Separate **ingestion, preference validation, and deduplication** cleanly from **channel-isolated, priority-split Kafka topics and dedicated rate-limited workers**:

```mermaid
flowchart TD
    Src["Calling Microservices"] -->|"Kafka or REST"| Core["Notification Core Service"]
    Core --> Prefs[("Prefs & Templates (Redis + DB)")]
    Core -->|"Priority + Channel Split"| QPush["Push Topics (High / Low)"]
    Core --> QEmail["Email Topics (High / Low)"]
    Core --> QSms["SMS Topics (High / Low)"]
    QPush --> WP["Push Workers"] --> FCM["APNs / FCM"]
    QEmail --> WE["Email Workers"] --> SES["SES / SendGrid"]
    QSms --> WS["SMS Workers"] --> Twilio["Twilio / SMS Gateway"]
```

Notice the clean decoupling: if `SES / SendGrid` completely crashes for 1 hour, `Email Topics` safely buffer events on Kafka disk while `Push` and `SMS` continue running at 100% speed!

## Deep dive 1: Channel isolation, priority queues, and provider rate limiting

Why split topics by **both channel AND priority** (`sms-high`, `sms-low`, `email-high`, `email-low`)?

1. **Priority lanes (`HIGH` vs `LOW`):** Dedicated worker pods (or priority-weighted polling) listen exclusively to `high` topics (`OTP`, `Fraud Alert`, `Payment Receipt`). Even if `email-low` holds `2,000,000` weekly digest jobs, `email-high` processes password resets in under `2 seconds`!
2. **Per-channel worker isolation:** SMS workers talk only to SMS vendors with their own concurrency limits and circuit breakers, never touching Email connection pools.
3. **Throttling outbound calls:** External SMS/Email providers enforce strict per-second quotas (`e.g., 200 SMS/sec`). Each worker group pulls messages using a **Token Bucket / Rate Limiter** matching the vendor quota—keeping external partners healthy while Kafka absorbs excess bursts cleanly!
4. **User preferences & quiet hours:** `Notification Core` caches `user_preferences` in Redis (`< 2 ms` lookup), skips promotional `LOW` messages if opted out or during local `10 PM–8 AM` quiet hours (rescheduling or dropping promo), while **never** muting mandatory `HIGH` security alerts (`Password Reset`, `2FA OTP`).

```mermaid
flowchart TD
    In["Event arrives (e.g. OTP vs Promo)"] --> Check{"User opted in & not quiet hours?"}
    Check -->|"Blocked promo"| Drop["Skip cleanly & audit log"]
    Check -->|"Allowed or Mandatory HIGH"| Route{"Priority HIGH?"}
    Route -->|"Yes"| HighQ["sms-high Topic (Fast lane workers)"]
    Route -->|"No"| LowQ["sms-low Topic (Throttled workers)"]
```

## Deep dive 2: Deduplication and real delivery tracking

How do we avoid annoying users with duplicate texts while knowing whether an email actually reached them?

```mermaid
sequenceDiagram
    participant W as SMS Worker
    participant DB as Notifications DB
    participant Tw as Twilio SMS API
    participant DLT as sms-dlt Topic
    W->>DB: 1. INSERT INTO notifications (event_id, channel)
    alt Duplicate Key Error
        Note over W: Already sent! Skip & ack Kafka offset
    else New Event
        W->>Tw: 2. Send SMS (with Idempotency / timeout)
        alt Twilio 202 OK
            W->>DB: 3. Update status = SENT_TO_PROVIDER
        else Retries exhausted (3x)
            W->>DLT: 4. Route to Dead-Letter Topic + Alert
        end
    end
```

Look closely at Step 1 and Step 3:
- Inserting `(event_id, channel)` with a `UNIQUE` key **before** calling Twilio (or locking a pending row transactionally) stops two workers from concurrently firing two identical SMS messages. Wait—what if `Twilio` fails after `INSERT`? Set initial status `PENDING`, update to `SENT_TO_PROVIDER` on `202`, and only retry `PENDING` safely while tracking `attempt_count <= 3` (passing an idempotency token if the vendor supports it!).
- **Crucial subtlety:** When SendGrid or APNs returns `202 Accepted` in Step 2, **that ONLY means the provider queued it**—NOT that the customer actually opened or received it! Invalid email addresses bounce seconds later, and uninstalled phones reject FCM tokens. Always expose **webhook receivers** (`POST /webhooks/...`) so bounces mark bad addresses/tokens inactive and stop future wasted sends!

## Failure handling

```mermaid
flowchart TD
    Fail["Provider Call Fails (5xx / Timeout)"] --> Retry["Bounded Retry + Exponential Backoff (3x)"]
    Retry -->|"Still failing?"| Switch{"Backup Provider Available?"}
    Switch -->|"Yes (e.g. Twilio -> Vonage)"| Failover["Route via Secondary SMS Vendor"]
    Switch -->|"No"| DLT["Dead-Letter Topic + On-Call Alert"]
```

1. **Vendor outage failover:** For critical `HIGH` channels like login OTPs, workers pair a **Circuit Breaker** with a secondary SMS/Email provider (failover from Twilio to backup vendor when error rate > 50%).
2. **Dead-Letter Topic (DLT):** Messages exhausting bounded backoff retries move to `notif-dlt` instead of blocking newer OTPs in the partition.
3. **Stale device tokens:** When FCM/APNs returns `Unregistered` (user deleted the app), immediately delete or deactivate that `push_token` inside `device_tokens` so we don't keep calling dead tokens millions of times a week.

## How to present it in a 45-minute interview

- **0–5 min:** Clarify channels (Email, SMS, Push), priority difference (OTP `< 3s` vs marketing bulk), preferences/opt-outs, and duplicate tolerance (`0`).
- **5–10 min:** Quick math (`10M/day ≈ 116/sec`, `10x` peak `~1,200/sec`, `10 GB/day` logs).
- **10–25 min:** Draw Core Notification Gate (Prefs + Template + Dedup) -> **Per-Channel & Per-Priority Kafka Topics** -> Rate-limited Channel Workers -> External Providers + Webhooks.
- **25–38 min:** Deep dive into **channel + priority queue isolation** (preventing promos from stalling OTPs), **unique `event_id` deduplication**, and **async webhook delivery verification**.
- **38–45 min:** Cover multi-provider failover (`Circuit Breaker`), Dead-Letter Topics, vendor rate limits, and pruning uninstalled `device_tokens`.

## Spring Boot connection

In Spring Boot, each channel runs dedicated `@KafkaListener` consumer groups isolated from one another, paired with `@RetryableTopic` for automatic retry + DLT and a DB unique key on `(event_id, channel)`:

```java
@Component
public class SmsHighPriorityListener {

    private final NotificationRepository notifRepo;
    private final SmsVendorRouter vendorRouter;

    public SmsHighPriorityListener(
            NotificationRepository notifRepo,
            SmsVendorRouter vendorRouter) {
        this.notifRepo = notifRepo;
        this.vendorRouter = vendorRouter;
    }

    @RetryableTopic(attempts = "3", backoff = @Backoff(delay = 1000, multiplier = 2.0))
    @KafkaListener(topics = "notif-sms-high", groupId = "sms-high-workers")
    public void handleUrgentSms(NotificationCommand cmd) {
        // Atomic INSERT IGNORE stops two workers from ever texting the same event twice.
        int reserved = notifRepo.insertPendingIgnore(cmd.eventId(), "SMS", cmd.userId());
        if (reserved == 0 && notifRepo.isAlreadySent(cmd.eventId(), "SMS")) {
            return;
        }
        String providerMsgId = vendorRouter.sendWithFallback(cmd.phoneNumber(), cmd.renderedText());
        notifRepo.markSentToProvider(cmd.eventId(), "SMS", providerMsgId);
    }
}
```

Line by line:
- `topics = "notif-sms-high"` ensures urgent OTP workers never wait behind bulk marketing promos sitting in `notif-sms-low`.
- `@RetryableTopic` moves permanently failing SMS events into `notif-sms-high-dlt` after 3 exponential-backoff tries so one malformed phone number never blocks other users.
- `insertPendingIgnore(...)` leverages MySQL `UNIQUE KEY (event_id, channel)` to block duplicate worker processing while still letting genuine failed `PENDING` attempts retry cleanly until `markSentToProvider` succeeds.

## Real-world example

Every large e-commerce, banking, and ride-hailing platform runs a central notification pipeline separating **transactional alerts** (`Order confirmation`, `2FA OTP`, `Driver arrived`) from **promotional campaigns** (`Weekend sale`). In an **illustrative order confirmation flow**, checkout emits a single `OrderConfirmed` event with `eventId = "ord-42-confirm"` to Kafka: the notification core loads the user's preferences and localized email/push templates, publishes one `HIGH` priority push message and one `HIGH` priority email message to separate channel topics, and updates `notifications.status` via SendGrid/APNs delivery callbacks—leaving checkout fast while keeping OTP and confirmation SLAs completely isolated from marketing blasts. The architecture above is an **illustrative design** built from standard messaging, caching, rate-limiting, and idempotency patterns rather than claiming proprietary internals of any specific vendor.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Queue topology | **Separate topics per channel & priority** | One shared `notifications` queue | Prevents slow SMTP or promo blasts from blocking OTPs; adds extra Kafka topics to monitor |
| Deduplication | **`UNIQUE(event_id, channel)` in SQL** | Redis TTL set only | Survives Redis restarts/evictions permanently; costs 1 fast indexed insert per send |
| Provider integration | **Circuit Breaker + secondary backup vendor** | Single provider | High OTP uptime during single-vendor outages; adds multi-vendor contract & adapter complexity |

## Confusion trap

### Mistake 1: Assuming `202 Accepted` from SendGrid/Twilio means the user read the message
**Wrong idea:** "Once `twilioClient.send()` returns HTTP 201/202, mark status `DELIVERED`!"
**Correct idea:** The provider only accepted your request into *its* queue! Telecom carriers, spam filters, or uninstalled mobile apps still fail delivery seconds later. Track `SENT_TO_PROVIDER` first, and update `DELIVERED` or `BOUNCED` asynchronously via provider **webhooks**.

### Mistake 2: Putting promotional marketing emails and login OTPs in one FIFO queue
**Wrong idea:** "Kafka handles `100,000` messages/sec easily, so one `notifications` topic fits all!"
**Correct idea:** Even if Kafka ingests `2M` promo emails in 20 seconds, SMTP/provider rate limits (`200/sec`) drain them over **hours**—trapping a login OTP placed right behind them! Always separate `HIGH` vs `LOW` priority lanes.

### Mistake 3: Forgetting user preference overrides for mandatory security messages
**Wrong idea:** "If `user_preferences.sms_marketing = false`, skip ALL SMS notifications for that user."
**Correct idea:** Separate **marketing** preferences (`promos`, `newsletters`) from **transactional/security** messages (`2FA OTP`, `fraud alerts`, `order receipts`) so unsubscribing from ads never locks a user out of their own account!

## Interview tip

Call out **queue isolation**, **preferences**, and **deduplication** early:
> I separate ingestion from delivery using **per-channel and per-priority Kafka topics** (`sms-high` vs `email-low`), so slow SMTP servers or 2M promotional blasts never block 3-second OTPs. Before sending, a core service verifies **user preferences and quiet hours** (never muting mandatory security alerts) and checks a `UNIQUE(event_id, channel)` constraint to eliminate duplicate sends on retries. Workers throttle calls to respect external provider rate limits, fail over to backup vendors via circuit breakers, route poison events to Dead-Letter Topics, and track real delivery/bounces through provider **webhooks**.

Follow-up question to expect:
- *"What if a user uninstalls the mobile app—how do you avoid wasting push calls?"* Explain pruning `device_tokens` immediately whenever APNs/FCM returns an unregistered token error!

## Key takeaways

1. A dedicated **Notification Service** keeps slow external providers out of user-facing APIs like Checkout and Login.
2. Isolate **per channel** (`Email`, `SMS`, `Push`) AND **per priority** (`HIGH` OTPs vs `LOW` marketing) using separate queues so one slow vendor or campaign never starves critical alerts.
3. Enforce **`UNIQUE(event_id, channel)`** deduplication so worker retries never double-text or annoy customers.
4. Apply user **preferences and quiet hours** to marketing notifications while bypassing opt-outs for mandatory security/transactional alerts.
5. Respect external vendor rate limits with worker throttling, exponential backoff retries, **Dead-Letter Topics**, and backup provider failover.
6. Provider `202` responses only mean *queued at vendor*—use asynchronous **webhooks** to track true `DELIVERED` / `BOUNCED` states and prune invalid `device_tokens`.

## Quick check

### Why use separate queues (or topics) per channel?
To isolate provider failures and rate limits—if an Email SMTP server stalls for 30 minutes, SMS OTPs and mobile Push notifications keep delivering cleanly at full speed.

### How do you stop duplicate notifications when a worker retries?
Require callers to supply a unique **`event_id`** and enforce a database **`UNIQUE(event_id, channel)`** constraint before calling external providers, skipping events already marked sent.

### Why separate `HIGH` and `LOW` priority topics even within the same channel?
So millions of low-priority marketing campaigns cannot fill worker capacity and delay time-sensitive `HIGH` messages like 2FA login OTPs or fraud alerts.

### Does a provider HTTP `200`/`202` response guarantee the user received the notification?
No. It only confirms the third-party provider accepted the request; actual delivery or bounces must be tracked asynchronously through provider webhooks.

### Should `user_preferences` opt-outs block password reset or 2FA OTP alerts?
No. Opt-outs and quiet hours govern marketing/promotional notifications, whereas transactional and security messages stay enabled.

### What should happen when FCM/APNs reports a push token is unregistered?
Deactivate or delete that stale token in `device_tokens` immediately so future sends stop wasting network calls.

## Next

Next: **WhatsApp** — our Notification Service pushes one-way alerts reliably; now what changes when millions of users hold live **two-way** 1:1 and group chats over persistent connections with offline sync, read receipts, and end-to-end encryption?
