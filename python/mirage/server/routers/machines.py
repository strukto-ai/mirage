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

from fastapi import APIRouter, Request
from pydantic import BaseModel

from mirage.execution.machine.types import (
    FindingState,
    Machine,
    MachineFinding,
    MachineState,
)
from mirage.execution.types import MachineName
from mirage.server.errors import ErrorCode, HttpError, loader_error
from mirage.server.routers.processes import (
    ProcessMachineResponse,
    ProcessResponse,
    to_response,
)
from mirage.server.routers.vfs import require_entry
from mirage.server.schemas import Instant
from mirage.utils.dates import ms_to_rfc3339
from mirage.workspace.workspace import Workspace

router = APIRouter(prefix="/v1/workspaces/{workspace_id}")


class MachineResponse(ProcessMachineResponse):
    state: MachineState
    checked_at: Instant


class MachineList(BaseModel):
    items: list[MachineResponse]


class MachineDetailResponse(MachineResponse):
    processes: list[ProcessResponse]


class MachineFindingResponse(BaseModel):
    machine: str
    check: str
    state: FindingState
    detail: str
    fix: str | None


class MachineFindingList(BaseModel):
    items: list[MachineFindingResponse]


def _to_response(record: Machine, ws: Workspace) -> MachineResponse:
    return MachineResponse(
        type=record.name.provider,
        name=record.name.name,
        id=ws.machine_table.instance(record.name),
        state=record.state,
        checked_at=ms_to_rfc3339(record.checked_at * 1000),
    )


def to_finding(found: MachineFinding) -> MachineFindingResponse:
    """A doctor's finding as the routes answer it, the machine by
    its full name (``provider:name``).

    Args:
        found (MachineFinding): the finding.
    """
    return MachineFindingResponse(
        machine=str(found.name),
        check=found.check,
        state=found.state,
        detail=found.detail,
        fix=found.fix,
    )


@router.get("/machines", response_model=MachineList)
async def list_machines(workspace_id: str, request: Request) -> MachineList:
    """The machines the workspace runs programs on, its own host first,
    each checked now: ``managed`` when Mirage sees and stops every process
    its programs start there, ``reachable`` when only what it started
    itself, ``unreachable`` when the check failed or reaching the machine
    would start or resume it. Run on the workspace's own loop."""
    runner = require_entry(request, workspace_id).runner

    async def read() -> MachineList:
        return MachineList(
            items=[
                _to_response(r, runner.ws) for r in await runner.ws.machines()
            ]
        )

    return await runner.call(read())


@router.get("/machines/{machine}", response_model=MachineDetailResponse)
async def get_machine(
    workspace_id: str, machine: str, request: Request
) -> MachineDetailResponse:
    """One machine, by its name (``provider:name``), checked now, with the
    processes the workspace keeps that ran on it. Run on the workspace's
    own loop."""
    runner = require_entry(request, workspace_id).runner
    try:
        where = MachineName.parse(machine)
    except ValueError as exc:
        raise loader_error(exc) from exc

    async def read() -> MachineDetailResponse | None:
        found = await runner.ws.machines(where)
        if not found:
            return None
        processes = await runner.ws.processes(machine=where)
        return MachineDetailResponse(
            **_to_response(found[0], runner.ws).model_dump(),
            processes=[to_response(p, runner.ws) for p in processes],
        )

    detail = await runner.call(read())
    if detail is None:
        raise HttpError(ErrorCode.NOT_FOUND, "machine not found")
    return detail


@router.get("/doctor", response_model=MachineFindingList)
async def doctor(
    workspace_id: str, request: Request, machine: str | None = None
) -> MachineFindingList:
    """What each machine the workspace runs programs on has of what Mirage
    needs there, or only the one ``machine`` names (``provider:name``),
    read and never changed, each finding with its fix. A machine that
    reaching would start or resume is not checked. Run on the workspace's
    own loop."""
    runner = require_entry(request, workspace_id).runner
    try:
        where = None if machine is None else MachineName.parse(machine)
    except ValueError as exc:
        raise loader_error(exc) from exc

    async def read() -> MachineFindingList:
        return MachineFindingList(
            items=[to_finding(f) for f in await runner.ws.doctor(where)]
        )

    return await runner.call(read())
