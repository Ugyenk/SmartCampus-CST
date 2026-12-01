# Deployment

Two ways to run SmartCampus CST:

| | Production (Docker Compose) | Local (development, demo) |
|---|---|---|
| Use for | A real server the College runs | Development, tests, the viva laptop |
| Data | PostgreSQL, one database per service — **survives restarts** | In memory — gone when you stop it |
| Accounts | One administrator from `.env`; everyone else is created or signs up | Demo accounts (`admin`/`admin123`, `sonam`/`student123`, …) |
| Needs | Docker with Compose v2, ~2 GB RAM | Node 20+, Python 3.11+ |

---

## Production — Docker Compose on one server

Verified end to end on 2026-11-28: 21 containers healthy, a student signs up,
reports a fault, the work order is created across containers by an event, a
registration is approved and the student notified; the whole stack is taken
down and brought back up, and every record is still there.

### 1. Configure

```bash
cp .env.example .env
```

Edit `.env` and replace every `CHANGE-ME`. Generate secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

| Setting | What it is |
|---|---|
| `JWT_SECRET` | Signs sign-in tokens. ≥ 32 random characters. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | The first administrator, created once on an empty database. ≥ 10 characters. |
| `POSTGRES_PASSWORD` | The database superuser (used only inside the database container). |
| `SERVICE_DB_PASSWORD` | The 17 per-service database roles. |
| `PUBLIC_PORT` | Port the site is served on (default 8080). |
| `TRUST_PROXY` | `1` if behind nginx or a load balancer. |
| `SEED_DEMO_DATA` | `false` for real use; `true` loads the demo accounts and sample activity. |

The services **refuse to start** in production with a missing or weak
`JWT_SECRET` or `ADMIN_PASSWORD`, or without a database — the container exits
with a message saying which setting is wrong. Never commit `.env`.

### 2. Start

```bash
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
docker compose --env-file .env -f infra/docker-compose.yml ps
```

All 21 containers (PostgreSQL + 20 services) should show `healthy` within a
minute. Open `http://<server>:<PUBLIC_PORT>` and sign in with `ADMIN_USERNAME`
/ `ADMIN_PASSWORD`. Create staff accounts from **Admin → Accounts**; students
can create their own accounts or register for electives without one.

### What is exposed

Only the gateway is published. PostgreSQL and the other 19 services are on an
internal Docker network with no published ports, so every request passes the
gateway's authentication, rate limit and security headers. Put the server
behind HTTPS (for example nginx or Caddy terminating TLS and proxying to
`PUBLIC_PORT`) before exposing it beyond the campus network, and set
`TRUST_PROXY=1`.

### Data, backups, restores

All data lives in the `smartcampus_postgres-data` volume.

```bash
# back up every service database
docker exec smartcampus-postgres-1 pg_dumpall -U smartcampus > smartcampus-$(date +%F).sql

# restore into a fresh deployment (before first start of the services)
docker exec -i smartcampus-postgres-1 psql -U smartcampus -d postgres < smartcampus-2026-11-28.sql
```

`docker compose down` keeps the data. `docker compose down -v` **deletes it**.

### Updating

```bash
git pull
docker compose --env-file .env -f infra/docker-compose.yml up -d --build
```

Services stop cleanly on `SIGTERM`: in-flight requests finish and every write
is committed before the process exits.

### Operating it

```bash
docker compose -f infra/docker-compose.yml logs -f enrolment   # one service's logs (JSON lines)
docker compose -f infra/docker-compose.yml restart auth         # restart one service
```

Each service's `/health` reports its database too; a service that cannot save
data is reported unhealthy and Docker restarts it.

### Known limits

- **One instance per service.** The seat-limit lock is in process (ADR 0004).
  Running two enrolment replicas would need the lock moved into PostgreSQL.
- **Events** use the registry's HTTP bus: at-least-once, consumers idempotent,
  but not queued durably through a long consumer outage (ADR 0005 note).
- **Files** (receipts, reports) are limited to 2 MB and stored in the media
  service's database.
- The serverless functions run with `npm run fn <name>` (or on OpenFaaS from
  `functions/stack.yml`); they are not part of the Compose stack.

---

## Local — development and the demo

```bash
npm install
pip install -r services-python/requirements.txt

npm start                 # 18 Node services, one process
npm run start:python      # second terminal: the 2 Python services
npm run health            # third terminal: 20 of 20 services healthy
npm run seed              # sample activity
```

Open **http://127.0.0.1:8080**. On a Windows machine where port 8080 is taken
(see HANDOVER section 5), prefix each command with `$env:PORT_OFFSET=1000` and
use **http://127.0.0.1:9080**.

Stores are in memory and demo accounts are created on start. Nothing persists
between runs — which is what you want for a demonstration you may repeat.

## Tests

```bash
npm test                  # 120 tests; the 5 PostgreSQL ones skip without a database
npm run test:coverage

# include the PostgreSQL persistence tests:
docker run -d --name sc-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
$env:TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:55432/postgres"; npm test
```

CI runs the full suite against a PostgreSQL service container on every push,
and builds and boots the Compose stack.
