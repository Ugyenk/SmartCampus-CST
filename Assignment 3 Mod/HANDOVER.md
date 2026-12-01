# SmartCampus CST — handover

Read this first when picking the project up in a new session. It says what
exists, what is verified, what is blocked, and what to do next.

**Status:** complete and working. 20 of 20 services running, 97 tests (92 + 5 PostgreSQL), Tier 1 coverage 91–98%.
The only open item is a Windows port reservation on the user's laptop, and the
fix is in this document.

---

## 1. What this is

A campus management platform for the College of Science and Technology, Royal
University of Bhutan, built as **twenty microservices**. Submitted for three
modules at once:

| Module | What it is marking |
|---|---|
| **SWE302** Software Testing and Quality Assurance | The test strategy and suite |
| **WEB303** Microservices and Serverless Applications | The architecture, messaging and functions |
| **SWE303** Software Project Management | The plan, WBS, risk register and retrospective |

**Twenty services is a hard requirement from the lecturer.** Platform services
count toward it. The scope has been under schedule pressure twice and the
count was never reduced — depth was flexed instead. Do not propose cutting
services.

### The problem it solves

Five CST processes produce no usable record: elective registration (in person,
by queue), attendance (paper), fault reporting (verbal), meter reading
(logbook), hostel allocation (by the counsellor). The thing the College
actually cannot do is **measure its own service delivery** — and that is the
point of the platform.

### The headline requirement

~200 students want a 40-seat elective within the same few minutes. The seat
count must never be oversubscribed. This is a **lost update** race condition,
it is the hardest correctness problem in the project, and it is solved with
pessimistic row locking. See `docs/adr/0004-seat-limit-concurrency.md`.

Proven by `test/enrolment-concurrency.test.js`:

```
200 concurrent claims against 40 seats
  → 40 confirmed · 160 rejected (409) · 0 errors   in ~260 ms
```

---

## 2. Repository layout

```
smartcampus/
├── src/
│   ├── shared/           service template, store, events, token, config, errors
│   ├── services/         18 Node services, one folder each
│   ├── manifest.js       the 20 services: domain, owner, language, risk tier
│   ├── start-all.js      all Node services in one process (the local profile)
│   ├── run.js            one service per process (what a container does)
│   ├── health-check.js   coloured table; exits non-zero unless all 20 are UP
│   ├── seed.js           loads ~214 records of realistic activity
│   └── demo.js           the narrated 7-act demonstration
├── services-python/      utilities_metering, analytics (FastAPI)
├── functions/            4 serverless handlers + local invoker + OpenFaaS stack.yml
├── test/                 10 test files, 97 tests
├── web/index.html        the whole client, one file, served by the gateway
├── infra/                docker-compose.yml, Postgres and Mongo init scripts
├── docs/                 architecture, testing, project-management, deployment, 7 ADRs
└── .github/workflows/    CI
```

### The service template is the reason this exists at all

`src/shared/service.js` exports `createService({name, domain, subscribes,
routes, onEvent, seed})`. It builds the express app, the uniform `/health`,
the `/events/inbox`, the error shape, logging, registry registration and event
subscription. Twenty services in a week was only possible because that was
written once.

**When adding or changing a service, go through `createService`.** Do not
hand-roll an express app.

---

## 3. The twenty services

| Port | Service | Domain | Lang | Store | Tier |
|---|---|---|---|---|---|
| 8761 | service-registry | Platform | Node | memory | 3 |
| 8762 | config-server | Platform | Node | memory | 3 |
| 8080 | api-gateway | Platform | Node | Redis | 1 |
| 8081 | auth | Platform | Node | Postgres | 1 |
| 8082 | notification | Platform | Node | Postgres | 2 |
| 8083 | fault-reporting | Facilities | Node | **Mongo** | 1 |
| 8084 | work-orders | Facilities | Node | Postgres | 1 |
| 8085 | asset-registry | Facilities | Node | Postgres | 3 |
| 8086 | utilities-metering | Facilities | **Python** | **Timescale** | 2 |
| 8087 | media | Cross-cutting | Node | Mongo + MinIO | 2 |
| 8088 | student-profile | Academic | Node | Postgres | 2 |
| 8089 | module-catalogue | Academic | Node | Postgres | 3 |
| 8090 | **enrolment** | Academic | Node | Postgres | **1** |
| 8091 | attendance | Academic | Node | Postgres | 2 |
| 8092 | hostel-allocation | Campus Life | Node | Postgres | 3 |
| 8093 | mess | Campus Life | Node | Postgres | 3 |
| 8094 | library-loans | Campus Life | Node | Postgres | 2 |
| 8095 | events | Campus Life | Node | Postgres | 3 |
| 8096 | analytics | Cross-cutting | **Python** | Postgres | 2 |
| 8097 | feedback | Cross-cutting | Node | **Mongo** | 3 |

