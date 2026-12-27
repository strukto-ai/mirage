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

import errno
import hashlib
import io
import json
import logging
import time
from collections.abc import AsyncIterator, Coroutine, Iterable, Sequence
from contextlib import asynccontextmanager
from typing import Any, TypeVar
from urllib.parse import quote

from fastapi import APIRouter, Query, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import ValidationError

from mirage import Workspace, WorkspaceRunner
from mirage.auth.bindings import mount_target, tool_target
from mirage.auth.input import sdk_mount_auth
from mirage.auth.types import Connection
from mirage.concurrency.limiter import run_blocking
from mirage.config import (
    WorkspaceConfig,
    _load_profile_policy,
    check_tools,
    config_state_store,
    discover_tools,
    machine_tools,
    resolve_secrets,
)
from mirage.io.network import NetworkRule, run_with_network
from mirage.policy.base import Policy
from mirage.policy.errors import PolicyDenied, PolicyError
from mirage.policy.profile import SessionProfile
from mirage.resources.constants import STRUKTO
from mirage.resources.errors import ResourceError
from mirage.resources.refs import connection_refs, secret_refs
from mirage.secrets.config import SecretSource
from mirage.secrets.errors import SecretsError
from mirage.secrets.sources import is_config_pointer
from mirage.server.clone import (
    build_override_mounts,
    clone_workspace_with_override,
    override_system_time,
    override_tools,
)
from mirage.server.constants import MAX_SNAPSHOT_BYTES, SERVER_FULL_FIX
from mirage.server.e2b import constants as e2b
from mirage.server.errors import (
    INTERNAL_MESSAGE,
    ErrorCode,
    HttpError,
    loader_error,
    validation_error,
)
from mirage.server.io_serde import decision_to_dict, explanation_to_dict
from mirage.server.logs import (
    LogPage,
    completed_logs,
    log_attachment,
    log_lines,
    log_page,
    session_filter,
)
from mirage.server.metrics import refused
from mirage.server.multipart import (
    MAX_REQUEST_PART,
    MAX_SNAPSHOT_PART,
    PartEvent,
    part_events,
)
from mirage.server.paths import load_daemon_id
from mirage.server.registry import (
    Claim,
    Forget,
    WorkspaceEntry,
    WorkspaceRegistry,
)
from mirage.server.resources.policies import with_policies
from mirage.server.resources.strukto import (
    open_connections,
    open_entries,
    with_entries,
)
from mirage.server.routers.templates import (
    NO_WORKSPACE_ID,
    require_one_account,
    store_refusal,
    stored,
)
from mirage.server.routers.vfs import require_entry
from mirage.server.schemas import (
    AddToolsRequest,
    CancelLinesResponse,
    CloneWorkspaceRequest,
    CreateWorkspaceRequest,
    KillJobsResponse,
    LoadWorkspaceRequest,
    SnapshotWorkspaceRequest,
    SnapshotWorkspaceResponse,
    StopWorkspaceResponse,
    WorkspaceDetail,
    WorkspaceList,
    check_config,
)
from mirage.server.summary import (
    make_brief,
    make_detail,
    make_stopped_brief,
    make_stopped_detail,
)
from mirage.types import Ceilings, JsonValue
from mirage.utils.dates import ms_to_rfc3339
from mirage.utils.ids import check_name, new_workspace_id
from mirage.vfs.s3.config import S3Config
from mirage.workspace.code_mode.config import (
    WorkspaceSettings,
    WorkspaceSettingsPatch,
)
from mirage.workspace.snapshot.utils import is_safe_blob_path
from mirage.workspace.store import DiskWorkspaceStateStore
from mirage.workspace.store.base import WorkspaceStateStore
from mirage.workspace.store.disk import DOT_IDS
from mirage.workspace.store.ram import RAMWorkspaceStateStore
from mirage.workspace.tools.errors import ToolNotFoundError

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/workspaces")

# Under the snapshot store: one key prefix per account.
ACCOUNTS_DIR = "accounts"

T = TypeVar("T")


def refused_build(exc: Exception, fixed: str) -> HttpError:
    """A build the caller's config or snapshot made fail, as a 400: the
    project's own loaders word theirs for the caller, and a policy's
    refusal (an MCP server's command) carries its record; an OS or
    interpreter error, which names the server's own paths and modules,
    answers ``fixed`` and goes to the log.

    Args:
        exc (Exception): what the build raised.
        fixed (str): the message for an error the caller may not read.
    """
    if isinstance(exc, PolicyDenied):
        return HttpError(
            ErrorCode.POLICY_REFUSED,
            str(exc),
            decision=decision_to_dict(exc.decision),
        )
    if isinstance(exc, (ValueError, TypeError, SecretsError)):
        return loader_error(exc)
    logger.info("mirage: %s: %s", fixed, exc)
    return HttpError(ErrorCode.INVALID_REQUEST, fixed)


def _shutting_down() -> HttpError:
    """What a build answers on a server that is shutting down, before it
    starts and again once it is built: a server told to stop while a
    workspace builds would register it, answer it as created, and go
    down with it.
    """
    refused("shutting_down")
    return HttpError(ErrorCode.SHUTTING_DOWN, "server is shutting down")


async def _keep_config(
    request: Request, workspace_id: str, written: dict[str, Any]
) -> dict[str, JsonValue] | None:
    """Keep the config ``workspace_id`` is built from, for ``start``, and
    answer the one the id had, None for none: a create refused after this
    puts it back, as if the create had not come.

    Args:
        request (Request): the creating request.
        workspace_id (str): the workspace.
        written (dict[str, Any]): its config as written.
    """
    registry: WorkspaceRegistry = request.app.state.registry
    before = await registry.saved_config(workspace_id, request.state.account)
    await registry.save_config(workspace_id, written)
    return before


async def _has_state(request: Request, workspace_id: str) -> bool:
    """Whether the server's state root holds state for ``workspace_id``.

    Args:
        request (Request): the request, for the app's state root.
        workspace_id (str): the id asked about.
    """
    store = DiskWorkspaceStateStore(str(request.app.state.state_root))
    try:
        return await store.load_meta(workspace_id) is not None
    finally:
        await store.close()


def _store_of(
    request: Request, config: dict[str, JsonValue] | None
) -> WorkspaceStateStore:
    """The store a workspace built from ``config`` keeps its state in:
    the one its ``store:`` block names, else the server's. A config that
    no longer checks names none the server can open, so the server's is
    read.

    Args:
        request (Request): the request, for the app's state root.
        config (dict[str, JsonValue] | None): the saved config.
    """
    if config is not None and config.get("store") is not None:
        try:
            named = config_state_store(check_config(config))
        except ValueError as exc:
            logger.debug(
                "mirage: a saved config's store did not open: %s", exc
            )
        else:
            if named is not None:
                return named
    return DiskWorkspaceStateStore(str(request.app.state.state_root))


