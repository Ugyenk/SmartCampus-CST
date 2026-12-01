# Project management

**SWE303 — Software Project Management**

## Method

**Scrum, adapted honestly.** A four-person team with no product owner and no
dedicated scrum master cannot run Scrum as written, and pretending otherwise
produces ceremony without benefit. What was kept and what was dropped:

| Kept | Why |
|---|---|
| Sprints with a goal | A week with a stated goal is a week you can assess |
| A prioritised backlog | Twenty services need an order; the order is by risk |
| Daily standup (10 minutes) | Four people working in parallel on services that call each other |
| Sprint review against a demo | "Done" means demonstrable, not "pushed" |
| Retrospective | Two of the three schedule slips below were caught this way |

| Dropped | Why |
|---|---|
| Story-point estimation after sprint 1 | The estimates were not predictive. Counting finished services was |
| A separate product owner role | Four students; the role would have been ceremonial |
| Sprint commitment as a contract | The schedule moved twice for reasons outside the team |

## Team and ownership

Every service has exactly one owner. Code review is by a different member —
nobody merges their own work on a Tier 1 service.

| Member | Domain | Services |
|---|---|---|
| Ugyen | Platform | service-registry, config-server, api-gateway, auth, notification |
| Thinley | Facilities | fault-reporting, work-orders, asset-registry, utilities-metering, media |
| Karma | Academic | student-profile, module-catalogue, enrolment, attendance |
| Tashi | Campus Life + cross-cutting | hostel-allocation, mess, library-loans, events, analytics, feedback |

Ownership is by **department**, matching the architecture. A person who owns
Facilities owns the fault flow end to end — the service, its events, its
tests — rather than owning "all the databases" or "all the tests" across
everything. That is what keeps a change to the fault category list a
one-person job.

## Work breakdown

```
SmartCampus CST
├── 1  Platform foundation            (Ugyen)
│   ├── 1.1 service template, logging, error shape      ← blocks everything
│   ├── 1.2 service registry + event bus                ← blocks all messaging
│   ├── 1.3 API gateway + JWT + rate limiting
│   └── 1.4 auth, notification, config server
├── 2  Facilities                     (Thinley)
│   ├── 2.1 fault reporting + event publication
│   ├── 2.2 work orders: state machine, SLA, idempotent consumer
│   ├── 2.3 asset registry
│   └── 2.4 utilities metering (Python) + anomaly detection
├── 3  Academic                       (Karma)
│   ├── 3.1 student profile, module catalogue
│   ├── 3.2 enrolment + seat-limit concurrency          ← highest risk
│   └── 3.3 attendance + threshold events
├── 4  Campus Life                    (Tashi)
│   ├── 4.1 hostel allocation, mess, library loans, events
│   └── 4.2 analytics (Python) read model
├── 5  Serverless                     (shared)
├── 6  Testing                        (shared, owner-reviewed)
├── 7  Web client                     (Ugyen)
└── 8  Documentation and deployment   (shared)
```

### Critical path

```
1.1 service template
  └─► 1.2 registry + bus
        └─► 2.1 fault reporting ──► 2.2 work orders ──► 4.2 analytics
        └─► 3.2 enrolment ────────► acceptance test
```

`1.1` and `1.2` block everything. They were built first and by one person, in
one sitting, before any domain work started — twenty services each inventing
their own health endpoint and error shape would have been twenty
inconsistencies to reconcile later.

`3.2 enrolment` is on the critical path not because it is large but because it
is the **highest-risk item in the project**. It was scheduled early for that
reason: an unsolved concurrency problem discovered in the last two days would
have been unrecoverable.

## Risk register

| # | Risk | L | I | Response | Outcome |
|---|---|---|---|---|---|
| R1 | The seat limit fails under concurrent load | H | H | Build it first; prove it with a 200-request acceptance test | **Closed.** 40/160/0, consistently |
| R2 | Twenty services cannot be finished in the time | H | H | One service template, reused; six near-identical CRUD services generated from it | **Closed.** 20 of 20 running |
| R3 | The schedule slips | H | M | Keep the service count fixed; flex depth, not scope | **Occurred twice.** See below |
| R4 | No Docker daemon on a team laptop | M | H | Two profiles — in-memory and single-process for development, Docker for the real configuration | **Closed.** `npm start` runs all twenty |
| R5 | Events are delivered twice and duplicate work | M | H | Every consumer idempotent; tested explicitly | **Closed.** Caught a real duplicate-e-mail defect |
| R6 | A cross-language inconsistency | M | M | Same health shape, same registration protocol for Python and Node | **Occurred.** The Python services had no registry heartbeat and vanished when the registry restarted. Fixed |
| R7 | Panel questions go to fundamentals rather than the build | H | M | Rehearse the fundamentals; keep every design decision in an ADR with its rejected alternatives | Open — mitigated by `docs/adr/` |

### R3: what actually happened

The project slipped twice, both times for reasons outside the team's control,
and the final build window was one week rather than four.

The response was deliberate and is worth defending: **the service count was
never reduced.** Twenty services is a fixed requirement, so the variable had
to be depth. What that meant in practice:

- Five services carry full domain logic, full tests and documented decisions.
- Six are generated from a shared template with real but simple CRUD.
- Tier 3 services have smoke tests rather than suites — stated in the test
  strategy as a decision, not discovered as a gap.
- Java/Spring Boot was dropped from the implementation and recorded in ADR
  0003 rather than quietly abandoned.

