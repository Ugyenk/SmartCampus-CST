"""Who may do what — the Python twin of src/shared/roles.js.

The gateway forwards the caller as x-user-id / x-user-roles headers built from
the signed token; internal callers use the "system" role, which no token can
carry.
"""

from __future__ import annotations

from fastapi import HTTPException, Request

STAFF = {"sysadmin", "admin-staff"}
TEACHING = {"lecturer"} | STAFF
MAINTENANCE = {"maintenance"} | STAFF


def roles_of(request: Request) -> set[str]:
    return {r.strip() for r in request.headers.get("x-user-roles", "").split(",") if r.strip()}


def require_role(request: Request, allowed: set[str], what: str = "do this") -> str:
    """401 if nobody is signed in, 403 if signed in without one of the roles."""
    user = request.headers.get("x-user-id")
    if not user:
        raise HTTPException(401, {"error": "UNAUTHORISED", "message": "Sign in first"})
    roles = roles_of(request)
    if "system" not in roles and not roles & allowed:
        raise HTTPException(403, {"error": "FORBIDDEN", "message": f"Your account may not {what}"})
    return user