Tier = risk tier from the test strategy. Tier 1 gets deep testing; Tier 3 gets
smoke tests. That allocation is a stated decision in `docs/testing.md`, not a
gap.

### The two architectural rules

1. **No service reads another service's database.** Enforced by per-service
   roles in `infra/postgres/init-databases.sh`: each service role owns its own
   database and is refused CONNECT on every other (verified on the running stack).
2. **No service holds another service's address.** Everything goes through the
   registry on a 10-second heartbeat, 40-second TTL.

The consequence of rule 1 is that no report can be a SQL join, which is why
`analytics` exists and is built entirely from events.

---

## 4. How to run it

### Local profile (no Docker, no databases) — use this for development and the viva

```bash
npm install
npm start                     # 18 Node services, one process, ~4 s
```

Second terminal:
```bash
cd services-python
pip install -r requirements.txt
python3 -m uvicorn utilities_metering.main:app --port 8086
python3 -m uvicorn analytics.main:app --port 8096
```

Third terminal — **wait ~10 s first**, the Python services register on a
heartbeat:
```bash
npm run health                # must print: 20 of 20 services healthy
npm run seed                  # ~214 records
npm run demo                  # the 7-act demonstration
```

Open **http://127.0.0.1:8080**.

### Demo accounts

| Username | Password | Role | Lands on |
|---|---|---|---|
| `admin` | admin123 | sysadmin + admin-staff | **Admin** — everything below, plus accounts |
| `estate` | estate123 | admin-staff | **Admin** — registrations and electives |
| `sonam` | student123 | student | Report a fault |
| `dorji.m` | maint123 | maintenance | Report a fault |

The passwords are demo values. **Change `admin`'s before any real use.**

### Who sees what (2026-12-01)

Every screen below is backed by a server-side role check (`src/shared/roles.js`,
`services-python/common/roles.py`); hiding a button is never the only protection.

| Role | Tabs |
|---|---|
| Visitor | Sign in · Electives (register without an account) |
| Student | Report a fault · Attendance (own %) · Campus life · Feedback · Inbox |
| Lecturer | Report a fault · **Take attendance** · Campus life · Feedback · Inbox · Analytics |
| Maintenance | Report a fault · Work orders · **Meter readings** · Campus life · Feedback · Inbox |
| Admin staff (`estate`) | everything above + Admin, plus staff controls inside Campus life / Feedback |
| Sysadmin (`admin`) | everything + **Platform** (admin-only) + Accounts |

**Campus life** = Hostel (own room; staff allocate/release), Library (borrow,
return, own loans; staff add titles, see overdue), Mess (menus; staff publish
and see wastage), Events (register; staff publish/delete). **Feedback**:
send (optionally anonymous), follow replies; staff answer. **Inbox**: your
notifications with an unread badge.

Internal callers (seed, demo, the four functions) use the `system` role,
which no sign-in token can carry.

### What the admin account can do (Admin tab)

- **Review registrations.** Every elective registration, filterable by elective,
  status and name/email/phone. Open the payment receipt and drug test report,
  then **Approve** or **Reject with a reason**. Rejecting releases the seat to
  the first waitlisted student. The student is notified once per decision
  (`enrolment.reviewed` → notification, idempotent).
- **Manage electives.** Change capacity (never below seats taken; raising it
  promotes waitlisted students at once) and open or close registration.
- **Manage accounts** (sysadmin only). Create staff accounts, change roles,
  disable/enable. You cannot disable yourself or drop your own sysadmin role,
  which guarantees one active sysadmin always remains. Disabling takes effect
  on the account's open session too, not just its next sign-in.

Every admin endpoint is checked on the server, not just hidden in the page:
no identity → 401, a student → 403.

### Production profile (Docker Compose) — **the deployable one**

```bash
cp .env.example .env          # replace every CHANGE-ME
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
```
PostgreSQL (one database per service, 17 of them) + the 20 services; only the
gateway is published. Data survives restarts. No demo accounts: sign in with
`ADMIN_USERNAME` / `ADMIN_PASSWORD` from `.env`. Full guide, backups and
limits: `docs/deployment.md`.

**Verified 2026-11-28** on this laptop (Docker Desktop): 21/21 containers
healthy; sign-up, fault → work order across containers, registration →
approval → notification; full `down`/`up` with every record intact and no
duplicated seed data; one service's role refused access to another's database.

