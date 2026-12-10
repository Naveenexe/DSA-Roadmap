## What and why

In our previous case study (Uber), we matched riders and drivers in real time using spatial indexes and atomic locks. Now expand that into **three-sided food delivery**: **Zomato** (connecting **Customers**, **Restaurants**, and **Delivery Partners**).

Users browse nearby restaurants, search `"masala dosa"` or `"biryani"`, open menus, pay at checkout, wait for the restaurant kitchen to accept, and watch a scooter rider deliver hot food live on a map. Notice two huge differences from plain e-commerce or Uber:
1. **Traffic spikes cleanly around meals:** Traffic explodes **10x at 1:00 PM lunch and 8:00 PM dinner**—and even higher during cricket matches or heavy rain!
2. **Mixed consistency rules:** Restaurant ratings and search rankings can be slightly stale (**eventual consistency**), while **cart item prices, restaurant open/closed status, and card payments MUST be strongly consistent**—otherwise a customer pays ₹1 for a ₹500 meal or pays for a dish after the kitchen closed!

All numbers below are **illustrative design assumptions**, not Zomato's exact internal production specs.

## Functional and non-functional requirements

### Functional requirements
1. **Discovery & Search:** Find nearby open restaurants (`3–7 km` radius), filter by cuisine/rating/delivery time, and view live menus.
2. **Cart & Checkout:** Place an order with strong payment processing and **server-side price/availability re-verification**.
3. **Restaurant acceptance:** Notify the restaurant tablet in real time (`Accept` or `Reject` within `3 minutes`; auto-refund if rejected or timed out!).
4. **Rider assignment & live tracking:** Match a nearby delivery partner and stream live order status + scooter coordinates to the customer.

### Non-functional requirements
- **Fast browse/search:** `GET /restaurants` and menu loads `< 150 ms` (`p95`).
- **Predictable 10x meal peaks:** Absorb 1 PM / 8 PM traffic cliffs smoothly with pre-warmed caches and horizontal autoscaling.
- **No duplicate orders or double charges:** Enforce `Idempotency-Key` on `POST /orders`.
- **Correctness split:** Strong ACID consistency on `orders` + `payments`; eventual consistency (`seconds`) on search indexing and ratings.

## Estimation with arithmetic

Let's size our **assumed** food-delivery platform:
- **Order volume:** Assume **1 million orders per day**.
  - `1,000,000 / 86,400 ≈` **`11.6 orders/sec`** (`~12/sec` 24-hour average).
  - **Meal-time peak (10x assumption at 1 PM & 8 PM):** **`~120 orders/sec`** (or `250+/sec` during weekend rain surges!).
- **Browse & Search volume (assume 50:1 browse-to-order ratio):**
  - `12 × 50 =` **`600 searches/sec`** average -> **10x meal peak ≈ `6,000 searches/sec`**!
- **Delivery partner GPS pings (reusing Uber math!):**
  - Assume `200,000` active scooters pinging every `5 seconds`: `200,000 / 5 =` **`40,000 geo writes/sec`** in Redis GEO (`~20 MB` RAM!).
- **Menu storage:**
  - Assume `500,000` restaurants × `40 KB` JSON menu = **`20 GB`** total—small enough that hot city menus fit completely inside **Redis Cluster**!

## API design

1. **Search nearby restaurants:** `GET /api/v1/restaurants?lat=12.97&lon=77.59&q=biryani&cursor=...`
2. **Fetch menu:** `GET /api/v1/restaurants/{restaurantId}/menu`
3. **Place order (requires `Idempotency-Key`!):** `POST /api/v1/orders`

```json
// Request (Notice client sends item IDs + quantities ONLY—never trusted final prices!)
{
  "restaurantId": 4021,
  "items": [{ "menuItemId": 88, "qty": 2 }],
  "addressId": 501,
  "paymentMethodToken": "tok_visa_4242"
}

// Response (201 Created)
{ "orderId": 778102, "status": "PAYMENT_CONFIRMED", "verifiedTotalCents": 58000 }
```

4. **Track live order:** `GET /api/v1/orders/{orderId}` + SSE stream `/api/v1/orders/{orderId}/stream`.

## Data model

