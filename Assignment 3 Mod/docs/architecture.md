# Architecture

## The decomposition

Twenty services, grouped into five domains. The boundaries follow the way the
College is actually organised, not the database tables — Estates owns faults
and work orders, the Registry owns enrolment and attendance, the Hostel Office
owns allocation. A boundary drawn along a department rarely needs to be
redrawn, because the departments do not merge.

```
Platform          service-registry · config-server · api-gateway · auth · notification
Facilities        fault-reporting · work-orders · asset-registry · utilities-metering
Academic          student-profile · module-catalogue · enrolment · attendance
Campus Life       hostel-allocation · mess · library-loans · events
Cross-cutting     media · analytics · feedback
```

### Why twenty and not five

A smaller decomposition would be easier to operate. Twenty is what the brief
requires, and it is defensible: each one has a single owner department, its
own data, and a reason to be deployed independently. The honest cost is
operational — twenty services need twenty health checks, twenty log streams
and a registry to find each other, which is why five of the twenty exist only
to make the other fifteen manageable.

## The two rules

Everything else follows from these.

**1. No service reads another service's database.** Enforced structurally: in
the Docker profile each service is given credentials for exactly one database
and there is no route to any other. A rule that depends on remembering is a
rule that the first deadline breaks.

**2. No service holds another service's address.** Services announce
themselves to the registry on a 10-second heartbeat and are discovered. An
instance that stops heartbeating is evicted after 40 seconds.

The consequence of rule 1 is that no report can be produced by a join. That is
why `analytics` exists and why it is built from events.

## Synchronous or asynchronous

| | Use | Example |
|---|---|---|
| **HTTP** | The caller needs the answer to continue | "Do I have a seat?" |
| **Event** | The caller only needs to record that something happened | "A fault was reported" |

Fault Reporting publishes `fault.reported` and is finished. It does not know
Work Orders exists. That is what lets Work Orders be redeployed in the middle
of the morning without faults being lost.

### Delivery guarantee

The bus delivers **at least once**: a subscriber that is down or answers 5xx
is retried with growing pauses (0.5 s, 2 s, 8 s, 30 s) before the bus gives up
and logs it (`test/event-bus.test.js`). It cannot promise exactly once — a
consumer that crashes after handling a message but before acknowledging it
will be sent the message again, and there is no way to tell that case from one
where it crashed before handling.

So every consumer is idempotent. In practice that means one of two things:

- A natural key and a check. Work Orders refuses to create a second order for
  a `faultId` it has already seen.
- An idempotency key on the side effect. Notification stores the key with the
  message, so the same alert is never sent twice.

## Event catalogue

| Event | Published by | Consumed by | Payload |
|---|---|---|---|
| `fault.reported` | fault-reporting | work-orders, analytics | faultId, category, block, room, description, priority, reportedBy |
| `fault.photo.uploaded` | fault-reporting, media | — | faultId, photoId |
| `workorder.created` | work-orders | fault-reporting | workOrderId, faultId, priority |
| `workorder.assigned` | work-orders | notification, analytics | workOrderId, faultId, assignee, priority, slaDueAt |
| `workorder.overdue` | work-orders | notification, analytics | workOrderId, assignee, slaDueAt, hoursLate |
| `workorder.resolved` | work-orders | fault-reporting, analytics | workOrderId, faultId, resolutionHours, withinSla |
| `workorder.status.changed` | work-orders | fault-reporting | workOrderId, faultId, status (ASSIGNED|IN_PROGRESS|RESOLVED|CLOSED|CANCELLED), assignee, note |
| `fault.status.changed` | fault-reporting | notification | faultId, status, note, reportedBy, category, block, room |
| `meter.reading.submitted` | utilities-metering | analytics | meterId, block, kind, value, consumption |
| `utility.anomaly` | utilities-metering | notification, analytics | meterId, block, value, baseline, deviationPercent |
| `enrolment.confirmed` | enrolment | notification, analytics | enrolmentId, offeringId, studentId, moduleCode |
| `enrolment.reviewed` | enrolment | notification | enrolmentId, offeringId, studentId, email, decision (APPROVED\|REJECTED), reason |
| `attendance.recorded` | attendance | analytics | studentId, moduleCode, present |
| `attendance.below_threshold` | attendance | notification, analytics, `attendance-alert` | studentId, moduleCode, percentage, threshold (90, or 80 with a medical report) |
| `attendance.medical.reviewed` | attendance | notification, analytics | reportId, studentId, moduleCode (null = all), decision (APPROVED|REJECTED), reason, threshold |
| `campus-event.reviewed` | events | notification | eventId, reviewId, title, decision (APPROVED|REJECTED|REMOVED), reason, organiserId, organiserUsername |
| `library.loan.issued` | library-loans | — | loanId, titleId, borrower, dueAt |
| `library.loan.overdue` | library-loans | notification | loanId, borrower, dueAt, daysLate |
| `media.uploaded` | media | `image-compress` | mediaId, filename, contentType, sizeBytes |
| `feedback.submitted` | feedback | analytics | responseId, surveyId, rating |

