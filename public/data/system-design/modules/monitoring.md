## What and why
Monitoring tells you something is wrong, ideally before users report it.

## How it works
Collect **metrics**. The four golden signals are latency, traffic, errors and saturation. An **SLO** is a target, such as 99.9% of requests succeeding. Alert on user impact.

```mermaid
flowchart LR
    A[Application metrics] --> P[(Prometheus)] --> G[Grafana dashboards]
    P --> AL[Alerts] --> E[Engineer]
```

## Spring Boot connection
Actuator with Micrometer exposes `/actuator/prometheus` once the Prometheus registry is added. Restrict access to actuator endpoints.

## Real-world example
An alert fires when checkout errors stay above a set rate for several minutes.

## Trade-offs
Early warning, but too many alerts get ignored.

## Confusion trap
High CPU alone is not necessarily a problem if users are unaffected.

## Interview tip
State what you would measure for each part of your design.

## Quick check
### Name the four golden signals.
Latency, traffic, errors and saturation.
### What is an SLO?
A target level of service.