async def _kept(
    request: Request, workspace_id: str
) -> tuple[dict[str, JsonValue], float] | None:
    """What the caller's stopped ``workspace_id`` keeps: the config it
    starts from and when it was first created, or None when no config is
    saved. State alone, as a rejected create leaves, is not a workspace
    to list or start. A store that cannot be read, such as a Redis that
    is down, leaves the config with no creation time.

    Args:
        request (Request): the request, for the registry and its account.
        workspace_id (str): the id asked about.
    """
    registry = request.app.state.registry
    account = request.state.account
    if not await registry.allows(workspace_id, account, 0.0):
        return None
    config = await registry.saved_config(workspace_id, account)
    if config is None:
        return None
    store = _store_of(request, config)
    try:
        meta = await store.load_meta(workspace_id)
    except Exception as exc:
        logger.warning(
            "mirage: workspace %s's store could not be read: %s",
            workspace_id,
            exc,
        )
        meta = None
    finally:
        await store.close()
    created_at = (meta or {}).get("created_at")
    return config, (
        float(created_at) if isinstance(created_at, (int, float)) else 0.0
    )


async def is_stopped(request: Request, workspace_id: str) -> bool:
    """Whether the caller's ``workspace_id``, not live, is stopped: its
    state or its config is kept.

    Args:
        request (Request): the request, for the registry and its account.
        workspace_id (str): the id asked about.
    """
    if workspace_id in DOT_IDS:
        return False
    registry = request.app.state.registry
    account = request.state.account
    if not await registry.allows(workspace_id, account, 0.0):
        return False
    if await _has_state(request, workspace_id):
        return True
    return await registry.saved_config(workspace_id, account) is not None


def _require_build_room(registry: WorkspaceRegistry) -> None:
    if registry.draining:
        raise _shutting_down()
    if not registry.has_room():
        refused("max_workspaces")
        raise HttpError(
            ErrorCode.SERVER_FULL,
            f"server is at max_workspaces ({registry.max_workspaces})",
            fix=SERVER_FULL_FIX,
        )


@asynccontextmanager
async def _claimed(
    request: Request, workspace_id: str, *, ephemeral: bool = False
) -> AsyncIterator[None]:
    """Hold the caller's claim on ``workspace_id`` while it is built.

    A server at its ``max_workspaces`` answers 503 before anything is
    built. A claim this create made is released when the build fails
    before saving any state, so a failed create leaves the id free. Once
    state is saved the claim stays with it, as for the account's own
    closed workspace: the account can create the id again, and no state
    is deleted that another server sharing the state root may be using.
    One the account already held stays.

    Args:
        request (Request): the creating request.
        workspace_id (str): the id being created.
        ephemeral (bool): reserve only a fresh id without keeping a claim.
    """
    registry = request.app.state.registry
    _require_build_room(registry)
    account = request.state.account
    if ephemeral:
        if await registry.has_saved_workspace(
            workspace_id
        ) or await _has_state(request, workspace_id):
            raise HttpError(
                ErrorCode.ALREADY_EXISTS, "workspace id already exists"
            )
        yield
        return
    stored = account is not None and await _has_state(request, workspace_id)
    claim = await registry.claim(workspace_id, account, stored)
    if claim is Claim.TAKEN:
        raise HttpError(
            ErrorCode.ALREADY_EXISTS, "workspace id already exists"
        )
    try:
        yield
    except BaseException:
        if claim is Claim.NEW and not await _has_state(request, workspace_id):
            await registry.release(workspace_id)
        raise


@asynccontextmanager
async def _building(
    request: Request, workspace_id: str
) -> AsyncIterator[None]:
    """Hold ``workspace_id`` for a clone or load while it is built.

    No create of the id runs alongside, so none can take over a claim
    this build made and then lose it when the build fails and releases
    it; the caller's claim covers the build.

    Args:
        request (Request): the cloning or loading request.
        workspace_id (str): the id being built.
    """
    registry = request.app.state.registry
    build = f"build:{new_workspace_id()}"
    async with registry.creating(workspace_id, build) as admitted:
        if not admitted:
            raise HttpError(
                ErrorCode.ALREADY_EXISTS, "workspace id already exists"
            )
        async with _claimed(request, workspace_id):
            yield


async def _construct(
    config: WorkspaceConfig,
    rule: NetworkRule | None,
    workspace_id: str,
    state_root: str,
    daemon_id: str | None,
    max_sessions: int | None,
    ceilings: Ceilings,
    *,
    ephemeral: bool = False,
    connections: dict[str, Connection] | None = None,
    policies: Sequence[Policy] = (),
    owner: str | None = None,
) -> Workspace:
    """Build a workspace from its config, on the loop that awaits this:
    its secrets are read, its mounts and machines constructed and their
    backends imported there, not on the server's loop. The server's
    policies judge the MCP servers its machines run as they start.

    Machine entries construct their instances here, so a bad entry
    fails the create like any other config mistake. A secret the config
    names is read under the network the workspace will be held to. The
    server's default store is disk, so a created workspace survives a
    restart with no infrastructure; a config's own ``store:`` block wins.
    Under ``max_sessions`` the sessions its store saved are loaded, and
    more than the cap refuse the create.

    Args:
        config (WorkspaceConfig): the posted config.
        connections (dict[str, Connection] | None): credentials for named bindings.
        policies (Sequence[Policy]): the server's policies, which
            ``registry.add`` swaps for its own as it registers the
            workspace.
        owner (str | None): the creating account, which the policies
            judge as they judge it once the workspace is registered.
        rule (NetworkRule | None): the network the workspace is held to.
        workspace_id (str): the id it is created under.
        state_root (str): where the default disk store keeps its state.
        daemon_id (str | None): the server's id, which the workspace's
            lease names while the server runs its lines.
        max_sessions (int | None): the server's session cap.
        ceilings (Ceilings): the server's ceilings, which hold the
            config's limits.
        ephemeral (bool): keep every workspace state plane in RAM.

    Raises:
        ValueError: the saved sessions are past the cap.
    """
    if ephemeral:
        config = config.model_copy(update={"store": None})
    resolved = await run_with_network(
        rule, resolve_secrets(config, connections=connections)
    )
    kwargs = resolved.to_workspace_kwargs(
        discovered=await run_with_network(rule, discover_tools(resolved))
    )
    # Live registrations must reopen managed accounts after their own admission.
    kwargs.pop("connections", None)
    kwargs["workspace_id"] = workspace_id
    kwargs["daemon_id"] = daemon_id
    kwargs["ceilings"] = ceilings
    kwargs["policies"] = list(policies)
    if ephemeral:
        kwargs["store"] = RAMWorkspaceStateStore()
        kwargs["owns_store"] = True
    elif "store" not in kwargs:
        kwargs["store"] = DiskWorkspaceStateStore(state_root)
        kwargs["owns_store"] = True
    ws = Workspace(**kwargs)
    ws.policies.account = owner
    try:
        if tools := machine_tools(resolved):
            await run_with_network(rule, ws.add_tools(tools))
        if max_sessions is not None:
            await ws.ensure_sessions_loaded()
            past = _past_session_cap(ws, max_sessions, "the saved workspace")
            if past is not None:
                raise ValueError(past)
    except BaseException:
        await ws.close()
        raise
    return ws


