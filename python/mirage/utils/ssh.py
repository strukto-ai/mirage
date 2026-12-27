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

from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from mirage.machine.ssh.config import SSHMachineConfig


def connect_options(
    config: SSHMachineConfig,
    *,
    match_known_hosts: Callable[
        [str, str, str, int | None], Sequence[Sequence[Any]]
    ],
) -> dict[str, Any]:
    """Connection options for the SSH machine.

    Args:
        config (SSHMachineConfig): the machine's connection settings.
        match_known_hosts (Callable[[str, str, str, int | None],
            Sequence[Sequence[Any]]]): asyncssh's ``match_known_hosts``.
            asyncssh calls the matcher handed to it with the host, address
            and port it resolved, and asks the server only for the types
            of the keys it trusts, so a revoked key leaves the trusted
            ones, as OpenSSH asks for none of its types; a revoked
            certificate authority leaves the trusted ones too. A key
            revoked for ``[host]:port`` stays revoked when asyncssh falls
            back to the bare name.
    """
    known_hosts = config.known_hosts
    options: dict[str, Any] = {
        "host": config.hostname or config.host,
        "known_hosts": known_hosts,
        "connect_timeout": config.timeout,
        "login_timeout": config.timeout,
    }
    if config.port is not None:
        options["port"] = config.port
    if config.username is not None:
        options["username"] = config.username
    keys: list[str | bytes] = []
    if config.identity_file is not None:
        path = Path(config.identity_file).expanduser()
        keys.append(str(path))
        public = path.with_name(f"{path.name}.pub")
        if config.private_key is None and public.exists():
            options["agent_identities"] = [str(public)]
            options["ignore_encrypted"] = True
    if config.private_key is not None:
        keys.append(config.private_key.encode())
        options["agent_path"] = None
        options["gss_host"] = None
    if keys:
        options["client_keys"] = keys
    if not config.ssh_config:
        options["config"] = []
    if known_hosts is not None:

        def unrevoked(
            host: str, addr: str, port: int | None
        ) -> Sequence[Sequence[Any]]:
            keys, ca_keys, revoked, *rest = match_known_hosts(
                known_hosts, host, addr, port
            )
            if port:
                own_keys, own_ca, own_revoked, *_ = match_known_hosts(
                    known_hosts, f"[{host}]:{port}", "", None
                )
                if not (own_keys or own_ca):
                    revoked = [*revoked, *own_revoked]
            return (
                [key for key in keys if key not in revoked],
                [key for key in ca_keys if key not in revoked],
                revoked,
                *rest,
            )

        options["known_hosts"] = unrevoked
    return options
