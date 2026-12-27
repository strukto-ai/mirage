# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import secrets

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict

from mirage.config import _load_profile_policy
from mirage.policy.errors import PolicyError
from mirage.policy.profile import SessionProfile
from mirage.server.constants import SESSION_LIMIT_FIX
from mirage.server.errors import ErrorCode, HttpError, loader_error
from mirage.server.metrics import refused
from mirage.server.registry import WorkspaceEntry
from mirage.server.routers.vfs import require_entry, session_of
from mirage.server.schemas import CancelLinesResponse, KillJobsResponse
from mirage.workspace.session import SessionState

router = APIRouter(prefix="/v1/workspaces/{workspace_id}/sessions")


class CreateSessionRequest(BaseModel):
    session_id: str | None = None
    # A mapping of prefix to mode, never a bare list: a list of prefixes
    # would read as "only these mounts" and confine nothing.
    mounts: dict[str, str] | None = None
    profile: str | None = None


class SessionResponse(BaseModel):
    session_id: str
    cwd: str


class SessionList(BaseModel):
    items: list[SessionResponse]


class DeleteSessionResponse(BaseModel):
    session_id: str


@router.post("", response_model=SessionResponse, status_code=201)
async def create_session(
    workspace_id: str, req: CreateSessionRequest, request: Request
) -> SessionResponse:
    entry = require_entry(request, workspace_id)
    sid = req.session_id or f"sess_{secrets.token_hex(6)}"
    ws = entry.runner.ws
    await entry.runner.call(ws.ensure_sessions_loaded())

    # On the workspace's own loop, as every change to its session table
    # is: its thread iterates the table, which must not grow under it.
    async def create() -> SessionState:
        held = ws.list_sessions()
        if any(s.session_id == sid for s in held):
            raise HttpError(
                ErrorCode.ALREADY_EXISTS, "session id already exists"
            )
        cap = request.app.state.registry.max_sessions
        if cap is not None and len(held) >= cap:
            refused("max_sessions")
            raise HttpError(
                ErrorCode.SESSION_LIMIT,
                f"workspace is at max_sessions ({cap})",
                fix=SESSION_LIMIT_FIX,
            )
        return ws.create_session(
            sid, mounts=req.mounts or None, profile=req.profile
        )

    try:
        sess = await entry.runner.call(create())
    except (ValueError, PolicyError) as exc:
        # An unknown profile name and a refused inline document are
        # both the caller's mistake, and PolicyError is not a
        # ValueError, so naming it here is what keeps them 400 rather
        # than 500.
        raise loader_error(exc, ("profile",)) from exc
    await entry.runner.call(entry.runner.ws.flush_sessions())
    return SessionResponse(session_id=sess.session_id, cwd=sess.cwd)


@router.get("", response_model=SessionList)
async def list_sessions(workspace_id: str, request: Request) -> SessionList:
    entry = require_entry(request, workspace_id)
    await entry.runner.call(entry.runner.ws.ensure_sessions_loaded())
    return SessionList(
        items=[
            SessionResponse(session_id=s.session_id, cwd=s.cwd)
            for s in entry.runner.ws.list_sessions()
        ]
    )


async def session_workspace(
    request: Request, workspace_id: str, session_id: str
) -> WorkspaceEntry:
    entry = require_entry(request, workspace_id)
    await session_of(entry, session_id)
    return entry


@router.delete("/{session_id}", response_model=DeleteSessionResponse)
async def delete_session(
    workspace_id: str, session_id: str, request: Request
) -> DeleteSessionResponse:
    entry = await session_workspace(request, workspace_id, session_id)
    await entry.runner.call(entry.runner.ws.close_session(session_id))
    return DeleteSessionResponse(session_id=session_id)


@router.post("/{session_id}/cancel", response_model=CancelLinesResponse)
async def cancel_session_lines(
    workspace_id: str, session_id: str, request: Request
) -> CancelLinesResponse:
    """Cancel the session's running and queued lines, from every entry point.

    The session stays open; returns once those lines have ended.
    """
    entry = await session_workspace(request, workspace_id, session_id)
    canceled = await entry.runner.call(entry.runner.ws.cancel(session_id))
    return CancelLinesResponse(canceled=canceled)


@router.post("/{session_id}/kill", response_model=KillJobsResponse)
async def kill_session_jobs(
    workspace_id: str, session_id: str, request: Request
) -> KillJobsResponse:
    """Kill the session's background jobs and runners; it stays open."""
    entry = await session_workspace(request, workspace_id, session_id)
    killed = await entry.runner.call(entry.runner.ws.kill(session_id))
    return KillJobsResponse(killed=killed)


class UpdateSessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    profile: str | SessionProfile | None


@router.patch("/{session_id}", response_model=SessionResponse)
async def update_session(
    workspace_id: str,
    session_id: str,
    req: UpdateSessionRequest,
    request: Request,
) -> SessionResponse:
    """Replace the session's profile; its cwd, env and history stay."""
    entry = require_entry(request, workspace_id)
    await entry.runner.call(entry.runner.ws.ensure_sessions_loaded())
    try:
        profile = (
            _load_profile_policy(req.profile)
            if isinstance(req.profile, SessionProfile)
            else req.profile
        )
        sess = await entry.runner.call(
            entry.runner.ws.set_session_profile(session_id, profile)
        )
    except KeyError as exc:
        raise HttpError(ErrorCode.NOT_FOUND, "session not found") from exc
    except (OSError, ValueError, PolicyError) as exc:
        raise loader_error(exc, ("profile",)) from exc
    return SessionResponse(session_id=sess.session_id, cwd=sess.cwd)
