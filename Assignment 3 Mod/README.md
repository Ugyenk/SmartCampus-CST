# SmartCampus CST

A campus management platform for the College of Science and Technology, Royal
University of Bhutan, built as twenty microservices.

Submitted for **SWE302** (Software Testing and Quality Assurance), **WEB303**
(Microservices and Serverless Applications) and **SWE303** (Software Project
Management).

---

## The problem

Five processes at CST produce no usable record:

| Today | Consequence |
|---|---|
| Elective registration is done in person, by queue, on paper | A whole morning lost; no record of who applied first |
| Attendance is marked on paper | A student learns they are below 90% (80% with a medical report) when it is too late to fix |
| Faults are reported verbally | No record of when it was reported, so nobody can say how long repairs take |
| Meters are read into a logbook | Nobody can say which block consumes most, or notice a leak |
| Hostel allocation is decided by the counsellor | The criteria are not visible to the students they affect |

None of these are hard problems in isolation. The thing the College actually
cannot do is **measure its own service delivery** — and that is what this
platform is for.

## Running it

Two profiles. Both run all twenty services.

### Local — no Docker, no databases

```bash
npm install
npm start                 # 18 Node services in one process
npm run start:python      # the 2 Python services (separate terminal)
npm run health            # should print 20 of 20 services healthy
npm run seed              # loads a body of realistic activity
npm run demo              # the narrated end-to-end demonstration
```

Then open **http://127.0.0.1:8080**.

Stores are in memory and the event bus is an HTTP fan-out on the registry.
This is what the demonstration runs on: it starts in about four seconds on a
laptop and needs nothing installed beyond Node 20+ and Python 3.11+.

### Docker — the real configuration

```bash
cd infra && docker compose up -d
docker compose ps         # 20 services + Postgres, Mongo, Timescale, RabbitMQ, Redis, MinIO
```

PostgreSQL, MongoDB and TimescaleDB with a database per service, RabbitMQ as
the broker, Redis for rate limits, MinIO for files. Needs a Docker daemon and
about 6 GB of RAM.

The same code runs in both. `STORE_MODE` and `EVENT_TRANSPORT` decide which.

### The tests

```bash
npm test                  # 32 tests, no services need to be running
```

They start the services they need on their own ports and shut them down
afterwards.

---

## The twenty services

| # | Service | Domain | Language | Store | Why |
|---|---|---|---|---|---|
| 1 | service-registry | Platform | Node | memory | Discovery and the event bus. Leases are ephemeral by definition |
| 2 | config-server | Platform | Node | memory | Configuration out of the images |
| 3 | api-gateway | Platform | Node | Redis | The single entrance; authenticates and rate-limits at the edge |
| 4 | auth | Platform | Node | Postgres | Accounts, JWT, roles |
| 5 | notification | Platform | Node | Postgres | The only service that talks to the outside world |
| 6 | fault-reporting | Facilities | Node | **Mongo** | An electrical fault and a plumbing fault carry different fields |
| 7 | work-orders | Facilities | Node | Postgres | A state machine with an SLA; needs transactions |
| 8 | asset-registry | Facilities | Node | Postgres | What exists, where, and its warranty |
| 9 | utilities-metering | Facilities | **Python** | **TimescaleDB** | Append-only readings queried by time range |
| 10 | media | Cross-cutting | Node | Mongo + MinIO | Files; metadata varies by type |
| 11 | student-profile | Academic | Node | Postgres | The student record |
| 12 | module-catalogue | Academic | Node | Postgres | Modules, credits, prerequisites |
| 13 | enrolment | Academic | Node | Postgres | **Row locking is the whole point** — see below |
| 14 | attendance | Academic | Node | Postgres | Every mark stored, so the percentage is known continuously |
| 15 | hostel-allocation | Campus Life | Node | Postgres | Rooms against published criteria |
| 16 | mess | Campus Life | Node | Postgres | Menus, headcount, wastage |
| 17 | library-loans | Campus Life | Node | Postgres | The same seat-limit problem as enrolment, same solution |
| 18 | events | Campus Life | Node | Postgres | Campus events with capacity |
| 19 | analytics | Cross-cutting | **Python** | Postgres | Builds a read model from events; owns no source data |
| 20 | feedback | Cross-cutting | Node | **Mongo** | A varying question set per survey |

