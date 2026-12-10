## What and why
**Latency** is the time one request takes. **Throughput** is how many requests the system completes per second. A **bottleneck** is the part that limits either one.

## How it works
An illustrative timeline for a slow API call:

| Step | Time |
| --- | --- |
| Network, both directions | 60 ms |
| Application logic | 40 ms |
| Database query | 190 ms |
| JSON conversion | 10 ms |
| Total | 300 ms |

```mermaid
flowchart LR
    U[Users] -->|10,000 req/s offered| A[App can handle 10,000 req/s]
    A -->|every request queries| D[(DB can handle 1,000 req/s)]
    D --> R[System limit: 1,000 req/s]
```

Common bottlenecks:

- **Database:** missing indexes, inefficient queries, lock waits, too few connections.
- **Network:** large responses or users far from the server. A round trip inside one data center is usually under a few milliseconds; across continents it can exceed 100 ms.
- **Application:** heavy loops, blocking calls to other services, all threads busy.
- **Disk:** much slower than memory.

Averages hide problems. Look at **p95** or **p99**: p99 of 800 ms means 1 in 100 requests takes longer than 800 ms.

## Spring Boot connection
Add Spring Boot Actuator and Micrometer to measure request times. Turn on SQL logging in development to spot the N+1 query problem. The default HikariCP pool has 10 connections, so slow queries can make requests queue for a connection.

## Real-world example
A product page that makes five calls one after another takes the sum of all five. Running independent calls in parallel brings it close to the slowest one.

## Trade-offs
Optimising makes the app faster but adds code and infrastructure. Start simple, measure, then fix the biggest cost.

## Confusion trap
"The API is slow, add more servers." If the database is the limit, more servers send it even more traffic.

## Interview tip
Ask where the time is going before proposing Redis or microservices.

## Quick check
### What is the difference between latency and throughput?
Latency is time per request. Throughput is requests completed per unit of time.
### Why use p99 instead of the average?
The average hides the slow requests that some users actually experience.