```sql
CREATE TABLE restaurants (
    restaurant_id BIGINT PRIMARY KEY,
    name VARCHAR(160) NOT NULL,
    city_id INT NOT NULL,
    lat DOUBLE NOT NULL,
    lon DOUBLE NOT NULL,
    is_open BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE menu_items (
    item_id BIGINT PRIMARY KEY,
    restaurant_id BIGINT NOT NULL,
    name VARCHAR(160) NOT NULL,
    price_cents INT NOT NULL,
    in_stock BOOLEAN NOT NULL DEFAULT TRUE,
    INDEX idx_rest (restaurant_id)
);

CREATE TABLE orders (
    order_id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    restaurant_id BIGINT NOT NULL,
    status VARCHAR(32) NOT NULL,     -- PAYMENT_PENDING, PAID, ACCEPTED, PREPARING, PICKED_UP, DELIVERED, CANCELLED
    total_cents INT NOT NULL,
    idempotency_key VARCHAR(64) NOT NULL,
    UNIQUE KEY uk_order_idem (user_id, idempotency_key)
);
```

And secondary specialized stores:
- **Elasticsearch:** Geo + dish text index (`restaurants` + popular `menu_items`, synced asynchronously via Kafka/CDC).
- **Redis Cluster:** `menu:{restaurantId}` cached JSON (`TTL 10 min`, invalidated on menu edit!) + `geo:riders:{cityId}` live scooter positions!

## Simple design

On Day 1, start as a clean **Modular Monolith** (`search`, `menu`, `order`, `payment`, `delivery`) over MySQL + Redis + Kafka domain events—and split hot services like `Search` or `Delivery Tracking` only when scale demands it!

```mermaid
flowchart TD
    U["Customer"] --> GW["API Gateway"]
    GW --> Mono["Modular Spring Boot App (Search, Order, Delivery)"]
    Mono --> Redis[("Redis (Menus + Rider Geo)")]
    Mono --> DB[("MySQL DB")]
```

## What breaks as traffic grows

At `6,000 searches/sec` and `120–250 orders/sec` during 8 PM dinner spikes, four issues break a naive setup:

1. **MySQL text + geo search collapse:** Running `WHERE name LIKE '%biryani%' AND distance(...) < 5` across 500k restaurants during dinner peak saturates MySQL CPUs and blocks checkout transactions!
2. **Client-price security tampering:** If `POST /orders` trusts `"totalCents": 100` sent by the mobile app, an attacker intercepts the JSON with `curl` and buys a ₹600 dinner for ₹1!
3. **Stale menu checkout:** A restaurant marks `"Paneer Tikka"` out of stock or closes at 7:55 PM, while cached search pages still display it at 7:56 PM—leading to paid orders the kitchen cannot cook!
4. **Slow tablet stalling checkouts:** Waiting synchronously for a restaurant owner's tablet over spotty kitchen Wi-Fi to tap `Accept` would hang HTTP checkout for 3 minutes!

## Final architecture

Separate **Read/Search Discovery** (Elasticsearch + Redis Menus, eventual consistency) from **Strong Checkout & Payment** (MySQL + Outbox Saga) and **Real-Time Delivery Tracking** (Kafka + Geo Index + SSE/Push):

```mermaid
flowchart TD
    U["Customer / Rider / Restaurant"] --> GW["API Gateway (Auth + Rate Limit)"]
    GW --> Search["Search Service"] --> ES[("Elasticsearch (Geo + Dish)")]
    Search --> RMenu[("Redis Menu Cache")]
    GW --> Ord["Order Service"] --> DB[("Sharded Orders & Menu DB")]
    Ord --> Pay["Payment Service"]
    Ord -->|"Outbox Event"| K[("Kafka Event Bus")]
    K --> Rest["Restaurant Tablet Push"]
    K --> Del["Delivery Dispatch (Redis GEO)"]
    K --> Notif["Notifications / SSE"]
```

## Deep dive 1: Secure checkout, price re-verification, and 3-party Saga

Watch how `POST /orders` protects money and handles a **restaurant rejection** cleanly step by step:

```mermaid
sequenceDiagram
    participant C as Customer
    participant O as Order Service
    participant DB as Menu & Orders DB
    participant P as Payment Service
    participant R as Restaurant Tablet
    C->>O: POST /orders (itemIds, qty, Idempotency-Key)
    O->>DB: Fetch LIVE price & in_stock directly from DB (ignore client price!)
    Note over O: Compute exact total + verify restaurant is_open
    O->>P: Charge verified total (with Idempotency-Key)
    P-->>O: Charged OK -> Save Order = AWAITING_RESTAURANT
    O--)R: Push/SSE order alert to kitchen (3-min SLA)
    alt Restaurant taps REJECT (or 3m timeout!)
        R-->>O: Reject order
        O->>P: Trigger compensating REFUND -> Mark CANCELLED
    else Restaurant taps ACCEPT
        R-->>O: Accept -> Trigger Rider Dispatch!
    end
```

