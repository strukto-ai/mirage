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


def connect_options(
    host: str,
    hostname: str | None,
    port: int | None,
    username: str | None,
    identity_file: str | None,
    timeout: int,
    private_key: str | None = None,
    ssh_config: bool = True,
    known_hosts: str | None = None,
    *,
    match_known_hosts: Callable[
        [str, str, str, int | None], Sequence[Sequence[Any]]
    ],
) -> dict[str, Any]:
    """Shared SSH connection and authentication options.

    Args:
        host (str): host name or SSH configuration alias.
        hostname (str | None): explicit address overriding the alias.
        port (int | None): SSH port, otherwise the client's default.
        username (str | None): login user, otherwise the client's default.
        identity_file (str | None): explicit private key path; with its
            public key beside it (``<path>.pub``), the SSH agent offers
            only that key, as OpenSSH's ``IdentitiesOnly`` does.
        timeout (int): bound on TCP connection and authentication in seconds.
        private_key (str | None): a private key's own text, offered
            after the one at ``identity_file``; with it set, the SSH
            agent and Kerberos are not tried.
        ssh_config (bool): whether to read ``~/.ssh/config``.
        known_hosts (str | None): path to a ``known_hosts`` file the
            server's host key must be listed in; None checks no host key.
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
    options: dict[str, Any] = {
        "host": hostname or host,
        "known_hosts": known_hosts,
        "connect_timeout": timeout,
        "login_timeout": timeout,
    }
    if port is not None:
        options["port"] = port
    if username is not None:
        options["username"] = username
    keys: list[str | bytes] = []
    if identity_file is not None:
        path = Path(identity_file).expanduser()
        keys.append(str(path))
        public = path.with_name(f"{path.name}.pub")
        if private_key is None and public.exists():
            options["agent_identities"] = [str(public)]
            options["ignore_encrypted"] = True
    if private_key is not None:
        keys.append(private_key.encode())
        options["agent_path"] = None
        options["gss_host"] = None
    if keys:
        options["client_keys"] = keys
    if ssh_config is False:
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