Events with no consumer are listed deliberately. An event nobody listens to is
an option that costs nothing to keep and something to recreate later.

The contract tests in `test/event-contracts.test.js` check the real published
payload against what each consumer requires, so renaming a field fails the
build rather than silently breaking a subscriber in production.

## Data stores

**PostgreSQL, one database per service.** Seventeen services own data; each
gets its own database inside one PostgreSQL server, and its own role, which
*owns* that database and is refused `CONNECT` on every other
(`infra/postgres/init-databases.sh`). Verified on the running stack: the
enrolment role reading the auth database gets `permission denied`. The rule
"no service reads another service's database" is enforced by the database,
not by good behaviour.

The registry, config server and gateway hold only ephemeral state — leases
that heartbeats rebuild in seconds, per-minute rate-limit counters — and use
no database.

### How a service uses its database

`src/shared/store.js` is a write-through cache:

- On start the service loads its own tables into memory, so reads are fast and
  synchronous. Each service's data is small (hundreds to low thousands of rows).
- Every insert, update and delete is applied in memory **and** queued as SQL,
  in order.
- The service template holds every HTTP response until those writes are
  committed. A request is acknowledged only once its data is durable; if the
  database is down the caller gets **503**, never a "201 Created" for
  something that was not saved (`test/postgres-store.test.js`).
- Each collection is a table `(id text PRIMARY KEY, doc jsonb)`. Documents
  stay documents: a fault report whose fields vary by category is as natural
  in JSONB as in a document database, without a second database engine to run.
- Seeding happens only on an empty database, so a restart never duplicates
  reference data; ID counters are stored too, so IDs continue after a restart.

The Python services use the same pattern (`services-python/common/store.py`).
Analytics stores the events it receives — once each, keyed by event id, so a
redelivery is ignored — and rebuilds its figures by replaying them on start.

### What changed from the proposal, and why

The proposal planned MongoDB for three services, TimescaleDB for metering,
Redis for rate limits and MinIO for files. None of those drivers was ever
wired in; the code silently kept everything in memory, which a deployment
would have discovered as total data loss on the first restart. The
deployable system uses one engine, PostgreSQL, because:

- JSONB covers the document-shaped data the Mongo choice was for;
- metering's volumes (a few readings per meter per day) need no hypertables;
- rate-limit windows are worth nothing after a minute, so losing them on a
  gateway restart is correct behaviour, not a defect;
- files are capped at 2 MB and stored with their metadata, which the College
  can back up with one `pg_dump`.

One engine is one thing for the College to run, back up and secure. Database
*per service* — the property that matters — is kept in full.

### Concurrency

The seat-limit critical section is serialised in process by `atomic()`
(ADR 0004), and each service runs as one instance. Running several replicas of
enrolment would need the lock moved into the database (`SELECT ... FOR
UPDATE` on the offering row); that is the documented next step, not
something the current deployment needs.

## The gateway

The single entrance, and the only service published to the campus network.

1. **Authenticate.** The JWT is verified here. An invalid, expired or tampered
   token is refused at the edge and never reaches a service — so no downstream
   service parses a JWT or knows what a signing key is.
2. **Rate-limit.** 300 requests per minute per caller.
3. **Discover.** The target address comes from the registry, never from
   configuration.
4. **Forward**, adding `x-user-id`, `x-user-roles` and `x-request-id`.

The correlation id is what makes twenty services debuggable: one id follows a
request through the gateway, the service, the event it publishes and every
consumer that handles it.

## Security

- Passwords are PBKDF2 with a per-password salt and 120,000 iterations. A
  per-password salt means two users with the same password do not share a
  hash.
- Tokens are HS256, signed and verified with a constant-time comparison.
- Authorisation is role-based and checked by the service that owns the data,
  not only at the gateway — a gateway check alone would be bypassed by
  anything that reached a service directly.
- **401 and 403 are not interchangeable.** 401 means "I do not know who you
  are"; 403 means "I know, and you may not". Conflating them sends a user back
  to the login screen to solve a permission problem.

## Deployment

```
                      campus network
                            │
                      [ api-gateway :8080 ]          ← the only published port
                            │                          (internal Docker network below)
        ┌───────────────────┼──────────────────────────┐
   [ service-registry ]  [ config-server ]   [ 17 data-owning services ]
     discovery + event bus                          │
                                    [ PostgreSQL: 17 databases, 17 roles ]
```

One image for all eighteen Node services, selected by a `SERVICE` environment
variable; a second image for the two Python services. Eighteen Dockerfiles
would be eighteen files to keep in step for no benefit.

## What was rejected

- **Kubernetes.** The College runs a small number of machines and has no
  platform team. Docker Compose is operable by the people who will inherit it.
- **A managed cloud FaaS as the primary target.** There is no institutional
  cloud account. OpenFaaS runs on the same hardware; the handlers are plain
  `handle(event)` exports so the same files run on Lambda unchanged.
- **A shared database with a schema per service.** It looks like separation
  and is not: one connection string reaches everything, and the first
  cross-schema join goes in under deadline pressure.
- **gRPC between services.** Faster, and it would have cost a build step, a
  schema registry and a week of the team's remaining time.