Notice three critical safeguards in that sequence:
1. **Zero client price trust:** `Order Service` *always* re-reads live `price_cents`, `in_stock`, and `restaurants.is_open` from the authoritative **database** (never client request totals or stale Elasticsearch!) before charging a single rupee!
2. **Idempotency end-to-end:** `uk_order_idem (user_id, idempotency_key)` prevents double orders if the customer clicks Place Order twice on weak 4G, and forwards the idempotency key to `Payment Service`.
3. **Async Saga for Restaurant Acceptance:** Checkout finishes fast once Payment succeeds (`AWAITING_RESTAURANT`), then notifies the restaurant asynchronously (`Push + SSE + backup automated phone call`). If the kitchen rejects or ignores for 3 minutes, the Saga fires a **compensating Refund** cleanly!

## Deep dive 2: Consistency split & Rider batch dispatch

Look at which features choose **Eventual** vs **Strong** consistency across Zomato:

```mermaid
flowchart TD
    Edit["Restaurant edits Menu / Closes"] --> DB[("MySQL Source of Truth")]
    DB -->|"CDC / Kafka (1-2s lag OK)"| ES[("Elasticsearch & Redis Menus (Eventual)")]
    Checkout["POST /orders Checkout"] -->|"Re-checks live price & stock"| DB
    Dispatch["Assign Delivery Rider"] -->|"Atomic lock (Strong)"| RiderLock["Redis Geo Search + Conditional Rider Claim"]
```

- **Discovery & Search (Eventual):** Restaurant updates a dish name or rating changes (`4.3 -> 4.4`) -> CDC/Kafka updates Elasticsearch + evicts `menu:{id}` in Redis within 1–2 seconds. A 2-second lag on browsing harms nobody.
- **Checkout & Rider Dispatch (Strong):** Checkout verifies live SQL stock/prices, and Rider Dispatch reuses our **Uber** pattern (`Redis GEO` finds 15 nearby available scooters, sorts by ETA to the restaurant kitchen so the rider arrives right as food finishes cooking, and claims **one** rider via atomic `WHERE status = 'AVAILABLE'`!).

## Failure handling

```mermaid
stateDiagram-v2
    [*] --> PAYMENT_PENDING
    PAYMENT_PENDING --> PAID: Payment captured
    PAID --> ACCEPTED: Restaurant accepts (< 3m)
    PAID --> CANCELLED_REFUNDED: Kitchen rejects or 3m timeout -> Refund!
    ACCEPTED --> PREPARING: Kitchen cooking
    PREPARING --> PICKED_UP: Rider scans & picks up bag
    PICKED_UP --> DELIVERED: Delivered to customer
```

1. **Kitchen ignores tablet during dinner rush:** A scheduled/delayed timeout check (`3 minutes`) cancels the unaccepted order and triggers an automatic **idempotent refund**, keeping hungry users from waiting 40 minutes for an empty kitchen!
2. **Elasticsearch cluster hiccup at 8 PM:** Fall back cleanly to **Redis cached top neighborhood restaurants** per city zone so users can still browse popular spots and place orders!
3. **10x Meal-Time Pre-warming:** Because 1:00 PM and 8:00 PM spikes are completely predictable daily, auto-scalers use **scheduled scale-up** (`12:30 PM` & `7:30 PM`) *before* traffic arrives rather than reacting late after latency degrades!

## How to present it in a 45-minute interview

- **0–5 min:** Scope three-party flow (Customer, Restaurant, Rider), search vs checkout, live tracking, and meal-time peaks.
- **5–10 min:** Quick math (`1M orders/day ≈ 12/s`, **`10x` peak `~120/s`**, `6,000 searches/s` peak, `40k rider GPS writes/s` in `~20 MB` Redis GEO!).
- **10–25 min:** Draw split architecture: **Search (`Elasticsearch + Redis Menus`)** vs **Checkout Saga (`Order + Payment + Outbox + Kafka`)** vs **Delivery Tracking (`Redis GEO + SSE`)**.
- **25–38 min:** Highlight **where Strong Consistency is mandatory** (re-verifying live DB price/stock at checkout, `Idempotency-Key`, atomic rider assignment) vs **where Eventual Consistency shines** (search results, ratings) + walk through **kitchen rejection refund Saga**.
- **38–45 min:** Cover `3-minute` restaurant acceptance timer, **scheduled pre-scaling** ahead of 1 PM / 8 PM spikes, and Elasticsearch degraded fallback.

