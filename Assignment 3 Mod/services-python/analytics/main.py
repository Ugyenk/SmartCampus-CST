"""ANALYTICS AND REPORTING  (Cross-cutting)  — Python / FastAPI

This is where the project's claim is actually delivered. The problem statement
says the College cannot measure its own service delivery; this service is the
answer, and without it the rest is only data entry.

It owns no source data. It subscribes to the events every other service
publishes and builds its own read model from them — which is how a report
spanning four domains is produced without any cross-service database join.
"""

from __future__ import annotations

import asyncio
import os
import statistics
from collections import Counter, defaultdict
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import FastAPI, Request, Response

from common.roles import TEACHING, require_role
from common.store import ADVERTISE_HOST, DocStore

SERVICE = "analytics"
# PORT_OFFSET shifts the whole platform (see src/shared/config.js); PORT overrides it.
PORT_OFFSET = int(os.environ.get("PORT_OFFSET", 0) or 0)
PORT = int(os.environ.get("PORT", 8096 + PORT_OFFSET))
REGISTRY = os.environ.get("REGISTRY_URL", f"http://127.0.0.1:{8761 + PORT_OFFSET}")

SUBSCRIBES = [
    "fault.reported",
    "workorder.created",
    "workorder.assigned",
    "workorder.resolved",
    "workorder.overdue",
    "meter.reading.submitted",
    "utility.anomaly",
    "enrolment.confirmed",
    "attendance.recorded",
    "attendance.below_threshold",
    "attendance.medical.reviewed",
]

# College rule, the same one the attendance service applies: 90% to sit the
# examination, 80% once a medical report has been accepted.
THRESHOLD = 90
MEDICAL_THRESHOLD = 80

app = FastAPI(title="Analytics and Reporting", version="1.0.0")

# Durable event log. The read model below is rebuilt from it on every start,
# so the figures survive a restart without storing a single aggregate.
STORE = DocStore()
SEEN: set[str] = set()

# The read model: everything this service knows, derived only from events.
EVENTS: list[dict[str, Any]] = []
FAULTS_BY_BLOCK: Counter[str] = Counter()
RESOLUTION_HOURS: list[float] = []
SLA_MET: list[bool] = []
CONSUMPTION: dict[str, float] = defaultdict(float)
ANOMALIES: list[dict[str, Any]] = []
ATTENDANCE: dict[str, list[bool]] = defaultdict(list)
ENROLMENTS: Counter[str] = Counter()
# Accepted medical reports, learned from attendance.medical.reviewed:
# student id -> module codes covered ("*" means every module).
EXCUSED: dict[str, set[str]] = defaultdict(set)


def threshold_for(student: str, module: str) -> int:
    covered = EXCUSED.get(student, set())
    return MEDICAL_THRESHOLD if "*" in covered or module in covered else THRESHOLD


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@app.get("/health")
async def health(response: Response) -> dict[str, Any]:
    ok = STORE.healthy()
    response.status_code = 200 if ok else 503
    return {"status": "UP" if ok else "DOWN", "service": SERVICE, "domain": "Cross-cutting", "store": STORE.mode}


@app.post("/events/inbox", status_code=202)
async def inbox(request: Request) -> dict[str, bool]:
    """Every event in the platform arrives here and updates the read model.

    Idempotent: the bus delivers at least once, so the same event can arrive
    twice. It is recorded once, by its id, and counted once.
    """
    event = await request.json()
    event_id = event.get("id")
    if event_id:
        if event_id in SEEN:
            return {"received": True, "duplicate": True}
        if not STORE.put("events", event_id, event, replace=False):
            SEEN.add(event_id)
            return {"received": True, "duplicate": True}
        SEEN.add(event_id)
    apply(event)
    return {"received": True}


def apply(event: dict[str, Any]) -> None:
    """Folds one event into the read model."""
    EVENTS.append(event)
    kind = event.get("type")
    p = event.get("payload") or {}

    if kind == "fault.reported":
        FAULTS_BY_BLOCK[p.get("block", "unknown")] += 1

    elif kind == "workorder.resolved":
        hours = p.get("resolutionHours")
        if isinstance(hours, (int, float)):
            RESOLUTION_HOURS.append(float(hours))
        SLA_MET.append(bool(p.get("withinSla")))

    elif kind == "meter.reading.submitted":
        key = f"{p.get('block', 'unknown')}|{p.get('kind', 'unknown')}"
        CONSUMPTION[key] += max(float(p.get("consumption") or 0), 0.0)

    elif kind == "utility.anomaly":
        ANOMALIES.append({**p, "at": event.get("publishedAt", now_iso())})

    elif kind == "attendance.recorded":
        ATTENDANCE[f"{p.get('studentId')}|{p.get('moduleCode')}"].append(bool(p.get("present")))

    elif kind == "attendance.medical.reviewed" and p.get("decision") == "APPROVED":
        EXCUSED[str(p.get("studentId"))].add(p.get("moduleCode") or "*")

    elif kind == "enrolment.confirmed":
        ENROLMENTS[p.get("moduleCode", "unknown")] += 1