def _past_session_cap(
    ws: Workspace, cap: int | None, holder: str
) -> str | None:
    """Why ``ws`` holds too many sessions for the server, None when it
    does not; a refusal is counted.

    Args:
        ws (Workspace): the workspace built.
        cap (int | None): the server's ``max_sessions``.
        holder (str): what the sessions came from, for the refusal.
    """
    held = len(ws.list_sessions())
    if cap is None or held <= cap:
        return None
    refused("max_sessions")
    return f"{holder} holds {held} sessions, past max_sessions ({cap})"


def store_key(request: Request, key: str) -> str:
    """The key the caller's snapshot ``key`` has in the store.

    An account's snapshots live under its own prefix, so no account can
    write or load another's by naming its key.

    Args:
        request (Request): the request naming a snapshot.
        key (str): the key the caller gave.
    """
    relative = key.lstrip("/")
    if not is_safe_blob_path(relative):
        raise HttpError(
            ErrorCode.INVALID_VALUE,
            "key must be a relative path inside the snapshot store",
            param="key",
        )
    account = request.state.account
    if account is None:
        return relative
    return f"{ACCOUNTS_DIR}/{quote(account, safe='')}/{relative}"


async def run_capture(
    entry: WorkspaceEntry, capture: Coroutine[Any, Any, T]
) -> T:
    """Run a capture (snapshot, clone) on the workspace's loop.

    A workspace whose lines do not end in time answers 409: cancel them
    and retry.

    Args:
        entry (WorkspaceEntry): the workspace captured.
        capture (Coroutine): the capture to run.
    """
    try:
        return await entry.runner.call(capture)
    except OSError as exc:
        if exc.errno != errno.EBUSY:
            raise
        raise HttpError(ErrorCode.CONFLICT, str(exc)) from exc


def _refuse_id(workspace_id: str | None) -> None:
    """Refuse an id that would name the state root, not a workspace, or
    that breaks the rule every name a caller gives keeps.

    Args:
        workspace_id (str | None): the id the request names, if any.
    """
    if workspace_id is None:
        return
    try:
        check_name("workspace id", workspace_id)
    except ValueError as exc:
        raise loader_error(exc) from exc
    if workspace_id in DOT_IDS:
        raise HttpError(
            ErrorCode.INVALID_VALUE,
            "id must not be . or ..",
            param="id",
        )


async def _connection_view(
    request: Request, config: dict[str, Any], *, stopped: bool = False
) -> tuple[dict[str, Any], dict[str, dict[str, str]]]:
    """Expand public destinations for policy and stopped workspace details.

    Args:
        request (Request): the caller and resource store.
        config (dict[str, Any]): the unexpanded workspace or live tools.
        stopped (bool): show just the mounts, even if a connection is gone.
    """
    targets: dict[str, dict[str, str]] = {}
    view = config.copy()
    store = request.app.state.resources
    if stopped and request.app.state.registry.accounts_required:
        return view, targets
    for section in ("mounts",) if stopped else ("mounts", "tools"):
        blocks = config.get(section)
        if not isinstance(blocks, dict):
            continue
        expanded = {}
        for key, block in blocks.items():
            if not isinstance(block, dict):
                continue
            name = block.get("connection")
            if not isinstance(name, str):
                continue
            if stopped and block.get("vfs") is not None:
                continue
            require_one_account(request)
            try:
                if name not in targets:
                    targets[name] = await store.connection_target(name)
                fields = targets[name]
                options = block.get("config", {})
                deferred = (
                    options.get("from") == STRUKTO
                    and options.get("ref")
                    and is_config_pointer(options)
                )
                settings = {} if deferred else options
                if section == "mounts":
                    target = mount_target(
                        name,
                        fields["type"],
                        fields,
                        block.get("vfs"),
                        settings,
                    )
                else:
                    source = block["source"]
                    if isinstance(source, dict):
                        for kind in ("mcp", "openapi"):
                            if isinstance(source.get(kind), dict):
                                source = kind
                                break
                    target = tool_target(
                        name, fields["type"], fields, source, settings
                    )
                if deferred:
                    target["config"].update(options)
                if not target["config"] and "config" not in block:
                    del target["config"]
                expanded[key] = {**block, **target}
            except (ResourceError, ValueError) as exc:
                if stopped:
                    logger.debug(
                        "mirage: a stopped mount's connection could not be read: %s",
                        exc,
                    )
                    continue
                if isinstance(exc, ResourceError):
                    if exc.code == "not_found":
                        raise HttpError(
                            ErrorCode.INVALID_REQUEST,
                            f"unknown connection {name!r}",
                        ) from exc
                    raise store_refusal(exc) from exc
                raise loader_error(exc) from exc
        if expanded:
            view[section] = {**blocks, **expanded}
    return view, targets


async def _admit(request: Request, config: dict[str, Any]) -> None:
    """Refuse a workspace the server's policies refuse, before any of it
    is built or any secret it names is read.

    Args:
        request (Request): the request, for the registry and its account.
        config (dict[str, Any]): the public connection view or a clone/load override.

    Raises:
        HttpError: 403 with the refusal's reason.
    """
    # The SDK's shorthand must not introduce credentials after admission
    # has checked the public backend fields.
    mounts = config.get("mounts")
    if isinstance(mounts, dict):
        for block in mounts.values():
            if not isinstance(block, dict):
                continue
            vfs, settings = block.get("vfs"), block.get("config")
            if (
                isinstance(vfs, str)
                and isinstance(settings, dict)
                and sdk_mount_auth(vfs, settings)
            ):
                raise HttpError(
                    ErrorCode.INVALID_REQUEST,
                    "SDK mount auth is unavailable here; use a connection",
                )
    refused = await request.app.state.registry.refusal(
        config, request.state.account
    )
    if refused is not None:
        raise HttpError(ErrorCode.POLICY_REFUSED, refused.reason)


def config_digest(config: WorkspaceConfig) -> str:
    """A stable fingerprint of the config a workspace was created from.

    Args:
        config (WorkspaceConfig): the config, its secret pointers unresolved.

    Returns:
        str: the SHA-256 of its canonical JSON.
    """
    canonical = json.dumps(config.model_dump(mode="json"), sort_keys=True)
    return hashlib.sha256(canonical.encode()).hexdigest()


