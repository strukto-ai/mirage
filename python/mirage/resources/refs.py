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

from typing import Any

from mirage.resources.constants import STRUKTO
from mirage.secrets.config import EnvVar
from mirage.secrets.sources import is_config_pointer
from mirage.types import JsonValue


def managed_config_error(config: Any) -> str | None:
    """Daemon-bound documents may refer to connections by name only.

    Args:
        config (Any): a workspace document or a partial override.
    """
    if isinstance(config, dict) and config.get("connections", {}) != {}:
        return (
            "Inline connections are only supported in local SDK configurations. "
            "Use mirage connection create and reference the saved name."
        )
    return None


def _managed(entry: dict[str, JsonValue]) -> bool:
    """Whether an ``env`` block's entry is a managed one, ``{from, ref,
    key?, readonly?, fetch?}``.

    Args:
        entry (dict[str, JsonValue]): the entry.
    """
    if "from" not in entry:
        return False
    try:
        EnvVar.model_validate(entry)
    except ValueError:
        return False
    return True


def walk_refs(value: JsonValue, found: list[str], env: bool = False) -> None:
    if isinstance(value, list):
        for item in value:
            walk_refs(item, found)
        return
    if not isinstance(value, dict):
        return
    if is_config_pointer(value) or (env and _managed(value)):
        ref = value.get("ref")
        if value["from"] == STRUKTO and ref and ref not in found:
            found.append(str(ref))
        return
    for name, item in value.items():
        if name == "env" and isinstance(item, dict):
            for entry in item.values():
                walk_refs(entry, found, env=True)
        else:
            walk_refs(item, found)


def connection_bindings(blocks: JsonValue) -> dict[str, str]:
    """Map each bound mount prefix or tool key to its connection name.

    Args:
        blocks (JsonValue): the mounts or tools map as written.
    """
    if not isinstance(blocks, dict):
        return {}
    return {
        key: ref
        for key, block in blocks.items()
        if isinstance(block, dict)
        and isinstance(ref := block.get("connection"), str)
    }


def connection_refs(config: JsonValue) -> list[str]:
    """Find direct connection bindings on mounts and tools, once each.

    Args:
        config (JsonValue): a workspace or live tool registration.
    """
    if not isinstance(config, dict):
        return []
    return list(
        dict.fromkeys(
            ref
            for key in ("mounts", "tools")
            for ref in connection_bindings(config.get(key)).values()
        )
    )


def secret_refs(config: JsonValue) -> list[str]:
    """The saved entries a config names, each once, in order: through a
    ``{from: strukto, ref, key}`` pointer, or a managed entry of an
    ``env`` block, whose ``key`` is optional. A pointer counts by the rule
    the secrets layer reads one by, and a managed entry only as an ``env``
    block's entry, so a machine's ``env`` map holding ``from`` and ``ref``
    is neither.

    Args:
        config (JsonValue): a workspace config.
    """
    found: list[str] = []
    walk_refs(config, found)
    return found
