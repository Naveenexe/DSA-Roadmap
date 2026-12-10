## What and why
Logs record what happened, so you can investigate after the fact.

## How it works
Use levels (ERROR, WARN, INFO, DEBUG) and **structured** logs such as JSON. Attach a **correlation id** to every line of a request and send logs to a central store.

```mermaid
flowchart LR
    S1[Service A] --> C[Log collector]
    S2[Service B] --> C
    C --> St[(Log store)] --> Q[Search UI]
```

## Spring Boot connection
Use SLF4J with Logback, and `MDC` for the request id.

## Real-world example
One search for an order's request id shows its path through every service.

## Trade-offs
More detail helps debugging but costs storage and can slow the app.

## Confusion trap
Never log passwords, tokens or card numbers.

## Interview tip
Mention central logging and correlation ids together.

## Quick check
### What is a correlation id?
An id shared by all log lines of one request.
### Name something never to log.
Passwords or tokens.