async def _config_of(
    req: CreateWorkspaceRequest, request: Request
) -> tuple[WorkspaceConfig, dict[str, Any]]:
    """The config a create builds, checked and as written: the body's own,
    or a copy of the named template's, so a later edit of the template
    leaves the workspace as it is.

    Args:
        req (CreateWorkspaceRequest): the create's body.
        request (Request): the HTTP request, for its JSON and the store.

    Raises:
        HttpError: 400 for both or neither, 404 for an unknown
            template, 501 for a template on a server of many accounts.
    """
    if req.template is None:
        if req.config is None:
            raise HttpError(
                ErrorCode.INVALID_REQUEST, "give a template or a config"
            )
        return req.config, (await request.json())["config"]
    if req.config is not None:
        raise HttpError(
            ErrorCode.INVALID_REQUEST, "give a template or a config, not both"
        )
    require_one_account(request)
    return await template_config(request, req.template)


async def template_config(
    request: Request, ref: str
) -> tuple[WorkspaceConfig, dict[str, Any]]:
    """Load and check a saved template the caller is authorized to use.

    Args:
        request (Request): the HTTP request, for the app's store.
        ref (str): the saved template name.
    """
    with stored(request) as store:
        template = await store.get_template(ref)
    try:
        config = check_config(template.config)
    except ValueError as e:
        raise loader_error(e, ("config",)) from e
    if config.workspace_id is not None:
        raise HttpError(ErrorCode.INVALID_REQUEST, NO_WORKSPACE_ID)
    return config, template.config


async def create_sandbox_workspace(
    request: Request, response: Response
) -> WorkspaceEntry:
    saved = None
    if not request.app.state.registry.accounts_required:
        try:
            saved = await template_config(request, e2b.BASE_TEMPLATE)
        except HttpError as exc:
            if exc.code != ErrorCode.NOT_FOUND:
                raise
            logger.debug("using the built-in E2B base because %s", exc.message)
    if saved is None:
        written = {
            "mode": "read",
            "mounts": {e2b.HOME: {"vfs": "ram", "mode": "write"}},
            "env": {"HOME": e2b.HOME},
        }
        config = check_config(written)
    else:
        config, written = saved
    entry = await open_workspace(
        request, response, new_workspace_id(), config, written, ephemeral=True
    )
    if request.app.state.registry.draining:
        await request.app.state.registry.remove(entry.id)
        raise HttpError(ErrorCode.SHUTTING_DOWN, "server is shutting down")
    return entry


async def _with_saved(
    request: Request,
    config: WorkspaceConfig,
    written: dict[str, Any],
    targets: dict[str, dict[str, str]],
) -> tuple[WorkspaceConfig, dict[str, Connection]]:
    """The config a create builds, with the saved entries its pointers
    name filled in and each policy script that names a saved policy given
    its source; after the digest and the policies, which judge the config
    as written and never see a sealed value.

    Args:
        request (Request): the HTTP request, for the app's store.
        config (WorkspaceConfig): the checked config.
        written (dict[str, Any]): the config as written.
        targets (dict[str, dict[str, str]]): destinations policy admitted.

    Raises:
        HttpError: 501 for pointers on a server of many accounts, 400
            for a name that is not saved or a saved value its field cannot
            take.
    """
    refs = secret_refs(written)
    with stored(request) as store:
        named = (
            written
            if request.app.state.registry.accounts_required
            else await with_policies(store, written)
        )
        bindings = connection_refs(written)
        if refs or bindings:
            require_one_account(request)
        if refs:
            config = await with_entries(store, named, refs)
        elif named is not written:
            config = check_config(named)
        return config, await open_connections(store, bindings, targets)


async def open_workspace(
    request: Request,
    response: Response,
    wid: str,
    config: WorkspaceConfig,
    written: dict[str, Any],
    *,
    ephemeral: bool = False,
) -> WorkspaceEntry:
    """Build ``config`` as workspace ``wid``, or answer the live one built
    from it, and keep the config for ``start``.

    Builds of one id run one at a time, so a second of the same config
    answers what the first built, and one of another config is refused
    at once. A held id is answered or refused before its secrets resolve
    or its mounts build, and before a second Workspace opens the live
    one's state; one being deleted or stopped is refused, since its state
    is about to go or is still being written. The server's policies judge
    the config as written before any of it is built.

    Args:
        request (Request): the HTTP request, for the app's registry.
        response (Response): the response, whose status a held id sets.
        wid (str): the workspace id.
        config (WorkspaceConfig): the checked config.
        written (dict[str, Any]): the config as written.
        ephemeral (bool): create a new workspace without keeping state,
            ownership or config across daemon lifetimes.
    """
    registry: WorkspaceRegistry = request.app.state.registry
    digest = config_digest(config)
    async with (
        registry.creating(wid, digest) as admitted,
        registry.changing_connections(connection_refs(written)),
    ):
        if not admitted:
            raise HttpError(
                ErrorCode.ALREADY_EXISTS, "workspace id already exists"
            )
        if wid in registry or registry.removing(wid):
            held = registry.visible(wid, request.state.account)
            if (
                ephemeral
                or held is None
                or registry.removing(wid)
                or held.config_digest != digest
            ):
                raise HttpError(
                    ErrorCode.ALREADY_EXISTS, "workspace id already exists"
                )
            response.status_code = 200
            return held
        view, targets = await _connection_view(request, written)
        await _admit(request, view)
        try:
            rule = registry.rule_for(config.network)
        except ValueError as exc:
            raise refused_build(exc, "config could not be built") from exc
        built, connections = await run_with_network(
            rule, _with_saved(request, config, written, targets)
        )
        restored: list[Policy] = []

        # The server's policies judge a machine-run MCP server's command
        # at create as they judge it live, before any of it starts.
        async def construct(daemon_id: str | None) -> Workspace:
            async with registry.restoring() as policies:
                restored.extend(policies)
                return await _construct(
                    built,
                    rule,
                    wid,
                    str(request.app.state.state_root),
                    daemon_id,
                    registry.max_sessions,
                    registry.ceilings,
                    ephemeral=ephemeral,
                    connections=connections,
                    policies=policies,
                    owner=request.state.account,
                )

        async with _claimed(request, wid, ephemeral=ephemeral):
            try:
                state_root = request.app.state.state_root
                runner = await WorkspaceRunner.build(
                    construct(
                        None
                        if ephemeral
                        else await run_blocking(load_daemon_id, state_root)
                    )
                )
            except (
                FileNotFoundError,
                ImportError,
                PolicyDenied,
                SecretsError,
                ValueError,
                TypeError,
            ) as e:
                # Config mistakes (a wasi build dir that does not exist, an
                # unknown runtime option, a missing runtime extra, a
                # `secrets:` block naming a source the host cannot resolve)
                # are the caller's to fix, not a 500, and so is an MCP
                # server's command the config's own policy refuses.
                raise refused_build(e, "config could not be built")
            try:
                for prefix, (
                    backend,
                    mountpoint,
                ) in config.kernel_mounts().items():
                    await run_blocking(
                        runner.ws.add_fuse_mount,
                        prefix,
                        mountpoint,
                        backend=backend,
                    )
                if registry.draining:
                    raise _shutting_down()
                before = None
                if not ephemeral:
                    before = await _keep_config(request, wid, written)
                # Keeping the config is the last wait, and a server told
                # to stop during it would register a workspace that goes
                # down with it. Asked in the turn that registers, so no
                # shutdown comes between; the id keeps the config it had.
                if registry.draining:
                    if before is not None:
                        await registry.save_config(wid, before)
                    elif not ephemeral:
                        await registry.drop_config(wid)
                    raise _shutting_down()
                entry = registry.add(
                    runner,
                    workspace_id=wid,
                    owner=request.state.account,
                    restored_with=restored,
                    ephemeral=ephemeral,
                )
                entry.track_connections(written)
                if not ephemeral:
                    entry.config_digest = digest
            except ValueError as e:
                await runner.stop()
                raise HttpError(ErrorCode.CONFLICT, str(e))
            except BaseException:
                # A cancelled create stops the runner too: nothing else
                # holds it before it is registered.
                await runner.stop()
                raise
        return entry