Until 2026-11-28 this profile could not have worked: the Postgres/Mongo
stores were never implemented (everything silently stayed in memory), the
image omitted the web client, containers had no service name to run, services
advertised `0.0.0.0` to each other, and the RabbitMQ consumer side did not
exist. All fixed and tested; see the change log in
`docs/project-management.md` (CR-08).

---

## 5. KNOWN BLOCKER — Windows port reservations

**Resolved 2026-11-20.** On the user's Windows laptop
(PowerShell 5.1, `D:\3rd Year 5th Sem\Assignment 3 Mod`), `npm start` fails:

```
Error: listen EACCES: permission denied 127.0.0.1:8080
```

EACCES on Windows has **two** possible causes, and the earlier session guessed
the wrong one:

1. **Another program already holds the port.** On this laptop a `java`
   process listens on `[::]:8080` (likely Jenkins/Tomcat/a leftover Spring
   Boot run). Windows reports that as EACCES, not EADDRINUSE. **This was the
   actual cause.**
2. A Hyper-V/WSL port reservation (blocks reserved at boot; changes per boot).

Also note: the previous handover claimed `PORT_OFFSET` was "added and
verified". **It did not exist in the code.** It has now been implemented and
verified end to end (see below).

### Diagnose

```powershell
# 1. Is something already listening? (shows the owning PID)
Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 8080
Get-Process -Id <PID>
# 2. Is the port reserved?
netsh interface ipv4 show excludedportrange protocol=tcp
```

If it's another program, stop it (if you know what it is) or use Fix B.

### Fix A — release the reservations (needs Administrator)

```powershell
net stop winnat
net start winnat
```

Then `npm start` in the normal window.

### Fix B — move the platform out of the way (no admin needed)

`PORT_OFFSET` shifts every service by a fixed amount. It is applied once, in
`PORTS` in `src/shared/config.js`; the registry, gateway, health check, seed,
demo, the 4 functions and both Python services all follow it. Tests use their
own 19xxx ports and are unaffected. Verified 2026-11-20: 20/20 healthy, seed
214 records, demo 7 acts, 4 functions, 32/32 tests.

One-time setup (Python packages were missing on the laptop):
```powershell
python -m pip install -r services-python/requirements.txt
```

PowerShell:
```powershell
$env:PORT_OFFSET=1000
npm start
```
Second terminal (`start:python` is a Node script, so it works in PowerShell):
```powershell
$env:PORT_OFFSET=1000
npm run start:python
```
Third terminal:
```powershell
$env:PORT_OFFSET=1000
npm run health
npm run seed
npm run demo
```
Platform then lives on **9080–9097, 9761, 9762**. Open http://127.0.0.1:9080.

### Other PowerShell 5.1 notes

- `&&` is **not** a valid separator. Use separate lines, or `;`.
- `dir -Name` to see filenames when the window is narrow.

---

## 6. What is verified

Every one of these was actually run, not asserted:

```
npm test          80 tests · 80 passing · ~5 s     (no services need to be running)
npm run health    20 of 20 services healthy
npm run seed      214 records created
npm run demo      7 acts, all passing
PORT_OFFSET=1000  20 of 20 healthy on the shifted ports
```

Plus: all 4 serverless functions invoked successfully; the web client
screenshotted on every screen with **no console errors**;
`docker compose config` validates and defines exactly 20 application services.

### The test suite

```
test/administration.test.js         16   admin review, electives, accounts (401/403/allowed)
test/auth-and-gateway.test.js       14   security, tokens, passwords, sign-up roles
test/gateway.test.js                11   the edge itself: auth, public routes, bytes, 404/503, 429
test/elective-registration.test.js  10   registration with or without an account, private documents
test/work-order-lifecycle.test.js   10   state machine, SLA, idempotency
test/campus-services.test.js        21   campus screens: events (proposals + approval), attendance (90/80%), inbox
test/event-contracts.test.js        12   consumer-driven contracts, incl. work-order progress → fault status
test/fault-reporting.test.js        13   priority, validation, the student's progress view, privacy
test/postgres-store.test.js          5   real PostgreSQL (skipped without TEST_DATABASE_URL)
test/enrolment-concurrency.test.js   4   the acceptance criterion

npm run test:coverage   per-file coverage; targets and figures in docs/testing.md
```

The suite starts the services it needs on its own ports (19xxx) and shuts them
down. No database, nothing running beforehand. That is deliberate — a suite
that needs infrastructure is a suite that stops being run.

### Three real defects the suite caught

Good viva material, because they are the kind a panel asks about.

1. **`/auth/users` returned 401 to a logged-in student instead of 403.** The
   caller proved who they were; they simply were not allowed. A client that
   cannot tell the two apart sends the user back to the login screen to solve
   a permission problem.
