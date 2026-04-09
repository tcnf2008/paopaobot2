from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from threading import Lock
from uuid import uuid4


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class SidecarSession:
    id: str
    session_type: str
    status: str
    metadata: dict
    created_at: datetime
    updated_at: datetime
    expires_at: datetime
    # resource_hints is intentionally lightweight.
    # Future Playwright integration can hang browser/context/page ids here
    # without changing the public session API shape.
    resource_hints: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "session_type": self.session_type,
            "status": self.status,
            "metadata": self.metadata,
            "resource_hints": self.resource_hints,
            "created_at": self.created_at.isoformat(),
            "updated_at": self.updated_at.isoformat(),
            "expires_at": self.expires_at.isoformat(),
        }


class SidecarSessionStore:
    def __init__(self, ttl_minutes: int = 30):
        self._ttl = timedelta(minutes=ttl_minutes)
        self._lock = Lock()
        self._sessions: dict[str, SidecarSession] = {}

    def create_session(self, session_type: str, metadata: dict | None = None) -> SidecarSession:
        now = _utc_now()
        session = SidecarSession(
            id=f"pysession_{uuid4().hex[:16]}",
            session_type=session_type,
            status="active",
            metadata=metadata or {},
            resource_hints={},
            created_at=now,
            updated_at=now,
            expires_at=now + self._ttl,
        )
        with self._lock:
            self._cleanup_expired_locked(now)
            self._sessions[session.id] = session
        return session

    def list_sessions(self) -> list[SidecarSession]:
        now = _utc_now()
        with self._lock:
            self._cleanup_expired_locked(now)
            return list(self._sessions.values())

    def get_session(self, session_id: str) -> SidecarSession | None:
        now = _utc_now()
        with self._lock:
            self._cleanup_expired_locked(now)
            session = self._sessions.get(session_id)
            if session is None:
                return None
            self._touch_locked(session, now)
            return session

    def delete_session(self, session_id: str) -> SidecarSession | None:
        with self._lock:
            return self._sessions.pop(session_id, None)

    def _touch_locked(self, session: SidecarSession, now: datetime) -> None:
        session.updated_at = now
        session.expires_at = now + self._ttl

    def _cleanup_expired_locked(self, now: datetime) -> None:
        expired_ids = [
            session_id
            for session_id, session in self._sessions.items()
            if session.expires_at <= now
        ]
        for session_id in expired_ids:
            self._sessions.pop(session_id, None)
