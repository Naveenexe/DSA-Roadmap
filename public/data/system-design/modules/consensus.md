## What and why
Several machines often need to agree on one value, such as who the leader is, even when some fail.

## How it works
Algorithms such as **Raft** and **Paxos** require a **majority**. In Raft, followers that stop hearing from the leader start an election; a candidate with most votes leads and replicates a log. Five nodes tolerate two failures. **Fencing tokens**, increasing numbers checked by storage, stop an old leader from writing.

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: Leader silent
    Candidate --> Leader: Majority votes
    Candidate --> Follower: Another leader found
    Leader --> Follower: Newer term seen
```

## Spring Boot connection
You normally rely on a tool rather than writing this. For a scheduled job that must run on one instance, a library such as ShedLock provides a simple lock.

## Real-world example
Kubernetes stores its state in etcd, which uses Raft.

## Trade-offs
Safety during failures, in exchange for extra round trips and no progress without a majority.

## Confusion trap
Adding a fourth node to three does not let you survive more failures: both tolerate one.

## Interview tip
Use consensus for small critical state, not for all application data.

## Quick check
### How many failures can five nodes tolerate?
Two.
### Why require a majority?
Two separate majorities cannot exist at once.