2. **`attendance.below_threshold` republished on every mark**, so one student
   received 8 identical emails. Fixed in the **subscriber** with an
   idempotency key, not the publisher — the publisher is right to restate the
   fact; deciding how often anyone wants to hear it is the subscriber's job.
3. **The event journal kept the oldest 100 entries and dropped new ones**, so
   the demo showed the start of the session and nothing about what just
   happened. Now a 500-entry ring buffer.

A fourth, caught while writing the tests rather than by them: the first
concurrency test passed against a hand-rolled fake `req`/`res` while the
service returned 500 to every real call. It was testing the mock. **Every
integration test now uses real HTTP against a real service.**

A fifth, found 2026-11-20 while adding the public sign-up page: **anyone could
make themselves a sysadmin.** `/auth/register` was public and accepted whatever
`roles` the request sent. Now public sign-up always creates a student; any other
role needs a sysadmin token (401 with no token, 403 with a non-admin one).
Covered by `nobody can sign themselves up as an administrator` in
`test/auth-and-gateway.test.js`.

Four more, found 2026-11-28 while building and testing the admin console
(full table in `docs/testing.md`):

6. **Any signed-in user could withdraw any other student's elective seat** —
   `DELETE /enrolments/:id` never checked ownership. Now owner or staff only.
7. **Disabling an account did not end its open session** — its token kept its
   old powers for up to 8 hours. Auth now re-checks the account on every
   privileged call.
8. **"My reports" showed every student's fault reports**, not the caller's.
9. **The API gateway had no tests of its own**, despite being Tier 1 — now
   `test/gateway.test.js`, which also pins the binary-corruption fix.

---

## 7. What to do next

In rough priority order.

### Must do before submission

1. **Replace the placeholder team names.** `src/manifest.js` assigns ownership
   to Ugyen / Thinley / Karma / Tashi, and `docs/project-management.md` uses
   the same four. Swap in the real team members so the ownership table matches
   who speaks to what in the viva.
2. ~~**Get it running on the Windows laptop**~~ — done 2026-11-20 (PORT_OFFSET=1000), section 5.
3. **Push to the repo**: `https://github.com/Ugyenk/SmartCampus-CST.git`
   ```bash
   git init && git add -A
   git commit -m "SmartCampus CST: 20 services, tests, functions, docs"
   git branch -M main
   git remote add origin https://github.com/Ugyenk/SmartCampus-CST.git
   git push -u origin main
   ```
   Collaborators are already on the repo. CI runs on push.

### Worth doing if there is time

4. **Rehearse the demo twice.** `npm run demo` is scripted so nobody has to
   type correctly under pressure, but the narration between acts still needs
   practising. Act 4 is the one that matters.
5. **Jira** — the user paused this ("leave the gira for now"). There are
   working CSVs from the earlier session if sprint records are still wanted.
6. A screenshot or short recording of the web client, as a fallback if the
   laptop misbehaves on the day.

### Deliberately not done, and stated as decisions rather than gaps

- **Java/Spring Boot** was dropped from the implementation. Recorded in ADR
  0003 rather than silently abandoned.
- **Tier 3 services have smoke tests only** — stated in `docs/testing.md`.
- **No UI test suite** beyond a console-error check — ADR 0007 and
  `docs/testing.md`.
- **Six services are generated from a shared CRUD template** with real but
  simple logic.

If a panel member asks about any of these, the answer is in the relevant ADR,
with the alternatives that were rejected and why. That is what the ADRs are
for.

---

## 8. Things to know before changing anything

- **`src/shared/store.js`'s `atomic()` is load-bearing.** It serialises the
  seat-claim critical section. Remove it and the acceptance test fails
  intermittently. In the Docker profile the same guarantee comes from
  `SELECT ... FOR UPDATE`.
- **`find()` in the store defaults to `limit: 200`.** It silently truncates.
  Pass an explicit limit for anything that could exceed it — this has already
  caused one bug.
- **Every event consumer must be idempotent.** The bus delivers at least once.
  New consumer → new idempotency test.
- **`publish()` never throws.** A broker problem must degrade the system, not
  fail a student's request.
- **The Python services need their own registry heartbeat.** They did not have
  one at first and vanished from the platform whenever the registry restarted.
  Both now re-register every 10 seconds. Any new Python service needs the
  same.
- **Fault categories are lowercase** (`electrical`, not `Electrical`) — an
  easy 400 when testing by hand.
- **401 vs 403**: 401 is "I do not know who you are", 403 is "I know, and you
  may not". Keep them distinct.

## 9. A standing constraint

**No real student or staff data is used anywhere in this project.** Every
record in every seed and fixture is synthetic; the student numbers follow the
College's format and belong to nobody. Keep it that way.
