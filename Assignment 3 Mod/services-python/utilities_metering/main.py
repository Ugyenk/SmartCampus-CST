"""UTILITIES METERING  (Facilities)  — Python / FastAPI

Replaces the handwritten logbook. Meter readings are append-only and always
queried by time range, which is a different shape of problem from the rest of
the platform — it is why this service is Python and, in the Docker profile,
TimescaleDB rather than plain Postgres.

The service that makes "which block wastes the most water" answerable. It also
detects an abnormal reading against a rolling baseline and publishes an event,
which is how a leak gets noticed in days rather than at the end of a quarter.
"""

from __future__ import annotations

import asyncio
import os
import statistics
import uuid
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, Field

from common.roles import MAINTENANCE, STAFF, require_role
from common.store import ADVERTISE_HOST, DEMO, DocStore

SERVICE = "utilities-metering"
# PORT_OFFSET shifts the whole platform (see src/shared/config.js); PORT overrides it.
PORT_OFFSET = int(os.environ.get("PORT_OFFSET", 0) or 0)
PORT = int(os.environ.get("PORT", 8086 + PORT_OFFSET))
REGISTRY = os.environ.get("REGISTRY_URL", f"http://127.0.0.1:{8761 + PORT_OFFSET}")

# A reading this far above the recent baseline is treated as an anomaly.
DEVIATION_PERCENT = float(os.environ.get("ANOMALY_DEVIATION_PERCENT", 40))
BASELINE_WINDOW = 5  # how many previous readings form the baseline

app = FastAPI(title="Utilities Metering", version="1.0.0")

# This service's own store. No other service reads it. In memory for speed;
# every change is also written to this service's own database (when one is
# configured) before the request is answered.
STORE = DocStore()
METERS: dict[str, dict[str, Any]] = {}
READINGS: list[dict[str, Any]] = []


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class Reading(BaseModel):
    value: float = Field(gt=0, description="Cumulative meter value")
    readAt: str | None = None
    readBy: str | None = None


class Meter(BaseModel):
    id: str
    block: str
    kind: str = Field(pattern="^(electricity|water)$")
    unit: str = "kWh"


async def publish(event_type: str, payload: dict[str, Any]) -> None:
    """Fire and forget. A broker problem must never fail the caller."""
    # The id lets every consumer recognise a redelivery and ignore it.
    envelope = {"id": f"evt-{uuid.uuid4().hex[:12]}", "type": event_type, "payload": payload,
                "publishedAt": now_iso()}
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            await client.post(f"{REGISTRY}/events", json=envelope)
    except Exception:  # noqa: BLE001 — deliberate: publishing is best-effort
        pass


@app.get("/health")
async def health(response: Response) -> dict[str, Any]:
    ok = STORE.healthy()
    response.status_code = 200 if ok else 503
    return {"status": "UP" if ok else "DOWN", "service": SERVICE, "domain": "Facilities", "store": STORE.mode}


@app.get("/meters")
async def list_meters(block: str | None = None, kind: str | None = None):
    return [
        m for m in METERS.values()
        if (block is None or m["block"] == block) and (kind is None or m["kind"] == kind)
    ]


@app.post("/meters", status_code=201)
async def create_meter(meter: Meter, request: Request):
    require_role(request, STAFF, "add meters")
    if meter.id in METERS:
        raise HTTPException(409, {"error": "METER_EXISTS", "message": f"Meter {meter.id} already exists"})
    METERS[meter.id] = meter.model_dump()
    STORE.put("meters", meter.id, METERS[meter.id])
    return METERS[meter.id]


