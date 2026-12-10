## What and why
A consistency model is the promise about what a reader sees after a write.

## How it works
- **Strong:** after a write succeeds, every read sees it.
- **Eventual:** copies converge if writes stop, but reads may be old for a while.
- **Read-your-writes:** you see your own changes.
- **Monotonic reads:** you never see data go backwards.
- **Causal:** a reply is never seen before the message it answers.

With **quorums**, using N copies, W write acknowledgements and R read responses, R + W greater than N makes read and write sets overlap.

```mermaid
sequenceDiagram
    participant U as User
    participant P as Primary
    participant R as Replica
    U->>P: Change name
    P-->>U: Saved
    U->>R: Read name
    R-->>U: Old name
    P->>R: Replicate change
    U->>R: Read name
    R-->>U: New name
```

## Spring Boot connection
For read-your-writes, read from the primary just after a user changes something.

## Real-world example
A social post's like count may differ briefly between two viewers. A seat booking must not.

## Trade-offs
Stronger models are easier to reason about but slower and less available.

## Confusion trap
"Eventual" does not promise how soon. Quorum overlap alone also does not solve every conflict.

## Interview tip
Name the exact guarantee a feature needs instead of saying "it should be consistent".

## Quick check
### What is read-your-writes?
A user always sees their own latest changes.
### With N=3, W=2, R=2, do reads and writes overlap?
Yes, because 4 is greater than 3.
