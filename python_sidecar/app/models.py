from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class CapabilityRequestEnvelope(BaseModel):
    request_id: str | None = None
    session: "CapabilitySessionBinding | None" = None
    payload: dict[str, Any] = Field(default_factory=dict)


class CapabilitySessionBinding(BaseModel):
    # The sidecar protocol keeps session binding separate from payload so
    # future stateful providers such as Playwright can reuse the same session
    # across many capability calls without changing each capability schema.
    mode: Literal["stateless", "reuse"] = "stateless"
    session_id: str | None = None
    session_type: str | None = None
    metadata: dict[str, Any] | None = None


class SidecarSessionCreateRequest(BaseModel):
    session_type: str
    metadata: dict[str, Any] = Field(default_factory=dict)


class CapabilityError(BaseModel):
    code: str
    message: str
    details: dict[str, Any] | None = None