The alternative — fifteen deep services and a missing requirement — would have
failed the brief outright.

## What was delivered

| | |
|---|---|
| Services running and healthy | **20 of 20** |
| Languages | 2 implemented (Node, Python), 1 documented |
| Serverless functions | 4, all invocable and verified |
| Tests | **120** (115 run locally, 5 PostgreSQL tests in CI), all passing; Tier 1 services 91–98% line coverage |
| Acceptance criterion | 200 concurrent claims → 40 confirmed, 160 rejected, 0 errors |
| Defects found by the suite | 9, including a self-service sysadmin hole and seat withdrawal by anyone (see `docs/testing.md`) |
| Administration | Admin console: review registrations, manage electives, manage accounts |
| Documentation | README, architecture, test strategy, 7 ADRs, this document |
| Deployment | Single-process profile and a full Docker Compose stack |

## Change control

Change requests raised by the client after the first build, how each was
assessed, and what it cost. Each was accepted only once its effect on the
twenty-service requirement, the security model and the test suite was known.

| CR | Date | Request | Impact assessed | Outcome |
|---|---|---|---|---|
| CR-01 | 2026-11-20 | Platform will not start on the presentation laptop | Port 8080 held by another program; the documented `PORT_OFFSET` fix had never been implemented | Implemented `PORT_OFFSET`; fixed two Windows-only bugs (web client 404, health-check crash) |
| CR-02 | 2026-11-20 | Use the College's ten real hostels, with girls' and boys' blocks | Hostel names appeared in four services and the seed | Done; one list, gender rule enforced by allocation |
| CR-03 | 2026-11-20 | Replace the sample electives with the ten departments | Elective IDs were used by the demo and three test files | Done; shared reference list in `src/shared/electives.js` |
| CR-04 | 2026-11-20 | Elective registration must collect personal details, payment and a drug test report | **Sensitive personal and health data** — needed access control, not just a form | Done with private documents (owner + staff only) and server-side validation |
| CR-05 | 2026-11-20 | Sign-in page as the homepage; sign-in and sign-up as one page | Adding public sign-up exposed an existing hole: anyone could register as sysadmin | Hole closed **before** the page shipped; then done |
| CR-06 | 2026-11-20 | Registration for electives without an account | Public uploads become possible; abuse risk | Done; anonymous uploads limited to private documents, staff-only readable; rate limit applies |
| CR-07 | 2026-11-28 | An admin who can update and validate everything | Changes other people's records — highest-risk feature added | Admin console; every endpoint tested for no identity (401), student (403) and staff |
| CR-08 | 2026-11-28 | Make the app fully functional and ready for deployment | Investigation found **no data was ever saved** (the Postgres/Mongo stores were stubs) and the Docker profile could not have run (5 separate defects) | Real PostgreSQL, one database per service, durable-before-acknowledged writes; production Compose verified end to end including a full restart |
| CR-09 | 2026-12-01 | Screens for every service; keep all 20; Platform tab admin-only | Ten services had **no role checks at all** — new staff screens over them would have been cosmetic. Two crashes found (mess POST, unreachable wastage) | Role checks in every service first, then 7 new screens; 26-step browser test across 5 roles |
| CR-10 | 2026-12-01 | Students may create events (e.g. a friendly match) | Opening publishing to every student invites spam and abuse; menus must stay official | Students **propose**, staff approve; an edit after approval is checked again; limits (3 waiting, 1–50 places, future dates); anyone can report; nothing is erased. Menus stay staff-only |
| CR-11 | 2026-12-01 | Attendance requirement is 90%, or 80% with a medical report | A medical report is **health data**; who decides, and who may see it? Three services and the analytics read model each held their own "75" | Student uploads the report privately; only the administration accepts it; lecturers see the outcome, not the document. One rule, applied by attendance and rebuilt by analytics from `attendance.medical.reviewed` |
| CR-12 | 2026-12-01 | Students should see the status of their fault reports | Investigation found the status **never moved** between "Reported" and "Resolved", and that any user could change a fault's status | Work orders now announce every step; the fault follows them (order-tolerant, idempotent) and the student is messaged at each step. The status change was locked to maintenance/staff |

**What the change log shows.** Seven of twelve requests (CR-04, CR-05, CR-08 to CR-12) carried
risk the client did not ask about and could not have seen: health data, and a
privilege-escalation hole revealed by an innocent-looking UI change. Assessing
each request against the security model *before* building it is what caught
both. The twenty-service count was never touched; every change was absorbed
as depth inside existing services.

## Lessons

**What worked**

- *Building the riskiest thing first.* Enrolment was solved and proven in the
  first days. Every later slip was survivable because the one unsurvivable
  problem was already closed.
- *One service template.* Twenty services in a week was only possible because
  the health endpoint, error shape, logging, registration and event
  subscription were written once.
- *Owning by department.* Four people worked in parallel for a week with
  almost no merge conflicts, because the boundaries in the code matched the
  boundaries in the team.

**What did not**

- *Story points.* Sprint 1 estimates bore no relation to the time taken.
  Counting finished, demonstrable services was the only honest measure, and
  the team switched to it.
- *Assuming the Python services matched the Node ones.* They did not, and the
  gap only surfaced when the registry was restarted. Cross-language
  consistency has to be verified, not assumed.
- *Testing against a mock.* The first concurrency test passed against a
  hand-rolled fake request object while the service returned 500 to every real
  call. It was testing the mock. Rewritten to use real HTTP against a real
  service — and that is now the rule for every integration test here.