@router.post("", response_model=WorkspaceDetail, status_code=201)
async def create_workspace(
    req: CreateWorkspaceRequest,
    request: Request,
    response: Response,
    explain: bool = Query(False),
) -> WorkspaceDetail | Response:
    """Create a workspace, or answer the live one created from this config.

    Creating is idempotent for one config: an id already held by a
    workspace created from an identical config answers that workspace
    with 200, so a client that names its workspace can run again and
    reach it; an id held by anything else is refused with 409. The
    server's policies judge the config as written (``pre_workspace``)
    before any of it is built: a refusal is 403 with its reason, and
    ``explain`` answers what they say without creating anything.

    Args:
        req (CreateWorkspaceRequest): the config or a template's name,
            and an optional id.
        request (Request): the HTTP request, for the app's registry.
        response (Response): the response, whose status a held id sets.
        explain (bool): answer what the server's policies say instead.

    Returns:
        WorkspaceDetail | Response: the created or the matching live
            workspace, or the explanation.
    """
    registry = request.app.state.registry
    config, written = await _config_of(req, request)
    if explain:
        view, _ = await _connection_view(request, written)
        said = await registry.explanation(view, request.state.account)
        return JSONResponse(content=explanation_to_dict(said))
    # The registry id and the state-store scope must be the same identity,
    # so resolve it before construction: explicit REST id, then the
    # config's workspace_id, then a fresh mint.
    wid = (
        req.id
        if req.id is not None
        else config.workspace_id or new_workspace_id()
    )
    _refuse_id(wid)
    return await make_detail(
        await open_workspace(request, response, wid, config, written)
    )


@router.get("", response_model=WorkspaceList)
async def list_workspaces(request: Request) -> WorkspaceList:
    """The running workspaces, then the stopped ones.

    Args:
        request (Request): the request, for the registry and its account.
    """
    registry = request.app.state.registry
    account = request.state.account
    briefs = [
        make_brief(e)
        for e in registry.list()
        if registry.visible(e.id, account) is not None
    ]
    # One that stops while this reads is listed once, as it was first read.
    listed = {brief.id for brief in briefs}
    for wid in await registry.stopped_ids(account):
        if wid in listed:
            continue
        kept = await _kept(request, wid)
        if kept is not None:
            briefs.append(make_stopped_brief(wid, kept[1]))
    return WorkspaceList(items=briefs)


@router.get("/{workspace_id}", response_model=WorkspaceDetail)
async def get_workspace(
    workspace_id: str, request: Request, verbose: bool = Query(False)
) -> WorkspaceDetail:
    registry = request.app.state.registry
    entry = registry.visible(workspace_id, request.state.account)
    if entry is None:
        kept = await _kept(request, workspace_id)
        if kept is None:
            raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
        config, created_at = kept
        view, _ = await _connection_view(request, config, stopped=True)
        return make_stopped_detail(workspace_id, view, created_at)
    # A workspace being deleted keeps its id until the deletion is done,
    # but its runner has stopped answering: it is gone to a reader.
    if registry.removing(workspace_id):
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    return await make_detail(entry, verbose=verbose)


@router.get("/{workspace_id}/settings")
async def get_workspace_settings(
    workspace_id: str, request: Request
) -> WorkspaceSettings:
    """Return only the effective settings, including for a stopped workspace."""
    registry: WorkspaceRegistry = request.app.state.registry
    account = request.state.account
    entry = registry.visible(workspace_id, account)
    if registry.removing(workspace_id):
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    if entry is not None:
        return await entry.runner.call(entry.runner.ws.get_settings())
    saved = await registry.saved_config(workspace_id, account)
    if saved is None:
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    return WorkspaceSettings.from_config(saved)


@router.patch("/{workspace_id}/settings")
async def update_workspace_settings(
    workspace_id: str, patch: WorkspaceSettingsPatch, request: Request
) -> WorkspaceSettings:
    """Serialize partial updates with creates and save before publishing."""
    registry: WorkspaceRegistry = request.app.state.registry
    account = request.state.account
    async with registry.creating(workspace_id, "settings") as admitted:
        if not admitted or registry.removing(workspace_id):
            raise HttpError(
                ErrorCode.WORKSPACE_BUSY,
                "workspace is starting or stopping; try again",
            )
        entry = registry.visible(workspace_id, account)
        saved = await registry.saved_config(
            workspace_id, account, include_live=True
        )
        if entry is None and saved is None:
            raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
        if entry is None:
            current = WorkspaceSettings.from_config(saved or {})
        else:
            current = await entry.runner.call(entry.runner.ws.get_settings())
        settings = WorkspaceSettings.from_config(
            patch.apply(current.model_dump())
        )
        written = (
            patch.apply(saved) if saved is not None else settings.model_dump()
        )
        view, _ = await _connection_view(request, written)
        await _admit(request, view)
        if registry.draining:
            raise _shutting_down()
        if saved is not None:
            try:
                digest = config_digest(check_config(written))
            except ValueError as exc:
                raise loader_error(exc, ("config",)) from exc
            await registry.save_config(workspace_id, written)
            if entry is not None:
                entry.config_digest = digest
        if entry is None:
            return settings
        return await entry.runner.call(
            entry.runner.ws.update_settings(
                code_mode=settings.code_mode,
                code_mode_limits=settings.code_mode_limits,
            )
        )


