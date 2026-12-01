# Test strategy

**SWE302 — Software Testing and Quality Assurance**

## The position this strategy takes

Twenty services cannot be tested uniformly in the time available, and pretending
otherwise produces a suite that is slow, shallow and everywhere at once. So the
effort is allocated by risk, and the services that cannot be allowed to fail
get the deep testing.

An honest statement of what that costs: `asset-registry` and `module-catalogue`
have smoke tests only. If one of them breaks, somebody sees a wrong list and
reports it. That is an acceptable failure. If `enrolment` breaks, 41 students
are enrolled in a 40-seat room and nobody finds out until the lecture.

## Risk tiers

| Tier | Services | What a failure costs | Approach |
|---|---|---|---|
| **1** | enrolment, auth, api-gateway, fault-reporting, work-orders | Data corruption, or the wrong person reading a record | Unit + integration + concurrency + contract. A failure here blocks the build |
| **2** | attendance, notification, library-loans, utilities-metering, analytics, student-profile, media | Wrong information, recoverable | Unit + integration on the paths that matter |
| **3** | asset-registry, module-catalogue, mess, events, feedback, hostel-allocation, config-server, service-registry | Visible and annoying | Smoke tests: it starts, it answers, CRUD works |

## The test types, and what each is for

### Unit

Pure logic with no I/O. Password hashing, token signing and verification, SLA
calculation, state-transition rules.

Fast enough to run on every save, which is the only reason they get run at all.

### Integration

A real service on a real port, called over real HTTP. No mocked request or
response objects.

This is a deliberate correction. The first version of the concurrency test
used a hand-rolled fake `req`/`res` pair; every assertion passed while the
service returned 500 to every actual request. A mock tests the mock. The test
now starts the service and uses `fetch`.

### Concurrency

The headline test, and the one the whole enrolment design exists to pass:

```
200 concurrent claims against 40 seats
  → 40 confirmed · 160 rejected (409) · 0 errors
```

It asserts four things, not one:

1. Exactly 40 succeed.
2. Every other request gets a clean `409 OFFERING_FULL` — not a timeout, not a
   500.
3. `seats_taken` in the store agrees with the number of seats actually issued.
4. Each successful claim belongs to a distinct student.

The fourth matters: a lock that serialises correctly but lets one student take
two seats still passes the first three.

**This test fails intermittently if the lock is removed** — which is precisely
why it exists. The bug is invisible to code review and to any single-threaded
test. Only concurrency finds it.

### Contract

The failure these prevent: `fault-reporting` renames a field, all of its own
tests still pass, and `work-orders` silently stops creating orders. Nothing
throws. Faults are recorded and nobody is sent to fix them.

Each consumer states what it needs from an event; the producer is tested
against that statement. `test/event-contracts.test.js` goes one step further
than shape-checking — it feeds the real published event to the real consumer
and requires that a work order comes out.

### Idempotency

Because the bus delivers at least once, every consumer is tested for
redelivery. Three deliveries of one `fault.reported` must produce one work
order.

## Current state

```
120 tests · 115 passing + 5 PostgreSQL tests (skip without TEST_DATABASE_URL; run in CI)

test/campus-services.test.js        21   hostel, library, mess, events (proposals, approval, limits, reports),
                                         feedback, attendance (90% / 80% with medical report), inbox — who is refused
test/administration.test.js         16   admin review, electives, accounts — 401/403/allowed for each   (Tier 1)
test/auth-and-gateway.test.js       14   security, tokens, passwords, sign-up roles                     (Tier 1)
test/gateway.test.js                11   the edge: auth, public routes, identity, bytes, 404/503, 429  (Tier 1)
test/elective-registration.test.js  10   registration with or without an account, private documents    (Tier 1)
test/work-order-lifecycle.test.js   10   state machine, SLA, idempotency                               (Tier 1)
test/event-contracts.test.js        12   consumer-driven contracts, incl. work-order progress → fault status (out of order, twice)
test/event-bus.test.js               4   the bus retries a failing subscriber; a 4xx is not retried; it gives up
test/postgres-store.test.js          5   persistence against real PostgreSQL: restart, ids, seed-once, 503 on failed write
test/fault-reporting.test.js        13   priority, validation, the student's progress view, ordering, privacy (Tier 1)
test/enrolment-concurrency.test.js   4   the acceptance criterion: 200 claims, 40 seats                (Tier 1)
```

Measured coverage (lines), 2026-11-28:

| Service | Tier | Lines | Target |
|---|---|---|---|
| api-gateway | 1 | 95.5% | 85% ✔ |
| auth | 1 | 97.1% | 85% ✔ |
| enrolment | 1 | 97.6% | 85% ✔ |
| fault-reporting | 1 | 98.5% | 85% ✔ |
| work-orders | 1 | 91.1% | 85% ✔ |
| all files | — | 89.8% | — |

