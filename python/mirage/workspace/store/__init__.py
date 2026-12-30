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

from mirage.utils.loader import lazy_exports
from mirage.workspace.store.base import WorkspaceFields, WorkspaceStateStore
from mirage.workspace.store.constants import DEFAULT_STATE_ROOT
from mirage.workspace.store.disk import DiskWorkspaceStateStore
from mirage.workspace.store.ram import RAMWorkspaceStateStore

__all__ = [
    "DEFAULT_STATE_ROOT",
    "DiskWorkspaceStateStore",
    "RAMWorkspaceStateStore",
    "RedisWorkspaceStateStore",
    "S3WorkspaceStateStore",
    "SqlWorkspaceStateStore",
    "WorkspaceFields",
    "WorkspaceStateStore",
]

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirage.workspace.store.redis": ("RedisWorkspaceStateStore",),
    "mirage.workspace.store.s3": ("S3WorkspaceStateStore",),
    "mirage.workspace.store.sql": ("SqlWorkspaceStateStore",),
}

__getattr__ = lazy_exports(__name__, _EXPORTS)
