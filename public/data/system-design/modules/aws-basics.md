## What and why

In our previous lesson on Docker Compose, we ran Spring Boot, MySQL, and Redis smoothly on **one developer laptop**. Yet a laptop cannot survive a power outage, scale across thousands of users, or serve global traffic with low latency. Buying physical server racks, running fiber cables, and replacing broken hard drives yourself takes months and huge upfront cost.

**Amazon Web Services (AWS)** solves this by renting compute, networking, managed databases, caches, object storage, and CDNs on demand over APIs—paying only for what you run. Notice the **Interview Tip** rule right away: always explain the **architectural role first** (load balancer, relational primary/standby, object storage), then name the matching **AWS service** (`ALB`, `RDS`, `S3`), so your knowledge transfers cleanly to GCP or Azure too!

What new problems does cloud hosting create? Cloud costs grow silently if forgotten instances stay running 24/7, misconfigured network rules expose databases to the public internet, and "managed" services still require you to configure multi-zone failover and verify backups!

## Regions, Availability Zones, and VPCs

Think of a cloud **Region** as a major city metro area (such as `ap-south-1` in Mumbai or `us-east-1` in Virginia). Pick a Region physically close to your users to cut network round-trip latency and follow local data residency laws.

Inside each Region sit **3 or more Availability Zones (AZs)** (`ap-south-1a`, `ap-south-1b`, `ap-south-1c`):
- Each **AZ** is one or more **physically separate buildings/data centers** miles apart with independent power grids, cooling, and flood protection—yet connected by ultra-fast `< 2 ms` private fiber so synchronous database standbys stay fast!
- Placing two copies of your Spring Boot app across **Zone A and Zone B** keeps your product running cleanly even if a power outage knocks out an entire data center building.

Around your resources sits your **VPC (Virtual Private Cloud)**—your own private isolated network inside AWS, split cleanly into **Public Subnets** (reachable from the internet) and **Private Subnets** (blocked completely from direct internet traffic!):

```mermaid
flowchart TD
    User["Internet Users"] --> CF["CloudFront (Global Edge CDN)"]
    CF --> ALB["ALB in Public Subnet (Zones A & B)"]
    subgraph PrivateSubnets["Private Subnets (No Public IPs!)"]
        ALB --> E1["App Container / EC2 (Zone A)"]
        ALB --> E2["App Container / EC2 (Zone B)"]
        E1 --> RDS[("RDS MySQL Primary (Zone A)")]
        E2 --> RDS
        E1 --> Redis["ElastiCache Redis"]
        RDS -.->|"Sync replication"| Standby[("RDS Standby (Zone B)")]
    end
```

Look closely at where `E1`, `E2`, `RDS`, and `Redis` sit in this diagram: **inside Private Subnets with zero public IP addresses!** Only `CloudFront` and the `Application Load Balancer (ALB)` face the public internet—closing massive attack surface automatically!

## Core AWS services mapped to what we learned

Every building block from Stages 1 to 5 maps directly to a core AWS service:

| System Role | AWS Service | What It Does For You |
| :--- | :--- | :--- |
| Virtual Machines | **EC2** | Rent Linux servers (`t3.medium`, etc.) with Auto Scaling Groups |
| Managed Containers | **ECS** / **EKS** | Run Docker containers (simpler AWS-native ECS, or managed Kubernetes EKS) |
| Load Balancing | **ALB** (Application LB) | Layer-7 HTTP/HTTPS routing, TLS certificates (`ACM`), health checks across AZs |
| Object Storage | **S3** | Durable (`11 nines`) cheap storage for uploads, backups, videos, static sites |
| CDN | **CloudFront** | Global edge caching in front of S3 buckets and ALBs |
| Managed SQL DB | **RDS** / **Aurora** | Automated MySQL/Postgres patching, backups, Read Replicas, Multi-AZ standby failover |
| Managed Cache | **ElastiCache** | Managed Redis (Valkey) Cluster with automatic primary-replica failover |
| Messaging | **SQS / SNS / MSK** | Managed queues (SQS), pub/sub (SNS), and managed Apache Kafka (MSK) |
| Observability | **CloudWatch** | Central logs, metrics dashboards, and alarms (plus AWS Budgets alerts!) |
| Permissions | **IAM** | Identity & Access Management: roles and least-privilege policies |

```mermaid
flowchart TD
    App["Stateless Compute (ECS / EC2)"] -->|"Assets & Media"| S3[("S3 Object Storage")]
    App -->|"Fast Cache / Rate Limit"| Cache["ElastiCache Redis"]
    App -->|"ACID Transactions"| RDS[("RDS Multi-AZ Database")]
    App -->|"Logs & Metrics"| CW["CloudWatch + Billing Alerts"]
```

