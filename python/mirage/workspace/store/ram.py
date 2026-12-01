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

from mirage.execution.base import ExecutionStore
from mirage.execution.ram import RAMExecutionStore
from mirage.observe.store import ObserverStore, RAMObserverStore
from mirage.workspace.mount.namespace import NamespaceStore, RAMNamespaceStore
from mirage.workspace.record.types import generation_of
from mirage.workspace.store.base import WorkspaceFields, WorkspaceStateStore


class RAMWorkspaceStateStore(WorkspaceStateStore):
    """WorkspaceStateStore held in process memory (the default).

    Durability equals the process lifetime; snapshots remain the only
    persistence. Redis-backed workspaces pass a RedisWorkspaceStateStore
    instead and survive restarts / share state across processes.
    """

    outlives_process = False

    def __init__(
        self,
        *,
        namespace: WorkspaceStateStore | None = None,
        logs: WorkspaceStateStore | None = None,
        sessions: WorkspaceStateStore | None = None,
        execution: WorkspaceStateStore | None = None,
    ) -> None:
        super().__init__(
            namespace=namespace,
            logs=logs,
            sessions=sessions,
            execution=execution,
        )
        self._namespaces: dict[str, RAMNamespaceStore] = {}
        self._observers: dict[str, RAMObserverStore] = {}
        self._sessions: dict[str, RAMNamespaceStore] = {}
        self._execution: dict[str, RAMExecutionStore] = {}
        self._meta: dict[str, WorkspaceFields] = {}

    def _make_namespace(self, workspace_id: str) -> NamespaceStore:
        if workspace_id not in self._namespaces:
            self._namespaces[workspace_id] = RAMNamespaceStore()
        return self._namespaces[workspace_id]

    def _make_observer(self, workspace_id: str) -> ObserverStore:
        if workspace_id not in self._observers:
            self._observers[workspace_id] = RAMObserverStore()
        return self._observers[workspace_id]

    def _make_sessions(self, workspace_id: str) -> NamespaceStore:
        if workspace_id not in self._sessions:
            self._sessions[workspace_id] = RAMNamespaceStore()
        return self._sessions[workspace_id]

    def _make_execution(self, workspace_id: str) -> ExecutionStore:
        if workspace_id not in self._execution:
            self._execution[workspace_id] = RAMExecutionStore()
        return self._execution[workspace_id]

    async def _load_meta(self, workspace_id: str) -> WorkspaceFields | None:
        fields = self._meta.get(workspace_id)
        return dict(fields) if fields is not None else None

    async def _cas_set_meta(
        self,
        workspace_id: str,
        fields: WorkspaceFields,
        expected_generation: int,
    ) -> bool:
        stored = self._meta.get(workspace_id)
        if generation_of(stored) != expected_generation:
            return False
        self._meta[workspace_id] = dict(fields)
        return True

    async def _forget(self, workspace_id: str) -> None:
        self._namespaces.pop(workspace_id, None)
        self._observers.pop(workspace_id, None)
        self._sessions.pop(workspace_id, None)
        self._execution.pop(workspace_id, None)
        self._meta.pop(workspace_id, None)

    async def _close(self) -> None:
        pass
