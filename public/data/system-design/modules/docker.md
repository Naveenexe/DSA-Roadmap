## What and why
Docker packages an application with what it needs, so it runs the same way on different machines.

## How it works
A **Dockerfile** builds an **image**; a running image is a **container**. Containers share the host kernel, so they are lighter than virtual machines. Images are stored in a **registry**. Data that must survive goes in a **volume**.

```mermaid
flowchart LR
    F[Dockerfile] -->|build| I[Image] -->|push| R[(Registry)] -->|pull and run| C[Container]
```

## Spring Boot connection
Use a multi-stage Dockerfile (build with a JDK, run with a JRE) or `./mvnw spring-boot:build-image`.

## Real-world example
A teammate runs your service without installing the right Java version.

## Trade-offs
Consistent and quick to start, but you must keep base images patched.

## Confusion trap
An image is the template; a container is the running instance.

## Interview tip
Explain why containers make horizontal scaling easier.

## Quick check
### Image or container: which one runs?
The container.
### Where should database data live?
In a volume.