@app.get("/analytics/fault-resolution")
async def fault_resolution(request: Request = None) -> dict[str, Any]:
    if request is not None:
        # Reports include named students' attendance: lecturers and staff only.
        require_role(request, TEACHING, "see analytics")
    """The headline metric: how long a repair actually takes.

    Unanswerable today, because verbal reports leave no record of when the
    fault was raised.
    """
    return {
        "faultsReported": sum(FAULTS_BY_BLOCK.values()),
        "faultsResolved": len(RESOLUTION_HOURS),
        "meanResolutionHours": round(statistics.mean(RESOLUTION_HOURS), 2) if RESOLUTION_HOURS else None,
        "medianResolutionHours": round(statistics.median(RESOLUTION_HOURS), 2) if RESOLUTION_HOURS else None,
        "slaCompliancePercent": round(sum(SLA_MET) / len(SLA_MET) * 100, 1) if SLA_MET else None,
        "byBlock": dict(FAULTS_BY_BLOCK.most_common()),
    }


@app.get("/analytics/utility-consumption")
async def utility_consumption(request: Request = None) -> dict[str, Any]:
    if request is not None:
        # Reports include named students' attendance: lecturers and staff only.
        require_role(request, TEACHING, "see analytics")
    by_block: dict[str, dict[str, float]] = defaultdict(dict)
    for key, total in CONSUMPTION.items():
        block, kind = key.split("|")
        by_block[block][kind] = round(total, 2)
    return {
        "byBlock": dict(by_block),
        "anomalies": ANOMALIES[-20:],
        "anomalyCount": len(ANOMALIES),
    }


@app.get("/analytics/attendance")
async def attendance_summary(request: Request = None) -> dict[str, Any]:
    if request is not None:
        # Reports include named students' attendance: lecturers and staff only.
        require_role(request, TEACHING, "see analytics")
    rows = []
    for key, marks in ATTENDANCE.items():
        student, module = key.split("|")
        pct = round(sum(marks) / len(marks) * 100, 1)
        line = threshold_for(student, module)
        rows.append({"studentId": student, "moduleCode": module, "sessions": len(marks),
                     "percentage": pct, "threshold": line, "atRisk": pct < line})
    return {
        "threshold": THRESHOLD,
        "medicalThreshold": MEDICAL_THRESHOLD,
        "tracked": len(rows),
        "atRisk": [r for r in rows if r["atRisk"]],
        "meanAttendance": round(statistics.mean([r["percentage"] for r in rows]), 1) if rows else None,
    }


@app.get("/analytics/dashboard")
async def dashboard(request: Request) -> dict[str, Any]:
    if request is not None:
        # Reports include named students' attendance: lecturers and staff only.
        require_role(request, TEACHING, "see analytics")
    """One call for the demo screen: every domain in a single payload."""
    return {
        "generatedAt": now_iso(),
        "eventsProcessed": len(EVENTS),
        "faults": await fault_resolution(),
        "utilities": await utility_consumption(),
        "attendance": await attendance_summary(),
        "enrolmentsByModule": dict(ENROLMENTS.most_common()),
    }


@app.get("/analytics/events")
async def recent_events(request: Request, limit: int = 50) -> list[dict[str, Any]]:
    if request is not None:
        # Reports include named students' attendance: lecturers and staff only.
        require_role(request, TEACHING, "see analytics")
    return EVENTS[-limit:][::-1]


async def heartbeat() -> None:
    """Re-register and re-subscribe every 10 seconds, forever.

    Not an optimisation — a requirement. The registry holds its leases in
    memory, so a registry that restarts comes back knowing nothing. Every
    service re-announcing itself on a timer is what lets the platform recover
    from that without anyone restarting the services by hand. The Node
    services do the same thing in shared/registry-client.js.
    """
    url = f"http://{ADVERTISE_HOST}:{PORT}"
    while True:
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                await client.post(f"{REGISTRY}/register", json={"name": SERVICE, "url": url})
                await client.post(f"{REGISTRY}/subscriptions", json={
                    "service": SERVICE, "url": f"{url}/events/inbox", "eventTypes": SUBSCRIBES,
                })
        except Exception:  # noqa: BLE001 — registry down is survivable; try again
            pass
        await asyncio.sleep(10)


@app.on_event("startup")
async def startup() -> None:
    STORE.connect()
    for event in STORE.load("events"):
        if event.get("id"):
            SEEN.add(event["id"])
        apply(event)
    asyncio.create_task(heartbeat())


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