## IAM Roles vs hardcoded Access Keys

Here is one of the easiest ways beginners get hacked on AWS: generating an IAM user `AccessKey + SecretKey` (`AKIA...`), pasting it into `application.properties` or a GitHub repo, and waking up to a `$20,000` Bitcoin-mining EC2 bill!

**Never put static AWS access keys inside code or config files!** Instead:
1. Create an **IAM Role** (for example, `order-service-task-role`) granted **least privilege**—allowing *only* `s3:PutObject` and `s3:GetObject` on `arn:aws:s3:::myshop-media-prod/uploads/*` (not `s3:*` on every bucket!).
2. Attach that **IAM Role** directly to your EC2 instance, ECS task, or EKS pod ServiceAccount.
3. AWS automatically rotates short-lived temporary credentials behind the scenes inside the container environment—your Java code never sees a permanent key!

```mermaid
flowchart TD
    Pod["Spring Boot Container (with attached IAM Role)"] -->|"1. AWS SDK fetches temporary creds automatically"| Meta["AWS Metadata / STS Endpoint"]
    Pod -->|"2. Allowed: PutObject on uploads/* ONLY"| S3[("S3 Bucket")]
    Pod -.->|"3. Denied: DeleteBucket or read other accounts"| Block["403 AccessDenied (Least Privilege)"]
```

## Spring Boot connection

In Spring Boot using the official **AWS SDK v2** (or Spring Cloud AWS), let `DefaultCredentialsProvider` resolve credentials automatically so the **same code** works seamlessly with IAM Roles in AWS and local developer CLI/env profiles on your laptop:

```java
@Configuration
public class AwsClientsConfig {

    @Bean
    public S3Presigner s3Presigner(@Value("${aws.region:ap-south-1}") String region) {
        // DefaultCredentialsProvider uses the attached IAM Role automatically on EC2/ECS/EKS,
        // with ZERO access keys stored in application.yml or Git!
        return S3Presigner.builder()
            .region(Region.of(region))
            .credentialsProvider(DefaultCredentialsProvider.create())
            .build();
    }
}
```

```yaml
# application-prod.yml (note: ZERO AWS access keys or secret keys anywhere!)
aws:
  region: ap-south-1
spring:
  datasource:
    url: jdbc:mysql://${RDS_ENDPOINT}:3306/shop
    username: ${DB_USER}
    password: ${DB_PASSWORD}   # Injected at runtime from AWS Secrets Manager!
```

Line by line:
- `DefaultCredentialsProvider.create()` checks environment variables, local dev `~/.aws/credentials`, ECS container credentials, and EC2 IMDSv2 IAM role tokens in order—meaning production code relies 100% on temporary IAM role credentials without touching static secrets.
- `${RDS_ENDPOINT}` and `${DB_PASSWORD}` come from environment/Secrets Manager runtime injection, keeping production database endpoints and passwords completely out of Git and Docker images.

