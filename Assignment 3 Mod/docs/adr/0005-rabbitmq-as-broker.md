# 0005 — RabbitMQ as the broker

**Status:** Superseded in the deployed system (see the note at the end)
**Date:** November 2026

## Context

Services need to publish facts without knowing who is listening. Fault
Reporting publishes `fault.reported` and must not know that Work Orders
exists — that ignorance is what lets Work Orders be redeployed without faults
being lost.

## Options considered

### A. Direct HTTP calls between services — *rejected*

`fault-reporting` calls `work-orders` directly. Simple, and it couples them:
if Work Orders is down, reporting a fault fails, and the student is told the
system is broken when in fact their report could have been recorded perfectly
well. Adding a second consumer later means changing the publisher.

### B. Apache Kafka — *rejected*

Built for very high throughput with long message retention and replay. CST
generates a few thousand events a day. Kafka would bring ZooKeeper or KRaft,
partition and consumer-group management, and an operational burden the College
has nobody to carry. Choosing it here would be choosing a tool for a scale
that does not exist.

### C. Redis pub/sub — *rejected*

Already in the stack for rate limits, so it is free. But a subscriber that is
down when a message is published never receives it — fire-and-forget with no
durability. A notification that vanishes because a service was restarting is
exactly the failure this platform is supposed to eliminate.

### D. RabbitMQ — **chosen**

## Decision

RabbitMQ with a topic exchange, in the Docker profile.

- **Durable queues.** A message for a service that is down waits in its queue
  and is delivered when it comes back.
- **Topic routing.** `fault.*` reaches everything interested in faults;
  `workorder.resolved` reaches only what asked for it. A new consumer binds a
  new queue and the publisher is untouched.
- **Acknowledgements.** A message is removed only once the consumer confirms
  it handled it. A consumer that crashes mid-handling gets it again.
- **A management UI** on :15672, which is genuinely useful in a demonstration:
  a real exchange, real queues, and messages visibly moving.
- Right-sized. It runs in a container on the same machine and a small team can
  operate it.

### The local profile

The HTTP fan-out on the service registry stands in for RabbitMQ when
`EVENT_TRANSPORT=http`. It gives the same publish/subscribe API with no broker
installed, which is what lets the demonstration run on a laptop in four
seconds. It is not durable and is not claimed to be.

## Consequences

**Good**
- A publisher never knows its consumers. Adding one changes nothing upstream.
- A service can be down during a deployment without events being lost.
- One broker to operate, with a UI.

**Bad, and accepted**
- **At-least-once, not exactly-once.** A consumer that crashes after handling
  but before acknowledging will be sent the message again, and nothing can
  distinguish that from a crash before handling. Every consumer is therefore
  idempotent, and this is tested.
- A component that can fail. `publish()` never throws — a broker problem
  degrades the system rather than failing the student's request.
- Eventual consistency between domains, which is correct for a report and
  would not be for a seat count. Seat counts are synchronous and transactional
  for exactly that reason.


---

## Note, 2026-11-28 — what the deployment actually uses

The RabbitMQ transport was never completed: the publisher existed, but no
service consumed from RabbitMQ, the client library was not installed, and the
two Python services publish over HTTP. Running it would have delivered no
events at all.

The deployed system uses the registry's HTTP event bus for every service,
Node and Python alike. It provides the property this ADR was written for —
publishers do not know their consumers — with at-least-once delivery, and
every consumer is idempotent (tested). A subscriber that is down or failing
is retried four times over about 40 seconds (2026-12-01; before that it was
tried once). What it does not provide is durable queuing through a long
outage; events published during an outage longer than the retries are not
replayed. Completing the RabbitMQ
consumer side is the upgrade path if that becomes a requirement.
