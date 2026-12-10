## What and why
Rough numbers show whether you need one server or a hundred. Precision is not the goal.

## How it works
```mermaid
flowchart LR
    U[Daily users] --> R[Requests per day] --> Q[Requests per second] --> P[Peak load] --> S[Storage and servers]
```

Example, with assumed numbers:

- 1,000,000 daily users x 20 requests = 20,000,000 requests a day.
- A day has 86,400 seconds, so the average is about 230 requests per second.
- Assume peak is 3 times average: about 700 requests per second.
- 100,000 new posts a day x 1 KB = about 100 MB a day, or about 37 GB a year, before indexes and copies.

## Spring Boot connection
Load test your own API with k6 or JMeter to learn what one instance really handles. Do not guess it.

## Real-world example
Food ordering apps see peaks at meal times, so average load alone understates what is needed.

## Trade-offs
Planning for peak costs more when idle. Autoscaling helps but takes time to react.

## Confusion trap
Mixing up bits and bytes, or MB and GB. Write the units each time.

## Interview tip
Round aggressively, state assumptions aloud and end with what the number means for the design.

## Quick check
### About how many seconds are in a day?
86,400, often rounded to 100,000.
### Why estimate peak separately?
Systems fail at peak, not at average.