## Spring Boot connection

Starting clean as a **Modular Monolith** (`search`, `menu`, `order`, `payment`, `delivery` packages with Kafka domain events) keeps Day-1 transactions fast while preparing cleanly for future extraction:

```java
@Service
public class CheckoutOrderService {

    private final MenuItemRepository menuRepo;
    private final OrderRepository orderRepo;
    private final PaymentClient paymentClient;
    private final OutboxService outbox;

    public CheckoutOrderService(
            MenuItemRepository menuRepo,
            OrderRepository orderRepo,
            PaymentClient paymentClient,
            OutboxService outbox) {
        this.menuRepo = menuRepo;
        this.orderRepo = orderRepo;
        this.paymentClient = paymentClient;
        this.outbox = outbox;
    }

    @Transactional
    public OrderDto placeOrder(long userId, PlaceOrderReq req, String idempotencyKey) {
        // 1. ALWAYS recompute total from authoritative DB rows—never trust client price!
        int serverTotalCents = 0;
        for (OrderLineReq line : req.items()) {
            MenuItem item = menuRepo.findAvailableById(line.menuItemId())
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.CONFLICT, "Item unavailable"));
            serverTotalCents += item.getPriceCents() * line.qty();
        }
        // 2. Save order protected by UNIQUE(user_id, idempotency_key) & emit Outbox event.
        OrderEntity order = orderRepo.save(OrderEntity.pending(userId, req.restaurantId(), serverTotalCents, idempotencyKey));
        paymentClient.charge(order.getOrderId(), serverTotalCents, "order-" + order.getOrderId());
        order.markPaid();
        outbox.publish("order-paid", order.getOrderId(), new OrderPaidEvent(order.getOrderId(), req.restaurantId()));
        return OrderDto.from(order);
    }
}
```

Line by line:
- `menuRepo.findAvailableById(...)` re-fetches real prices and `in_stock` status straight from DB, completely ignoring any spoofed prices in the request payload.
- `UNIQUE(user_id, idempotency_key)` blocks duplicate orders when double-tapped, and `paymentClient.charge` sends a deterministic key `"order-" + orderId` (plus in microservices, split Payment outside the DB lock via Saga!).
- `outbox.publish(...)` saves the `OrderPaidEvent` atomically inside the same transaction so `Restaurant Notification` and `Rider Dispatch` never miss an accepted payment.

## Real-world example

Food delivery platforms like **Zomato** and **Swiggy** face sharp, predictable **lunch (`1 PM`) and dinner (`8 PM`)** traffic cliffs—plus extreme bursts during rain or cricket matches—requiring pre-scheduled autoscaling, heavy menu caching, fast geo-filtered search, and tight rider-prep timing so riders don't wait 20 minutes outside kitchens. The Spring Boot + Elasticsearch + Redis + Kafka Saga layout above is an **illustrative design** built from standard industry components rather than claiming proprietary company code.

## Trade-offs

| Decision | Chosen Approach | Alternative | Trade-off |
| :--- | :--- | :--- | :--- |
| Search & Menus | **Elasticsearch + Redis (`Eventual`)** | Live SQL `LIKE` + geo math | Handles `6,000+` dinner searches/sec smoothly; search shows brief `1–2s` stale stock until checkout verifies |
| Checkout & Prices | **Server-side DB re-verification + Idempotency Key (`Strong`)** | Trust cart price from client/cache | Zero price-tampering bugs and zero stale-menu charges; adds 1 fast indexed primary DB check per checkout |
| Starting codebase | **Modular Spring Boot Monolith + Kafka Outbox** | 8 microservices on Day 1 | Faster iteration & local ACID speed early; extracts `Search` or `Delivery` cleanly later when needed |

## Confusion trap

### Mistake 1: Trusting item prices or totals sent by the mobile app
**Wrong idea:** "Mobile app already added `qty × price = 500`, so `POST /orders` just takes `req.totalCents()` and charges the card."
**Correct idea:** Anything arriving from a client can be forged via `curl` or proxy tools! Always accept **only `menuItemId` and `qty`**, fetch authoritative prices from your database on the server, verify `qty > 0`, and charge the server-computed total.

### Mistake 2: Running `Search` and `Checkout` at the same strict consistency level
**Wrong idea:** "Either make all restaurant listings strongly consistent on primary MySQL, OR make checkout eventually consistent."
**Correct idea:** **Search** tolerates `1–2s` lag and needs massive read scale (`Elasticsearch + Redis`), whereas **Checkout & Payment** require strong ACID verification (`MySQL`)—mixing them kills either search speed or financial correctness!