Before this round the gateway had **no test of its own** — the file named
"auth-and-gateway" tested auth and the token functions, never the edge — and
fault-reporting sat at 73%. Both were Tier 1 and below target; both are now
covered.

The suite needs no services running and no database. It starts what it needs
on its own ports and shuts it down afterwards, which is what lets it run in CI
on a clean machine.

## Defects this suite has actually caught

Not a hypothetical list — these were found by writing the tests.

| Defect | Found by | Why it mattered |
|---|---|---|
| `/auth/users` returned **401** to a logged-in student instead of **403** | the role test | A client cannot tell "log in again" from "you may not". The user signs in repeatedly and nothing changes |
| `attendance.below_threshold` republished on every mark, sending a student a dozen identical e-mails | the demo run, then pinned by a test | The publisher was right to republish; the *subscriber* needed to deduplicate |
| The concurrency test passed against a mock while the service 500'd | rewriting it to use real HTTP | The test was testing the mock |
| Public sign-up accepted any `roles` — **anyone could make themselves sysadmin** | `nobody can sign themselves up as an administrator` | Full takeover of the platform from the login page |
| **Any signed-in user could withdraw any other student's elective seat** | `withdrawing a seat promotes…` (intruder → 403) | One malicious student could empty an elective |
| A disabled account's existing token still carried its old powers | `disabling an account also stops the session it already has open` | Disabling a compromised admin did not actually stop them |
| An admin listing registrations saw only their own (none) | the admin end-to-end run | The review screen would have been permanently empty |
| "My reports" showed every student's fault reports | `"My reports" returns only the caller's own faults` | Room numbers and descriptions leaked between students |
| **Ten services checked nobody's role**: any student could publish menus, delete events, read every complaint (anonymous ones included), allocate rooms, return others' books, mark attendance, enter meter readings, and see other students' attendance in analytics | `campus-services.test.js` (every rule tested for who is refused) | Every "staff" control on the new screens would only have been hidden, not enforced |
| `POST /mess` crashed on every call (`items.insert is not a function`): the dishes list shadowed the collection | `mess: publishing a menu works` | No menu could ever be published |
| `GET /mess/wastage` was unreachable: `/mess/:id` was declared first and took "wastage" as an id | `mess: the wastage report is reachable` | The service's headline figure never existed for anyone |
| A student who signed up had no student record, so no lecturer could ever mark them | `user.registered` consumer + contract test | Sign-up students were invisible to attendance |
| Analytics counted a redelivered event twice | idempotent inbox (event id), persisted log | Every figure inflated under at-least-once delivery |
| The gateway decoded responses as text, corrupting PDFs and photos | `binary content passes through the gateway byte for byte` | Every uploaded receipt and report would have been unreadable |
| A student's fault stayed "Reported" until the moment it was fixed: work orders announced only the end of a repair | `the student sees each step of the repair` | The student had no way to tell "nobody has looked" from "someone is on it" |
| **Any signed-in user could mark any fault resolved** (`PATCH /faults/:id` checked nobody) | `only maintenance or staff can change a fault's status by hand` | A student could close their neighbour's report, or every report |
| `GET /faults` without `?mine=true` returned every student's faults to any signed-in user | `students see only their own faults` | "My reports" was private only if the browser asked politely |
| The event bus tried each delivery once: a subscriber restarting at that moment simply lost the event, although the docs promised "at least once" | `a subscriber that fails twice still gets the event` | Every event published during a deployment of a consumer was silently dropped |
| A late work-order event could move a fixed fault back to "in progress" | `a late or repeated work-order event never moves a fault backwards` | The bus guarantees neither order nor single delivery; the view must not depend on either |

## What is deliberately not tested

Stating this is part of the strategy, not an omission.

- **The UI**, beyond a console-error check on each screen. No Selenium or
  Playwright suite: the client is a thin layer over an API that is thoroughly
  tested, and UI tests are the most expensive and most brittle per defect
  found.
- **Third-party software.** No tests that PostgreSQL honours `FOR UPDATE` or
  that RabbitMQ delivers messages. We test our use of them.
- **Load beyond the enrolment burst.** 200 concurrent claims is the real worst
  case for this institution. Testing 10,000 would prove something about a
  system nobody is building.
- **The two Python services' internals**, beyond their contract and their
  health. They are Tier 2, and the events they publish are contract-tested,
  which is the part other services depend on.

## Coverage

Targets, applied per tier rather than as one number across the repository — a
single repository-wide figure can be met entirely by testing the easy services
and would hide exactly what matters.

| Tier | Line coverage target |
|---|---|
| 1 | 85% |
| 2 | 60% |
| 3 | smoke only |

```bash
node --test --experimental-test-coverage test/*.test.js
```

## Continuous integration

`.github/workflows/ci.yml` runs on every push and every pull request: install,
lint, the full suite, and a start-and-health-check of all twenty services. A
red build blocks the merge for Tier 1.