@router.get(
    "/{workspace_id}/logs",
    response_model=LogPage,
    responses={
        200: {
            "content": {"application/x-ndjson": {"schema": {"type": "string"}}}
        }
    },
)
async def workspace_logs(
    workspace_id: str,
    request: Request,
    session: str | None = Query(None),
    limit: str = Query("50"),
    after: str | None = Query(None),
    format: str = Query("json"),
) -> LogPage | Response:
    """Read completed commands, newest first, or export their records.

    Args:
        workspace_id (str): workspace ID.
        request (Request): registry request.
        session (str | None): session filter.
        limit (str): page size, 1-200.
        after (str | None): opaque pagination cursor.
        format (str): jsonl requests an export; otherwise JSON.
    """
    entry = require_entry(request, workspace_id)
    if request.app.state.registry.removing(workspace_id):
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    try:
        selected_session = session_filter(session)
        if format != "jsonl":
            log_page([], limit, after)
    except ValueError as exc:
        raise loader_error(exc) from exc
    records = await entry.runner.call(
        entry.runner.ws.observer.events(selected_session)
    )
    logs = await run_blocking(completed_logs, records)
    if format == "jsonl":
        return StreamingResponse(
            log_lines(logs),
            media_type="application/x-ndjson",
            headers={"Content-Disposition": log_attachment(workspace_id)},
        )
    return await run_blocking(log_page, logs, limit, after)


@router.delete("/{workspace_id}", status_code=204, response_model=None)
async def delete_workspace(workspace_id: str, request: Request) -> Response:
    """Delete the workspace, running or stopped: its state, config and
    owner go.

    Args:
        workspace_id (str): the workspace.
        request (Request): the request, for the registry and its account.
    """
    registry = request.app.state.registry
    if registry.visible(workspace_id, request.state.account) is None:
        kept = await _kept(request, workspace_id)
        if kept is None:
            raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
        store = _store_of(request, kept[0])
        try:
            forgot = await registry.forget(
                workspace_id, request.state.account, kept[0], store
            )
        finally:
            await store.close()
        if forgot is Forget.GONE:
            raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
        if forgot is Forget.HELD:
            raise HttpError(
                ErrorCode.WORKSPACE_BUSY,
                "workspace is running on another server",
            )
        if forgot is Forget.BUSY:
            raise HttpError(
                ErrorCode.WORKSPACE_BUSY,
                "workspace is starting or stopping; try again",
            )
        return Response(status_code=204)
    try:
        await registry.remove(workspace_id)
    except Exception as exc:
        logger.error("mirage: workspace delete failed", exc_info=exc)
        raise HttpError(ErrorCode.INTERNAL, INTERNAL_MESSAGE) from exc
    return Response(status_code=204)


@router.post("/{workspace_id}/stop", response_model=StopWorkspaceResponse)
async def stop_workspace(
    workspace_id: str, request: Request
) -> StopWorkspaceResponse:
    """Stop the workspace and keep its state and config for ``start``.

    A stopped workspace answers as it is, so a stop can be repeated.

    Args:
        workspace_id (str): the workspace.
        request (Request): the request, for the registry and its account.
    """
    registry = request.app.state.registry
    account = request.state.account
    live = registry.visible(workspace_id, account) is not None
    if not live and not await is_stopped(request, workspace_id):
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    if live or registry.removing(workspace_id):
        await registry.stop(workspace_id)
    return StopWorkspaceResponse(
        id=workspace_id, stopped_at=ms_to_rfc3339(time.time() * 1000)
    )


@router.post("/{workspace_id}/start", response_model=WorkspaceDetail)
async def start_workspace(
    workspace_id: str, request: Request, response: Response
) -> WorkspaceDetail:
    """Start a stopped workspace from the config it was created with, over
    the state it kept; a running one answers as it is.

    The server's policies judge the config again, and the secrets and
    saved entries it names are read again, so a rotated secret is picked
    up.

    Args:
        workspace_id (str): the workspace.
        request (Request): the request, for the registry and its account.
        response (Response): the response, whose status a held id sets.
    """
    registry = request.app.state.registry
    account = request.state.account
    held = registry.visible(workspace_id, account)
    if held is not None and not registry.removing(workspace_id):
        return await make_detail(held)
    written = await registry.saved_config(workspace_id, account)
    if written is None:
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    try:
        config = check_config(written)
    except ValueError as e:
        raise loader_error(e, ("config",)) from e
    return await make_detail(
        await open_workspace(request, response, workspace_id, config, written)
    )


@router.post("/{workspace_id}/cancel", response_model=CancelLinesResponse)
async def cancel_workspace_lines(
    workspace_id: str, request: Request
) -> CancelLinesResponse:
    """Cancel every session's running and queued lines; all stay open."""
    entry = require_entry(request, workspace_id)
    canceled = await entry.runner.call(entry.runner.ws.cancel())
    return CancelLinesResponse(canceled=canceled)


@router.post("/{workspace_id}/kill", response_model=KillJobsResponse)
async def kill_workspace_jobs(
    workspace_id: str, request: Request
) -> KillJobsResponse:
    """Kill every session's background jobs and runners."""
    entry = require_entry(request, workspace_id)
    killed = await entry.runner.call(entry.runner.ws.kill())
    return KillJobsResponse(killed=killed)


@router.post("/{workspace_id}/tools", status_code=204, response_model=None)
async def add_tools(
    workspace_id: str, req: AddToolsRequest, request: Request
) -> Response:
    """Add tools to the running workspace without changing its saved config.

    Args:
        workspace_id (str): the workspace to update.
        req (AddToolsRequest): the tools to install.
        request (Request): the HTTP request, for the caller and raw config.
    """
    await _install_workspace_tools(
        request, workspace_id, await request.json(), req
    )
    return Response(status_code=204)


async def add_workspace_tools(
    request: Request, workspace_id: str, written: dict[str, Any]
) -> None:
    """Validate and install tools supplied outside the typed HTTP route.

    Args:
        request (Request): the request carrying the caller and registry.
        workspace_id (str): the workspace to update.
        written (dict[str, Any]): the tools document as supplied.
    """
    try:
        req = AddToolsRequest.model_validate(written)
    except ValidationError as exc:
        raise loader_error(exc) from exc
    await _install_workspace_tools(request, workspace_id, written, req)