### Mistake 3: Scaling up *after* the 8:00 PM dinner spike hits
**Wrong idea:** "CPU autoscaling will spin up pods automatically whenever traffic climbs at 8:00 PM."
**Correct idea:** Reactive CPU autoscaling takes `2–5 minutes` to boot JVM containers and warm caches while thousands of hungry users time out! Meal times happen every day at `12:30 PM` and `7:30 PM`—use **scheduled pre-scaling** ahead of predictable peaks.

## Interview tip

Start by naming the **consistency split** and the **3-party timing**:
> Zomato combines an e-commerce catalog with Uber-style live delivery tracking, split cleanly by consistency: **Discovery (`Search + Menus`)** is read-heavy (`6,000/s` peak) and **eventually consistent** via Elasticsearch + Redis, while **Checkout & Payments** are **strongly consistent**—always re-verifying live DB prices/availability (`never trusting client prices!`) and enforcing an `Idempotency-Key`. Once paid, an asynchronous **Saga** notifies the restaurant tablet (`3-min` timeout triggers automatic refund) and dispatches a nearby rider from our **Redis GEO** spatial index timed with food prep—pre-scaled ahead of predictable 1 PM and 8 PM meal spikes.

Follow-up question to expect:
- *"When should the delivery rider be assigned?"* Right after the restaurant taps `Accept` and confirms prep time (e.g., `15 mins`), matching a rider whose ETA aligns near pickup readiness so food stays hot!

## Key takeaways

1. Food delivery traffic spikes **10x at predictable meal times** (`1 PM` lunch, `8 PM` dinner), requiring scheduled pre-scaling and heavy menu/search caching.
2. **Never trust client-sent prices**—always re-fetch item prices, stock, and `is_open` status from the authoritative database at checkout.
3. Split consistency cleanly: **Search/Ratings/Menus -> Eventual** (`Elasticsearch + Redis`), **Checkout/Payments/Rider Lock -> Strong** (`MySQL + Idempotency-Key`).
4. Model checkout fulfillment as an **asynchronous Saga**: if the restaurant tablet rejects or misses a `3-minute` timer, trigger an automatic **compensating refund**.
5. Reuse **Uber's spatial index** (`Redis GEO / H3` in RAM) for `40k/sec` scooter GPS tracking and **SSE/WebSockets** for live order maps.
6. Starting as a **Modular Spring Boot Monolith** with domain packages + Kafka events avoids early microservice complexity while keeping future service extraction easy.

## Quick check

### What prevents double orders if a customer taps Place Order twice on poor mobile signal?
An **`Idempotency-Key`** generated once by the client per checkout attempt and enforced via a `UNIQUE(user_id, idempotency_key)` database constraint (and forwarded to Payment).

### Which parts of Zomato can safely be eventually consistent vs strongly consistent?
**Eventually consistent:** restaurant search listings, ratings, review counts, and browsing menus (`1–2s` delay OK). **Strongly consistent:** verifying live menu prices/availability at checkout, capturing payment, and assigning a delivery rider atomically.

### Why is trusting `totalPrice` from the frontend `POST /orders` JSON a severe bug?
An attacker can intercept and modify the HTTP request payload using `curl` or a proxy to pay ₹1 for a ₹1,000 order; the backend must accept only item IDs and quantities and calculate totals from DB prices.

### What happens if the restaurant rejects an order (or ignores the tablet) after payment succeeded?
An asynchronous **Saga compensating action** cancels the order cleanly, triggers an idempotent refund in Payment Service, and notifies the customer immediately.

### Why shouldn't search queries (`"biryani near me"`) run directly with `LIKE` against the primary MySQL `orders` DB?
During `6,000+ searches/sec` meal-time peaks, heavy text + geospatial SQL scans saturate database CPUs and stall real checkouts; offload discovery to **Elasticsearch + Redis**.

### How should infrastructure handle predictable 1 PM lunch and 8 PM dinner bursts?
Use **scheduled autoscaling** and cache pre-warming 20–30 minutes *before* meal peaks rather than waiting for reactive CPU alarms while orders time out.

## Next

Next: **Netflix** — Zomato handled food delivery spikes and YouTube handled user-uploaded video; how does **Netflix** combine massive personalized movie catalogs (`Open Connect` CDN appliances inside ISPs!) with extreme resilience (Chaos Engineering!) across hundreds of millions of global viewers?