*(Check your project's AWS SDK v2 BOM version in `pom.xml` before locking dependency artifacts.)*

## Real-world example

Running a production Spring Boot storefront across **two Availability Zones** in `ap-south-1` (`ALB` across AZ-A/AZ-B -> `ECS` containers across AZ-A/AZ-B -> `RDS Multi-AZ` Primary in AZ-A with synchronous Standby in AZ-B -> `ElastiCache` across AZ-A/AZ-B -> `S3 + CloudFront`): if an unexpected electrical fault takes all of AZ-A offline, ALB stops routing to AZ-A health-checked instances within seconds, and RDS fails DNS over cleanly to the AZ-B Standby (`~60s` automatic promotion)—keeping customer shopping online while also triggering a configured **AWS Budget Alert** if traffic bursts trigger unexpectedly high autoscaling bills!

## Trade-offs

| Aspect | Impact |
| :--- | :--- |
| Advantages | Instant global Regions & Multi-AZ resilience; managed RDS/ElastiCache/S3 offload patching & replication; pay-as-you-go elastic scaling |
| Disadvantages | Unmonitored NAT/egress/idle instances create surprise monthly bills; vendor-specific lock-in if leaning heavily on proprietary services (SQS/DynamoDB vs standard Kafka/Postgres) |
| Alternatives | Managed PaaS like Vercel / Render / Railway (dramatically faster setup for solo devs and startups); GCP / Azure equivalents (Cloud Run, GKE, Cloud SQL, GCS); Self-managed VMs/bare-metal (predictable flat cost at extreme steady scale, high ops team cost) |
| When to choose | Use AWS (or GCP/Azure) when you need fine-grained VPC security, Multi-AZ reliability, S3+CloudFront media scale, or compliance control |

## Confusion trap

### Mistake 1: Assuming "Managed RDS" means zero configuration or backup responsibility
**Wrong idea:** "Amazon RDS is a managed database, so failover, encryption, and backup restores work automatically with zero work from us."
**Correct idea:** Unless you explicitly enable **Multi-AZ**, pick private subnets, configure automated snapshot retention, and **actually test restoring a backup snapshot**, a single-AZ RDS crash still takes your app down and misconfigured restores fail during emergencies!

### Mistake 2: Putting AWS Access Keys in `application.properties` or Dockerfiles
**Wrong idea:** "We will paste `aws.accessKeyId=...` into `application-prod.yml` inside our private Git repo."
**Correct idea:** Static IAM access keys never expire automatically and leak easily via build logs or compromised containers. Always attach an **IAM Role** with least-privilege permissions directly to your compute resource!

### Mistake 3: Skipping Billing / Budget Alerts when learning or auto-scaling
**Wrong idea:** "Free tier / small instances cost next to nothing, so billing alerts can wait."
**Correct idea:** One infinite retry loop into S3/Lambda, an accidental NAT Gateway data storm, or forgotten GPU/RDS instances can rack up thousands of dollars over a weekend! Set **AWS Budgets email/SMS alerts** at low thresholds (`$10`, `$50`, `$100`) on Day 1.

## Interview tip

Explain **architectural roles first**, *then* map to AWS names cleanly:
> I isolate the system inside a **VPC** split into public subnets (holding only the CDN/Application Load Balancer) and private subnets (holding stateless app containers, managed SQL, and Redis) spread across **at least two Availability Zones** so losing an entire data center never kills the app. Compute authenticates to Object Storage (`S3`) and Secrets Manager strictly via least-privilege **IAM Roles**—never hardcoded access keys—while CloudWatch monitors Golden Signals and budget alarms catch runaway spending.

Follow-up question to expect:
- *"What happens if the primary RDS zone loses power completely?"* With **RDS Multi-AZ**, a synchronous standby in Zone B holds identical committed data and promotes automatically via DNS update in ~60 seconds.

## Key takeaways

1. An **AWS Region** groups multiple physically isolated **Availability Zones (AZs)** (`< 2 ms` apart) so deploying across 2+ AZs survives entire data-center faults.
2. Wrap infrastructure inside a **VPC**: put Load Balancers (`ALB`) in public subnets, and keep app servers, `RDS`, and `ElastiCache` locked inside **private subnets**.
3. Core AWS mapping: `EC2/ECS/EKS` (compute), `ALB` (load balancer), `S3` (object storage), `CloudFront` (CDN), `RDS` (managed SQL), `ElastiCache` (managed Redis), `CloudWatch` (monitoring), `IAM` (permissions).
4. **Never commit static AWS Access Keys**—attach least-privilege **IAM Roles** so AWS SDK `DefaultCredentialsProvider` uses rotating temporary credentials automatically.
5. Managed services like RDS still require you to turn on **Multi-AZ**, restrict Security Groups, and periodically test snapshot restores.
6. Set **AWS Billing / Budget Alerts** immediately to catch misconfigured autoscaling or infinite retry cost spikes early.

## Quick check

### What is an Availability Zone (AZ)?
An isolated physical data center (or cluster of data centers) inside an AWS Region with independent power, cooling, and networking, connected by low-latency fiber to sibling AZs so apps deployed across multiple AZs survive building outages.

### Which AWS service stores files and backups as objects?
**Amazon S3** (Simple Storage Service), offering 11-nines durability, bucket namespaces, lifecycle rules, and direct pre-signed URL support.

### Why should Spring Boot apps use an IAM Role instead of access keys in `application.properties`?
IAM Roles issue short-lived rotating credentials automatically inside AWS without storing long-lived secrets in Git, JARs, or config files, following least privilege.

### Why place RDS and ElastiCache inside private VPC subnets?
So databases and caches have zero public IP addresses reachable from the open internet, accepting connections strictly from your application security groups inside the VPC.

### Does using RDS Multi-AZ protect against accidental `DROP TABLE` mistakes?
No! Multi-AZ replicates hardware synchronously for failover—so a `DROP TABLE` replicates immediately to the standby too. Point-in-time automated backups and snapshots (which you must verify restoring!) protect against human mistakes.

### Why set AWS Budget Alerts on Day 1?
Cloud resources bill per usage/hour continuously; misconfigured NAT Gateways, autoscaling loops, or forgotten large instances can create massive surprise invoices before month-end unless alerted immediately.

## Next

Next: **Kubernetes** — AWS gives us VMs (`EC2`), VPCs, managed DBs, and S3; now when our microservices grow to **dozens of Docker containers running across multiple worker nodes**, how does **Kubernetes** automate scheduling, health restarts, rolling zero-downtime updates, and autoscaling?
