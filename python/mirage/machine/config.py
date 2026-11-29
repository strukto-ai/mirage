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

import json
from dataclasses import dataclass, field

from mirage.machine.constants import MOUNT_TYPES
from mirage.machine.types import MountType, PauseAction
from mirage.runtime.config import RuntimeConfig
from mirage.types import JsonValue
from mirage.utils.size import parse_limit


@dataclass(frozen=True, slots=True)
class MachineConfig(RuntimeConfig):
    """How to reach a machine: the fields every provider has.

    This base carries only what all providers support; each provider
    extends it with its own fields (DockerConfig, DaytonaConfig,
    E2BConfig), so an option a provider cannot honor is simply not a
    field there and fails loud at construction (RuntimeConfig.coerce).
    In yaml this is a ``machines:`` entry, beside its ``provider``.

    Args:
        env (dict[str, str]): environment set on the machine.
        mount_type (MountType | None): how the machine sees the
            workspace: ``ssh`` serves every prefix the session sees from
            the host over SFTP (the image needs sshfs), ``mirage`` serves
            them over fsproto (the image needs mirage-fuse), ``own``
            leaves them to a mirage on the machine, ``both`` serves over
            fsproto what the machine does not mount itself. None serves
            nothing.
        captures (tuple[str, ...] | None): the commands the machine
            runs, ``@external`` and ``@line`` among them; None for
            ``@external``, the programs nothing in Mirage resolves.
        read_ahead (str | int | None): with ``mount_type`` mirage or
            both, how far past a read in order mirage-fuse asks for one
            file before the program reads it (``1M``, ``256K``); 0 asks
            for only what is read. None takes mirage-fuse's own.
        read_ahead_total (str | int | None): the most all of one mount's
            files read ahead may hold together. None takes mirage-fuse's
            own.
        read_ahead_adapts (bool | None): whether mirage-fuse holds less
            than ``read_ahead_total`` while what it asked for comes too
            late to use, on a mount whose answers last a second, and gives
            it back as it comes in time. None takes mirage-fuse's own: yes.
    """

    env: dict[str, str] = field(default_factory=dict)
    mount_type: MountType | None = None
    captures: tuple[str, ...] | None = None
    read_ahead: str | int | None = None
    read_ahead_total: str | int | None = None
    read_ahead_adapts: bool | None = None


def bool_of(provider: str, name: str, value: JsonValue) -> bool | None:
    """A true-or-false setting as set, None when unset; fail loud on one
    that is not true or false.

    Args:
        provider (str): the machine's provider, for the message.
        name (str): the setting's name, for the message.
        value (JsonValue): the configured value.
    """
    if value is None:
        return None
    if not isinstance(value, bool):
        raise ValueError(
            f"{provider} {name} must be true or false, got {json.dumps(value)}"
        )
    return value


def read_ahead_bytes(
    provider: str, value: str | int | None, name: str
) -> int | None:
    """A read-ahead setting in bytes, None when unset; fail loud on one
    that is not a size.

    Args:
        provider (str): the machine's provider, for the message.
        value (str | int | None): the configured value.
        name (str): the setting's name, for the message.
    """
    return None if value is None else parse_limit(value, f"{provider} {name}")


def check_mount_type(provider: str, mount_type: str | None) -> None:
    """Fail loud on a ``mount_type`` other than ssh, mirage, own or both.

    Args:
        provider (str): the machine's provider, for the message.
        mount_type (str | None): the configured value; None serves
            nothing.
    """
    if mount_type is not None and mount_type not in MOUNT_TYPES:
        raise ValueError(
            f"{provider} mount_type must be one of "
            f"{', '.join(MOUNT_TYPES)}, not {mount_type!r}"
        )


def check_on_pause(
    provider: str,
    on_pause: str | None,
    options: tuple[PauseAction, ...],
) -> None:
    """Fail loud on an ``on_pause`` other than the provider's own
    ``options``.

    Args:
        provider (str): the machine's provider, for the message.
        on_pause (str | None): the configured value; None leaves the
            machine alone.
        options (tuple[PauseAction, ...]): what this provider can do.
    """
    if on_pause is not None and on_pause not in options:
        raise ValueError(
            f"{provider} on_pause must be one of "
            f"{', '.join(options)}, not {on_pause!r}"
        )


def nonblank(value: str) -> bool:
    """Whether a configured id is a string with something in it.

    Args:
        value (str): the id as configured.
    """
    return isinstance(value, str) and bool(value.strip())


def require_id(provider: str, name: str, value: str) -> None:
    """Fail loud on a required id that is blank, which would otherwise
    reach the provider as an empty name.

    Args:
        provider (str): the machine's provider, for the message.
        name (str): the config field.
        value (str): the id as configured.
    """
    if not nonblank(value):
        raise ValueError(f"{provider} config needs a nonblank {name}")