async def _install_workspace_tools(
    request: Request,
    workspace_id: str,
    written: dict[str, Any],
    req: AddToolsRequest,
) -> None:
    entry = require_entry(request, workspace_id)
    ws = entry.runner.ws
    tools = req.tools
    try:
        check_tools(
            tools, {handle.name for handle in ws.machine_table.handles()}
        )
    except ValueError as exc:
        raise loader_error(exc) from exc
    bindings = connection_refs(written)
    registry: WorkspaceRegistry = request.app.state.registry
    async with registry.changing_connections(bindings):
        view, targets = await _connection_view(request, written)
        await _admit(request, view)
        secrets: dict[str, SecretSource] = {}
        refs = secret_refs(written)
        connections: dict[str, Connection] = {}
        if refs or bindings:
            require_one_account(request)
            store = request.app.state.resources
            try:
                if refs:
                    inlined, secrets = await open_entries(store, written, refs)
                    tools = AddToolsRequest.model_validate(inlined).tools
                connections = await run_with_network(
                    ws.registry.network,
                    open_connections(store, bindings, targets),
                )
            except ValidationError as exc:
                raise loader_error(exc) from exc
            except ResourceError as exc:
                raise store_refusal(exc) from exc
        if not entry.accepting_jobs:
            raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")

        async def add() -> None:
            await run_with_network(
                ws.registry.network,
                ws.add_tools(tools, secrets=secrets, connections=connections),
            )
            entry.track_connections(written)

        try:
            await entry.runner.call(add())
        except Exception as exc:
            raise refused_build(exc, "tools could not be added") from exc


@router.delete(
    "/{workspace_id}/tools/{name}", status_code=204, response_model=None
)
async def remove_tool(
    workspace_id: str, name: str, request: Request
) -> Response:
    """Remove one source from the running workspace.

    Args:
        workspace_id (str): the workspace to update.
        name (str): the source key under ``tools``.
        request (Request): the HTTP request, for the caller and registry.
    """
    await remove_workspace_tool(request, workspace_id, name)
    return Response(status_code=204)


async def remove_workspace_tool(
    request: Request, workspace_id: str, name: str
) -> None:
    """Remove a live tool source from the caller's workspace.

    Args:
        request (Request): the request carrying the caller and registry.
        workspace_id (str): the workspace to update.
        name (str): the source key under tools.
    """
    entry = require_entry(request, workspace_id)
    if not entry.accepting_jobs:
        raise HttpError(ErrorCode.NOT_FOUND, "workspace not found")
    ws = entry.runner.ws
    ref = entry.tool_connections.get(name)

    async def remove() -> None:
        install = ws.registry.tools.by_source(name)
        if install is None:
            raise ToolNotFoundError(f"tool {name!r} is not installed")
        if entry.tool_connections.get(name) != ref:
            raise HttpError(
                ErrorCode.CONFLICT, "tool connection changed during removal"
            )
        if ref is not None:
            entry.retiring_connections[id(install)] = ref
        try:
            await run_with_network(ws.registry.network, ws.remove_tool(name))
        finally:
            entry.retiring_connections.pop(id(install), None)
            if ws.registry.tools.by_source(name) is None:
                entry.tool_connections.pop(name, None)

    registry = request.app.state.registry
    try:
        async with registry.changing_connections([ref] if ref else []):
            await entry.runner.call(remove())
    except ToolNotFoundError as exc:
        raise HttpError(ErrorCode.NOT_FOUND, "tool source not found") from exc


@router.put("/{workspace_id}/profiles/{name}")
async def set_profile(
    workspace_id: str, name: str, profile: SessionProfile, request: Request
) -> dict[str, str]:
    """Define a named profile on the live workspace, or replace it.

    Only the live table changes: a session moves when it is updated
    onto the name, and the workspace's config is never rewritten.

    Args:
        workspace_id (str): the workspace.
        name (str): the profile's name.
        profile (SessionProfile): the document, as a config's
            ``profiles`` entry states it.
        request (Request): the HTTP request, for the app's registry.
    """
    entry = require_entry(request, workspace_id)

    async def define() -> None:
        entry.runner.ws.set_profile(name, doc)

    try:
        doc = _load_profile_policy(profile)
        await entry.runner.call(define())
    except (OSError, ValueError, PolicyError, SecretsError) as exc:
        raise loader_error(exc) from exc
    return {"name": name}


@router.post(
    "/{workspace_id}/clone", response_model=WorkspaceDetail, status_code=201
)
async def clone_workspace(
    workspace_id: str, req: CloneWorkspaceRequest, request: Request
) -> WorkspaceDetail:
    registry = request.app.state.registry
    src_entry = require_entry(request, workspace_id)
    _refuse_id(req.id)
    if req.id is not None and req.id in registry:
        raise HttpError(
            ErrorCode.ALREADY_EXISTS, "workspace id already exists"
        )
    wid = req.id or new_workspace_id()
    await _admit(request, req.override or {})
    mounts = src_entry.mount_connections.copy()
    reserved = set(mounts.values()) | set(src_entry.tool_connections.values())
    captured: dict[str, str] = {}

    def capture_tools(names: Iterable[str]) -> None:
        for name in names:
            ref = src_entry.tool_connections.get(name)
            if ref is None:
                continue
            if ref not in reserved:
                raise HttpError(
                    ErrorCode.CONFLICT, "tool connections changed during clone"
                )
            captured[name] = ref

    async with (
        registry.changing_connections(sorted(reserved)),
        _building(request, wid),
    ):
        try:
            new_ws = await run_capture(
                src_entry,
                run_with_network(
                    registry.rule_for(src_entry.runner.ws.network),
                    clone_workspace_with_override(
                        src_entry.runner.ws,
                        req.override,
                        capture_tools=capture_tools,
                    ),
                ),
            )
        except (SecretsError, ValueError) as e:
            # An override naming a source the host cannot resolve, or a
            # block the schema refuses, is the caller's mistake -- the
            # answer create, load and the historical clone already give.
            raise refused_build(e, "override could not be built")
        if registry.draining:
            await new_ws.close()
            raise _shutting_down()
        try:
            entry = registry.add(
                new_ws, workspace_id=wid, owner=request.state.account
            )
        except ValueError as e:
            await new_ws.close()
            raise HttpError(ErrorCode.CONFLICT, str(e))
        entry.inherit_connections(mounts, captured, req.override)
        await registry.drop_config(wid)
    return await make_detail(entry)


@router.get("/{workspace_id}/snapshot")
async def download_snapshot(workspace_id: str, request: Request) -> Response:
    entry = require_entry(request, workspace_id)
    buffer = io.BytesIO()
    await run_capture(entry, entry.runner.ws.snapshot(buffer))
    return Response(content=buffer.getbuffer(), media_type="application/x-tar")


@router.post(
    "/{workspace_id}/snapshot", response_model=SnapshotWorkspaceResponse
)
async def snapshot_workspace(
    workspace_id: str, req: SnapshotWorkspaceRequest, request: Request
) -> SnapshotWorkspaceResponse:
    entry = require_entry(request, workspace_id)
    store = _snapshot_store(request)
    size = await run_capture(
        entry, entry.runner.ws.snapshot(store_key(request, req.key), s3=store)
    )
    return SnapshotWorkspaceResponse(id=workspace_id, key=req.key, size=size)


