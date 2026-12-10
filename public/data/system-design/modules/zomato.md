## What and why
Food ordering: browse restaurants, order, pay and track delivery.

## How it works
These are illustrative design assumptions, not any company's actual internals.

**Requirements:** search nearby, menu, order, payment, tracking; meal-time peaks.

**Estimates (assumed):** 1 million orders a day averages 12 a second; assume peak is 10 times.

**API:** `GET /restaurants`, `POST /orders`, `GET /orders/{id}`.

**Data model:** `restaurants`, `menu_items`, `orders(status)`, `payments`.

**Deep dive:** Cache menus and use a search index for discovery. Place orders with an idempotency key, run a saga across payment and restaurant acceptance, and re-check price and availability at checkout. Track riders as in the Uber design.

```mermaid
flowchart LR
    U[Customer] --> G[Gateway]
    G --> S[Search]
    G --> O[Order]
    O --> P[Payment]
    O --> K[(Events)]
    K --> R[Restaurant]
    K --> D[Delivery]
    K --> N[Notify]
```

## Spring Boot connection
Start as a modular Spring Boot monolith with Kafka for events.

## Real-world example
Lunch and dinner create predictable peaks.

## Trade-offs
Separate services scale search apart from orders but add coordination.

## Confusion trap
Trusting the price sent by the client is a security bug.

## Interview tip
State which part needs strong consistency: orders and payment.

## Quick check
### What prevents double orders?
An idempotency key.
### What can be eventually consistent?
Search listings.