**Three languages, chosen per workload, and deliberately only three.** Node for
I/O-bound request handling, Python where the work is data and statistics. A
fourth would cost more in toolchains and review capacity than it would buy.

## The part that matters most

About 200 students want a 40-seat elective, within the same few minutes. The
naive implementation fails silently:

```js
const taken = await countEnrolments(offeringId);   // two requests both read 39
if (taken < capacity) await insertEnrolment(...);  // both insert   -> 41 students
```

Nothing throws. Nothing appears in the logs. There are 41 students in a
40-seat room, and the first anyone knows of it is in the lecture hall.

The fix is to make read-check-write one indivisible step. In Postgres:

```sql
BEGIN;
SELECT seats_taken FROM offering WHERE id = $1 FOR UPDATE;  -- row lock
INSERT INTO enrolment ...;
UPDATE offering SET seats_taken = seats_taken + 1 WHERE id = $1;
COMMIT;
```

The local profile gets the same guarantee from `collection.atomic()`. Either
way the rule holds: **the count is never read outside the lock.**

The acceptance test fires 200 concurrent claims at one 40-seat offering:

```
40 confirmed · 160 rejected (409) · 0 errors
```

Remove the lock and that first number stops being 40 — intermittently, which
is why this is a test and not a code review item.

## How a request travels

```
browser ──► api-gateway ──► service-registry   "where is enrolment?"
                │
                ├── validates the JWT (an invalid token never reaches a service)
                ├── applies the rate limit
                └──► enrolment ──► its own database
                          │
                          └── publishes enrolment.confirmed ──► bus
                                                                 ├──► notification
                                                                 └──► analytics
```

No service holds another service's address, and no service reads another
service's database. The two rules are what make the twenty independent rather
than a distributed monolith.

## Synchronous or asynchronous

The distinction the whole design rests on:

- **Synchronous HTTP** when the caller needs the answer to continue. "Do I
  have a seat?" cannot be answered later.
- **Asynchronous events** when the caller needs only to record that something
  happened. Fault Reporting publishes `fault.reported` and is finished — it
  does not call Work Orders, so a fault is still recorded while Work Orders is
  down or being redeployed.

Every consumer is idempotent, because the bus guarantees **at least once**,
never exactly once. Redelivering `fault.reported` three times produces one
work order, and there is a test that proves it.

## Serverless

Four jobs run as functions rather than services — see [`functions/`](functions/):

| Function | Trigger | Why not a service |
|---|---|---|
| `overdue-sweep` | cron, hourly | Runs for a second, then idle for an hour |
| `image-compress` | `media.uploaded` | Bursty and CPU-bound; scales to zero |
| `attendance-alert` | `attendance.below_threshold` | Rare and tiny; keeps attendance out of the e-mail business |
| `weekly-digest` | cron, Monday 06:00 | Once a week, read-only |

```bash
npm run fn overdue-sweep
npm run fn weekly-digest '{"dryRun":true}'
```

## Documentation

- [`docs/architecture.md`](docs/architecture.md) — the services, the event catalogue, the data stores
- [`docs/testing.md`](docs/testing.md) — the test strategy, risk tiers and what is deliberately not tested
- [`docs/project-management.md`](docs/project-management.md) — the plan, the WBS and what actually happened
- [`docs/adr/`](docs/adr/) — the decisions, with the alternatives that were rejected and why

## A note on data

**No real student or staff data is used anywhere in this project.** Every
record in every seed and fixture is synthetic. The student numbers follow the
College's format and belong to nobody.