@router.post("/load", response_model=WorkspaceDetail, status_code=201)
async def load_workspace(request: Request) -> WorkspaceDetail:
    registry = request.app.state.registry
    content_type = request.headers.get("content-type", "")
    tar: io.BytesIO | None = None
    if content_type.startswith("multipart/"):
        req, tar = await _read_load_body(request, content_type)
    else:
        req = _parse_load_request(await request.body())
        if req.key is None:
            raise HttpError(
                ErrorCode.INVALID_REQUEST,
                "load needs a 'key' or an uploaded 'snapshot' part",
            )
    _refuse_id(req.id)
    if req.id is not None and req.id in registry:
        raise HttpError(
            ErrorCode.ALREADY_EXISTS, "workspace id already exists"
        )
    await _admit(request, req.override or {})
    store: S3Config | None = None
    source: Any = tar
    if tar is None and req.key is not None:
        store = _snapshot_store(request)
        source = store_key(request, req.key)
    wid = req.id or new_workspace_id()
    # What the snapshot holds is built under the server's network; its own
    # setting is not known until it is read.
    rule = registry.rule_for()
    async with _building(request, wid):
        # A snapshot never carries the `secrets:` block, the deployment's
        # credentials, so a restored pointer at a declared instance needs
        # it named here. It passes through as it arrived, even when it is
        # not a mapping: the constructor is the one place that judges it.
        secrets = req.override.get("secrets") if req.override else None
        try:
            # An override mount's credential may be a pointer at one of
            # these declarations; a container the constructor will reject
            # is left for it to reject.
            mounts = await run_with_network(
                rule, build_override_mounts(req.override, secrets)
            )
            system_time = override_system_time(req.override)
            tools = override_tools(req.override)
        except (KeyError, TypeError, ValueError, SecretsError) as e:
            # An override naming a VFS the daemon cannot build (an
            # unknown name, an unloadable ref, a ref that is not a VFS,
            # a secrets source it cannot resolve) is the caller's mistake,
            # the answer the TypeScript daemon gives too.
            raise refused_build(e, "override could not be built")
        restored: list[Policy] = []

        # The snapshot's saved values meet the server's policies as a live
        # write does, before any of them lands; the restore runs on the
        # loop the workspace will run on.
        async def restore() -> Workspace:
            async with registry.restoring() as policies:
                restored.extend(policies)
                ws = await run_with_network(
                    rule,
                    Workspace.load(
                        source,
                        mounts=mounts,
                        secrets=secrets,
                        s3=store,
                        max_snapshot_bytes=MAX_SNAPSHOT_BYTES,
                        max_snapshot_encoded_bytes=MAX_SNAPSHOT_PART,
                        policies=policies,
                        ceilings=registry.ceilings,
                        system_time=system_time,
                        tools=tools or None,
                    ),
                )
            past = _past_session_cap(ws, registry.max_sessions, "the snapshot")
            if past is not None:
                await ws.close()
                raise ValueError(past)
            return ws

        try:
            runner = await WorkspaceRunner.build(restore())
        except PolicyDenied as e:
            raise HttpError(
                ErrorCode.POLICY_REFUSED,
                e.decision.reason if e.decision is not None else str(e),
                decision=decision_to_dict(e.decision),
            )
        except FileNotFoundError:
            raise HttpError(
                ErrorCode.INVALID_VALUE,
                "key names no snapshot",
                param="key",
            )
        except (SecretsError, ValueError, KeyError) as e:
            # A secrets override naming an unknown source, or one whose
            # optional dependency is absent, is a bad request like any
            # other override the deployment got wrong; so is an upload
            # that is not a snapshot.
            raise refused_build(e, "snapshot could not be loaded")
        if registry.draining:
            await runner.stop()
            raise _shutting_down()
        try:
            entry = registry.add(
                runner,
                workspace_id=wid,
                owner=request.state.account,
                restored_with=restored,
            )
        except ValueError as e:
            await runner.stop()
            raise HttpError(ErrorCode.CONFLICT, str(e))
        await registry.drop_config(wid)
    return await make_detail(entry)


def _snapshot_store(request: Request) -> S3Config:
    """The S3-like store the server was given for snapshots.

    Args:
        request (Request): the request, for the app's store.

    Returns:
        S3Config: the store.

    Raises:
        HttpError: 400 when the server has none.
    """
    store: S3Config | None = request.app.state.snapshot_store
    if store is None:
        raise HttpError(
            ErrorCode.INVALID_REQUEST, "this server has no snapshot store"
        )
    return store


def _parse_load_request(body: bytes) -> LoadWorkspaceRequest:
    try:
        data = json.loads(body or b"{}")
    except ValueError as e:
        raise HttpError(ErrorCode.INVALID_JSON, "body must be JSON") from e
    try:
        return LoadWorkspaceRequest.model_validate(data)
    except ValidationError as e:
        raise validation_error(e.errors(include_url=False)) from e


async def _read_load_body(
    request: Request, content_type: str
) -> tuple[LoadWorkspaceRequest, io.BytesIO]:
    """Read an uploaded snapshot: a ``request`` part, then the tar.

    The tar is held in memory, never spooled to the server's disk, up to
    ``MAX_SNAPSHOT_PART`` bytes.

    Args:
        request (Request): the load request.
        content_type (str): its ``Content-Type`` header.

    Returns:
        tuple[LoadWorkspaceRequest, io.BytesIO]: the request and the tar.

    Raises:
        HttpError: 400 for a body without both parts, or with a
            ``key``; 413 for an oversized part.
    """
    name = b""
    body = bytearray()
    tar = io.BytesIO()
    seen: set[bytes] = set()
    async for event, data in part_events(request.stream(), content_type):
        if event is PartEvent.BEGIN:
            name = data
            # The daemon routes a load by its first request part alone.
            if name == b"request" and name in seen:
                raise HttpError(
                    ErrorCode.INVALID_REQUEST,
                    "multipart body has more than one 'request' part",
                )
            seen.add(name)
        elif event is PartEvent.DATA and name == b"request":
            body += data
            if len(body) > MAX_REQUEST_PART:
                raise HttpError(ErrorCode.TOO_LARGE, "request part too large")
        elif event is PartEvent.DATA and name == b"snapshot":
            tar.write(data)
            if tar.tell() > MAX_SNAPSHOT_PART:
                raise HttpError(ErrorCode.TOO_LARGE, "snapshot part too large")
    if b"snapshot" not in seen:
        raise HttpError(
            ErrorCode.INVALID_REQUEST, "multipart body missing 'snapshot' part"
        )
    req = _parse_load_request(bytes(body))
    if req.key is not None:
        raise HttpError(
            ErrorCode.INVALID_REQUEST,
            "load takes a 'key' or an uploaded 'snapshot', not both",
        )
    tar.seek(0)
    return req, tar
