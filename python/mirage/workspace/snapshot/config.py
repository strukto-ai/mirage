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

from dataclasses import dataclass, field
from typing import Any, NotRequired, TypedDict, cast
from urllib.parse import urlsplit

from mirage.cache.file.config import CacheConfig
from mirage.cache.index.config import IndexConfig, IndexType, RedisIndexConfig
from mirage.execution.process.config import ProcessPermissions
from mirage.io.config import IOConfig
from mirage.io.constants import MAX_BODY_BYTES, MAX_MEMORY
from mirage.io.network import NetworkSetting
from mirage.policy.profile import SessionProfile
from mirage.runtime.constants import CODE_MODE
from mirage.runtime.types import CodeMode
from mirage.types import Limit, WritePolicy
from mirage.vfs.secrets import REDACTED_SECRET, has_redacted_secret
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.session.constants import MAX_ENV
from mirage.workspace.tools.types import ToolRegistration


@dataclass
class MountArgs:
    """Constructor inputs derived from a state dict.

    Workspace.load uses this to instantiate a fresh Workspace; snapshot
    code never constructs Workspace itself.
    """

    mount_args: dict[str, Any]
    default_session_id: str
    tools: dict[str, ToolRegistration] | None = None
    write_default: WritePolicy = WritePolicy.UNCONDITIONAL
    # The saved scratch root is among the mounts, to be marked once built.
    anchored: bool = False
    io: IOConfig = field(default_factory=IOConfig)
    command_limits: dict[str, Limit] = field(default_factory=dict)
    # The profile table every session ran under, and its default.
    profiles: dict[str, SessionProfile] = field(default_factory=dict)
    profile: str | None = None
    # The workspace's processes block, as stated; None when it states none.
    processes: ProcessPermissions | None = None
    # The workspace's max_memory in bytes, None for no cap.
    max_memory: int | None = MAX_MEMORY
    max_body_bytes: int = MAX_BODY_BYTES
    # The workspace's max_env in bytes, None for no cap.
    max_env: int | None = MAX_ENV
    # The workspace's network setting, as written.
    network: NetworkSetting = True
    # The workspace's system_time, as written; None for the host's time.
    system_time: str | None = None
    # Whose code mode a program's functions answer as.
    code_mode: CodeMode = CODE_MODE
    code_mode_limits: CodeModeLimits = field(default_factory=CodeModeLimits)
    # The file cache to rebuild in memory; None for none.
    cache: CacheConfig | None = None


class IndexConfigSnapshot(TypedDict):
    type: str
    ttl: float
    url: NotRequired[str]
    key_prefix: NotRequired[str | None]


def index_config_dump(
    config: IndexConfig | None, *, reveal: bool = False
) -> IndexConfigSnapshot | None:
    """Serialize index placement without exposing URL credentials.

    Args:
        config (IndexConfig | None): the effective mount index config.
        reveal (bool): keep credentials for an in-memory workspace copy.
    """
    if config is None:
        return None
    data = cast(IndexConfigSnapshot, config.model_dump(mode="json"))
    if isinstance(config, RedisIndexConfig) and not reveal:
        url = urlsplit(config.url)
        if url.username or url.password:
            data["url"] = REDACTED_SECRET
    return data


def restore_index_config(
    data: IndexConfigSnapshot | None, override: IndexConfig | None, prefix: str
) -> IndexConfig | None:
    """Restore index settings, requiring fresh credentials when redacted.

    Args:
        data (IndexConfigSnapshot | None): saved index config.
        override (IndexConfig | None): an explicit replacement config.
        prefix (str): the mount prefix for diagnostics.
    """
    if override is not None:
        return override
    if data is None:
        return None
    if has_redacted_secret(data):
        raise ValueError(
            f"Workspace.load: mount {prefix!r} needs a Mount "
            "override with fresh index credentials"
        )
    model = (
        RedisIndexConfig
        if data.get("type") == IndexType.REDIS
        else IndexConfig
    )
    return model.model_validate(data)
