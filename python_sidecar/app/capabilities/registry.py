from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Protocol

from pydantic import BaseModel
from ..session_store import SidecarSession


class CapabilityHandler(Protocol):
    name: str
    provider: str
    description: str
    session_mode: str
    session_type: str | None
    tags: list[str]
    request_model: type[BaseModel]

    async def handle(self, payload: BaseModel, session: SidecarSession | None = None) -> dict:
        ...


@dataclass
class CapabilityExecutionResult:
    data: dict
    provider: str
    duration_ms: int


@dataclass
class CapabilityManifest:
    name: str
    description: str
    provider: str
    input_schema: dict
    tags: list[str]
    session: dict


class CapabilityRegistry:
    def __init__(self, handlers: list[CapabilityHandler]):
        self._handlers = {handler.name: handler for handler in handlers}

    def list_capabilities(self) -> list[str]:
        return sorted(self._handlers.keys())

    def list_capability_manifests(self) -> list[CapabilityManifest]:
        manifests: list[CapabilityManifest] = []
        for handler in sorted(self._handlers.values(), key=lambda item: item.name):
            manifests.append(
                CapabilityManifest(
                    name=handler.name,
                    description=getattr(handler, "description", handler.name),
                    provider=handler.provider,
                    input_schema=handler.request_model.model_json_schema(),
                    tags=list(getattr(handler, "tags", [])),
                    session={
                        "mode": getattr(handler, "session_mode", "stateless"),
                        "session_type": getattr(handler, "session_type", None),
                    },
                )
            )
        return manifests

    async def execute(self, capability_name: str, payload: dict, session: SidecarSession | None = None) -> CapabilityExecutionResult:
        handler = self._handlers.get(capability_name)
        if handler is None:
            raise KeyError(capability_name)
        parsed_payload = handler.request_model.model_validate(payload)
        started_at = time.perf_counter()
        data = await handler.handle(parsed_payload, session=session)
        duration_ms = int((time.perf_counter() - started_at) * 1000)
        return CapabilityExecutionResult(data=data, provider=handler.provider, duration_ms=duration_ms)
