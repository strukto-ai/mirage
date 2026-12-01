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

import time
from abc import ABC, abstractmethod
from typing import Any

from mirage.execution.base import ExecutionStore
from mirage.observe.store import ObserverStore
from mirage.workspace.mount.namespace import NamespaceStore
from mirage.workspace.record.types import CAS_MAX_RETRIES, generation_of

# One workspace's metadata record: the JSON-able discovery payload
# (workspace_id, default_session_id, created_at, generation). This is
# what another process reads to find a workspace's sessions and its
# default session before binding to it.
WorkspaceFields = dict[str, Any]


class WorkspaceStateStore(ABC):
    """Provider for a workspace's whole control-plane state.

    One store, five planes, each scoped by workspace id: namespace
    nodes (symlinks, attribute overlays), observer events (command
    history), the session table (mount grants, cwd, env), the
    workspace metadata record (discovery: which sessions exist, which
    is the default), and the execution plane (each session's job list,
    each job's console, the workspace's lease and the processes run
    there). Handing two processes the same store config plus a workspace
    id gives them the same workspace state, which is the seam that lets
    a kernel tier bind a session-bound mountpoint created by another
    daemon, and lets any of them list, wait on and kill a session's
    jobs; the one holding the lease runs them.

    The node table and the session table are two NamespaceStores, the
    observer keeps its ObserverStore and the execution plane its
    ExecutionStore; this
    provider only unifies their construction, connection, and key
    scoping. Per-group overrides (``namespace``, ``logs``, ``sessions``,
    ``execution``) redirect a plane group to a different provider (e.g.
    large command logs to disk while everything else stays on Redis).
    Sessions and metadata form one inseparable group: the
    default-session pointer in the metadata must never live on a
    different server than the session table it points into.
    """

    # Whether what the store holds outlives the process, so a restart after
    # a crash still finds it.
    outlives_process: bool = True

    def __init__(
        self,
        *,
        namespace: "WorkspaceStateStore | None" = None,
        logs: "WorkspaceStateStore | None" = None,
        sessions: "WorkspaceStateStore | None" = None,
        execution: "WorkspaceStateStore | None" = None,
    ) -> None:
        self._namespace_override = namespace
        self._logs_override = logs
        self._sessions_override = sessions
        self._execution_override = execution
        self._closed = False

    def namespace(self, workspace_id: str) -> NamespaceStore:
        """The namespace plane (nodes) for one workspace."""
        target = (
            self._namespace_override
            if self._namespace_override is not None
            else self
        )
        return target._make_namespace(workspace_id)

    def observer(self, workspace_id: str) -> ObserverStore:
        """The observer plane (history events) for one workspace."""
        target = (
            self._logs_override if self._logs_override is not None else self
        )
        return target._make_observer(workspace_id)

    def sessions(self, workspace_id: str) -> NamespaceStore:
        """The session table for one workspace."""
        target = (
            self._sessions_override
            if self._sessions_override is not None
            else self
        )
        return target._make_sessions(workspace_id)

    def execution(self, workspace_id: str) -> ExecutionStore:
        """The execution plane (job lists, consoles, the lease, process
        records) for one workspace."""
        target = (
            self._execution_override
            if self._execution_override is not None
            else self
        )
        return target._make_execution(workspace_id)

    @property
    def meta_outlives_process(self) -> bool:
        """Whether the metadata record outlives the process: the store the
        sessions group lives on decides."""
        return (self._sessions_override or self).outlives_process

    async def load_meta(self, workspace_id: str) -> WorkspaceFields | None:
        """Read one workspace's metadata record; None when never written."""
        target = (
            self._sessions_override
            if self._sessions_override is not None
            else self
        )
        return await target._load_meta(workspace_id)

    async def cas_set_meta(
        self,
        workspace_id: str,
        fields: WorkspaceFields,
        expected_generation: int,
    ) -> bool:
        """Write the metadata record iff its stored generation matches.

        Same optimistic-concurrency contract as NamespaceStore.cas_set: a
        missing record (and a legacy record without the field) counts as
        generation 0, so create-if-absent is ``expected_generation=0``.
        Returns True when the write landed, False on conflict.
        """
        target = self._sessions_override or self
        return await target._cas_set_meta(
            workspace_id, fields, expected_generation
        )

    async def replace_meta(
        self, workspace_id: str, fields: WorkspaceFields
    ) -> WorkspaceFields:
        """CAS-write ``fields`` over the stored record, retrying on
        conflict.

        Ours-wins content (snapshot restore semantics): each attempt
        merges ``fields`` over the stored record, preserves the stored
        ``created_at``, bumps the generation, and retries when another
        writer got there first. Returns the record as written.
        """
        for _ in range(CAS_MAX_RETRIES):
            existing = await self.load_meta(workspace_id)
            stored = existing if existing is not None else {}
            expected = generation_of(existing)
            merged = {
                **stored,
                **fields,
                "created_at": stored.get("created_at", time.time()),
                "generation": expected + 1,
            }
            if await self.cas_set_meta(workspace_id, merged, expected):
                return merged
        raise RuntimeError(
            f"workspace {workspace_id!r} meta kept "
            "conflicting with another writer"
        )

    async def drop(self, workspace_id: str) -> None:
        """Delete everything this store holds for one workspace.

        Deleting a workspace calls this and closing one does not, which
        is what lets a daemon's workspaces survive a restart. Each plane
        is cleared through its own store, then every provider involved
        forgets the workspace (its metadata record and the handles it
        keeps for the id), so a workspace created later under the same
        id starts empty.

        Args:
            workspace_id (str): the workspace to delete.
        """
        await self.namespace(workspace_id).clear()
        await self.observer(workspace_id).clear()
        await self.sessions(workspace_id).clear()
        await self.execution(workspace_id).clear()
        providers = {
            id(provider): provider
            for provider in (
                self,
                self._namespace_override,
                self._logs_override,
                self._sessions_override,
                self._execution_override,
            )
            if provider is not None
        }
        for provider in providers.values():
            await provider._forget(workspace_id)

    async def close(self) -> None:
        """Release connections held by this provider and its overrides."""
        if self._closed:
            return
        self._closed = True
        for override in (
            self._namespace_override,
            self._logs_override,
            self._sessions_override,
            self._execution_override,
        ):
            if override is not None:
                await override.close()
        await self._close()

    @abstractmethod
    def _make_namespace(self, workspace_id: str) -> NamespaceStore:
        """Construct (or return the cached) namespace store for a workspace."""

    @abstractmethod
    def _make_observer(self, workspace_id: str) -> ObserverStore:
        """Construct (or return the cached) observer store for a workspace."""

    @abstractmethod
    def _make_sessions(self, workspace_id: str) -> NamespaceStore:
        """Construct (or return the cached) session store for a workspace."""

    @abstractmethod
    def _make_execution(self, workspace_id: str) -> ExecutionStore:
        """Construct (or return the cached) execution plane for a
        workspace."""

    @abstractmethod
    async def _load_meta(self, workspace_id: str) -> WorkspaceFields | None:
        """Backend read of one metadata record."""

    @abstractmethod
    async def _cas_set_meta(
        self,
        workspace_id: str,
        fields: WorkspaceFields,
        expected_generation: int,
    ) -> bool:
        """Backend conditional write of one metadata record."""

    @abstractmethod
    async def _forget(self, workspace_id: str) -> None:
        """Backend delete of one workspace's metadata record and handles."""

    @abstractmethod
    async def _close(self) -> None:
        """Release this provider's own connections."""
