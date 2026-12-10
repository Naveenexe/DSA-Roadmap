## What and why
AWS rents computing resources on demand.

## How it works
A **region** contains several **availability zones**. Core services: EC2 (virtual machines), S3 (objects), RDS (managed databases), ElastiCache (Redis and others), ALB (load balancer), IAM (permissions), CloudWatch (monitoring), CloudFront (CDN). A **VPC** is your private network.

```mermaid
flowchart TD
    U[Users] --> CF[CloudFront] --> ALB[Load balancer]
    ALB --> E1[App in zone A]
    ALB --> E2[App in zone B]
    E1 --> RDS[(RDS with standby)]
    E2 --> RDS
```

## Spring Boot connection
Give the application an IAM role instead of putting access keys in `application.properties`.

## Real-world example
Running in two zones keeps the app up if one zone fails.

## Trade-offs
Fast to start and managed, but costs can grow unnoticed. Set a budget alert.

## Confusion trap
A managed service still needs correct configuration and backups are your responsibility to verify.

## Interview tip
Describe the roles first, then name AWS services.

## Quick check
### What is an availability zone?
An isolated location within a region.
### Which service stores files as objects?
S3.
