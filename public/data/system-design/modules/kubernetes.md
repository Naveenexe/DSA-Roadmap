## What and why
Kubernetes runs containers across many machines, restarting and scaling them.

## How it works
A **pod** holds one or more containers. A **Deployment** keeps the wanted number of pods and rolls out updates. A **Service** gives them a stable address. **Ingress** routes outside traffic. Liveness checks restart stuck containers; readiness checks hold traffic until ready.

```mermaid
flowchart TD
    I[Ingress] --> S[Service]
    S --> P1[Pod]
    S --> P2[Pod]
    D[Deployment] -.manages.-> P1
    D -.manages.-> P2
```

## Spring Boot connection
Actuator provides liveness and readiness endpoints. Set memory requests and limits to suit the JVM.

## Real-world example
During a release, new pods become ready before old ones are removed.

## Trade-offs
Powerful automation, but considerable complexity for a small app.

## Confusion trap
Kubernetes cannot make a stateful or badly designed app scale by itself.

## Interview tip
Say when a simpler managed platform would be enough.

## Quick check
### What does a Deployment do?
Maintains the desired pods and updates them.
### What does readiness control?
Whether a pod receives traffic.
