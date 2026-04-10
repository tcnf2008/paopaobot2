from __future__ import annotations

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from .capabilities import registry
from .models import CapabilityError, CapabilityRequestEnvelope, SidecarSessionCreateRequest
from .session_store import SidecarSessionStore

app = FastAPI(title="PaoPao Python Sidecar", version="0.1.0")
PROTOCOL_VERSION = "2026-04-09"
session_store = SidecarSessionStore()


@app.get("/health")
async def health() -> dict:
    return {
        "ok": True,
        "service": "paopao-python-sidecar",
        "protocol_version": PROTOCOL_VERSION,
        "capabilities": registry.list_capabilities(),
        "capability_manifests": [manifest.__dict__ for manifest in registry.list_capability_manifests()],
        "session_support": {
            "enabled": True,
            "transport": "in_memory",
        },
    }


@app.get("/capabilities")
async def list_capabilities() -> dict:
    return {
        "ok": True,
        "capabilities": [manifest.__dict__ for manifest in registry.list_capability_manifests()],
    }


@app.post("/sessions")
async def create_session(request: SidecarSessionCreateRequest) -> dict:
    session = session_store.create_session(
        session_type=request.session_type,
        metadata=request.metadata,
    )
    return {
        "ok": True,
        "data": session.to_dict(),
        "meta": {
            "protocol_version": PROTOCOL_VERSION,
        },
    }


@app.get("/sessions/{session_id}")
async def get_session(session_id: str):
    session = session_store.get_session(session_id)
    if session is None:
        return JSONResponse(
            status_code=404,
            content={
                "ok": False,
                "error": CapabilityError(
                    code="session_not_found",
                    message=f"Session not found: {session_id}",
                ).model_dump(),
                "meta": None,
            },
        )
    return {
        "ok": True,
        "data": session.to_dict(),
        "meta": {
            "protocol_version": PROTOCOL_VERSION,
        },
    }


@app.delete("/sessions/{session_id}")
async def delete_session(session_id: str):
    session = session_store.delete_session(session_id)
    if session is None:
        return JSONResponse(
            status_code=404,
            content={
                "ok": False,
                "error": CapabilityError(
                    code="session_not_found",
                    message=f"Session not found: {session_id}",
                ).model_dump(),
                "meta": None,
            },
        )
    return {
        "ok": True,
        "data": session.to_dict(),
        "meta": {
            "protocol_version": PROTOCOL_VERSION,
        },
    }


@app.post("/capabilities/{capability_name}")
async def execute_capability(capability_name: str, request: CapabilityRequestEnvelope):
    try:
        bound_session = None
        if request.session and request.session.mode == "reuse":
            if not request.session.session_id:
                raise ValueError("session.session_id is required when mode is reuse.")
            bound_session = session_store.get_session(request.session.session_id)
            if bound_session is None:
                return JSONResponse(
                    status_code=404,
                    content={
                        "ok": False,
                        "error": CapabilityError(
                            code="session_not_found",
                            message=f"Session not found: {request.session.session_id}",
                        ).model_dump(),
                        "meta": None,
                    },
                )
        result = await registry.execute(
            capability_name=capability_name,
            payload=request.payload,
            session=bound_session,
        )
        return {
            "ok": True,
            "data": result.data,
            "meta": {
                "capability": capability_name,
                "provider": result.provider,
                "duration_ms": result.duration_ms,
                "protocol_version": PROTOCOL_VERSION,
                "session_id": bound_session.id if bound_session else None,
            },
        }
    except KeyError:
        return JSONResponse(
            status_code=404,
            content={
                "ok": False,
                "error": CapabilityError(
                    code="capability_not_found",
                    message=f"Capability not found: {capability_name}",
                    details={"capability": capability_name},
                ).model_dump(),
                "meta": None,
            },
        )
    except ValidationError as error:
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": CapabilityError(
                    code="invalid_payload",
                    message="Capability payload validation failed.",
                    details={"errors": error.errors()},
                ).model_dump(),
                "meta": None,
            },
        )
    except ValueError as error:
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": CapabilityError(
                    code="invalid_request",
                    message=str(error),
                ).model_dump(),
                "meta": None,
            },
        )
    except Exception as error:  # noqa: BLE001
        return JSONResponse(
            status_code=500,
            content={
                "ok": False,
                "error": CapabilityError(
                    code="capability_failed",
                    message=str(error),
                ).model_dump(),
                "meta": None,
            },
        )