@app.post("/meters/{meter_id}/readings", status_code=201)
async def submit_reading(meter_id: str, reading: Reading, request: Request):
    # Readings are taken by caretakers / maintenance staff.
    reader = require_role(request, MAINTENANCE, "record meter readings")
    meter = METERS.get(meter_id)
    if meter is None:
        raise HTTPException(404, {"error": "NOT_FOUND", "message": f"Meter {meter_id} not found"})

    previous = [r for r in READINGS if r["meterId"] == meter_id]
    row = {
        "id": uuid.uuid4().hex,
        "meterId": meter_id,
        "block": meter["block"],
        "kind": meter["kind"],
        "value": reading.value,
        "readAt": reading.readAt or now_iso(),
        "readBy": reading.readBy or request.headers.get("x-username") or reader,
        # Consumption since the last reading is what actually matters; the
        # meter itself only ever counts upwards.
        "consumption": round(reading.value - previous[-1]["value"], 3) if previous else 0.0,
    }
    READINGS.append(row)
    STORE.put("readings", row["id"], row)

    await publish("meter.reading.submitted", {
        "meterId": meter_id, "block": meter["block"], "kind": meter["kind"],
        "value": reading.value, "consumption": row["consumption"],
    })

    # Compare against the rolling baseline of recent consumption.
    window = [r["consumption"] for r in previous[-BASELINE_WINDOW:] if r["consumption"] > 0]
    if len(window) >= 3 and row["consumption"] > 0:
        baseline = statistics.mean(window)
        if baseline > 0:
            deviation = (row["consumption"] - baseline) / baseline * 100
            if deviation > DEVIATION_PERCENT:
                row["anomaly"] = True
                STORE.put("readings", row["id"], row)
                await publish("utility.anomaly", {
                    "meterId": meter_id, "block": meter["block"], "kind": meter["kind"],
                    "value": row["consumption"], "baseline": round(baseline, 2),
                    "deviationPercent": round(deviation, 1),
                })

    return row


@app.get("/meters/{meter_id}/readings")
async def readings(meter_id: str, frm: str | None = None, to: str | None = None):
    rows = [r for r in READINGS if r["meterId"] == meter_id]
    if frm:
        rows = [r for r in rows if r["readAt"] >= frm]
    if to:
        rows = [r for r in rows if r["readAt"] <= to]
    return rows


@app.get("/meters/stats/consumption")
async def consumption_by_block():
    """Consumption per block — the comparison nobody can make from a logbook."""
    totals: dict[str, dict[str, float]] = {}
    for r in READINGS:
        totals.setdefault(r["block"], {"electricity": 0.0, "water": 0.0})
        totals[r["block"]][r["kind"]] += max(r["consumption"], 0.0)
    return {
        "byBlock": {b: {k: round(v, 2) for k, v in kinds.items()} for b, kinds in totals.items()},
        "readings": len(READINGS),
    }


@app.on_event("startup")
async def startup() -> None:
    STORE.connect()
    for m in STORE.load("meters"):
        METERS[m["id"]] = m
    READINGS.extend(STORE.load("readings"))
    if not METERS:
        seed()
    asyncio.create_task(heartbeat())


def seed() -> None:
    """Runs only on an empty database. Meters are reference data; the six days
    of history are demo data, so production starts with real readings only."""
    for meter in [
        {"id": "ELEC-HA", "block": "HA", "kind": "electricity", "unit": "kWh"},
        {"id": "ELEC-ABB", "block": "Academic Block B", "kind": "electricity", "unit": "kWh"},
        {"id": "WATR-HA", "block": "HA", "kind": "water", "unit": "litres"},
    ]:
        METERS[meter["id"]] = meter
        STORE.put("meters", meter["id"], meter)

    if not DEMO:
        return
    # A few days of history so the baseline exists for the demo.
    base = {"ELEC-HA": 1000.0, "ELEC-ABB": 4000.0, "WATR-HA": 20000.0}
    step = {"ELEC-HA": 85.0, "ELEC-ABB": 240.0, "WATR-HA": 1800.0}
    for day in range(6):
        for mid, start in base.items():
            value = start + step[mid] * day
            prev = [r for r in READINGS if r["meterId"] == mid]
            row = {
                "id": uuid.uuid4().hex,
                "meterId": mid, "block": METERS[mid]["block"], "kind": METERS[mid]["kind"],
                "value": value, "readAt": f"2026-11-{14 + day:02d}T08:00:00+00:00",
                "readBy": "seed",
                "consumption": round(value - prev[-1]["value"], 3) if prev else 0.0,
            }
            READINGS.append(row)
            STORE.put("readings", row["id"], row)


async def heartbeat() -> None:
    """Re-announce to the registry every 10 seconds, forever.

    The registry keeps its leases in memory, so one that restarts knows
    nothing. Every service re-announcing on a timer is what lets the platform
    heal from that by itself.
    """
    while True:
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                await client.post(f"{REGISTRY}/register",
                                  json={"name": SERVICE, "url": f"http://{ADVERTISE_HOST}:{PORT}"})
        except Exception:  # noqa: BLE001 — registry down is survivable
            pass
        await asyncio.sleep(10)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
