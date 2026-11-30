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

from dataclasses import dataclass

from mirage.machine.config import MachineConfig, bool_of, require_id


@dataclass(frozen=True, slots=True, kw_only=True)
class SSHMachineConfig(MachineConfig):
    """How to reach the machine that runs captured lines.

    The same knobs as the ssh VFS's config minus ``root`` (a
    runtime has no mount root) and password auth (an exec surface
    holds keys, never a password). ``host`` doubles as the address
    unless ``hostname`` overrides it, mirroring OpenSSH's Host /
    HostName split.

    Args:
        host (str): the machine to reach; also the address unless
            hostname is set.
        hostname (str | None): the real address when host is a label.
        port (int | None): sshd port; None means 22.
        username (str | None): login user; None lets the client pick.
        identity_file (str | None): private key path (``~`` expands);
            with its public key beside it, the agent offers only that
            key. None uses the running agent and default keys.
        private_key (str | None): a private key's own text, such as
            one a credential pointer reads from a secret store; offered
            after ``identity_file``'s. When set, the SSH agent and
            Kerberos are not tried.
        ssh_config (bool): whether to read ``~/.ssh/config``.
        known_hosts (str | None): path to a ``known_hosts`` file (``~``
            expands) the machine's host key is checked against; None
            checks no host key.
        timeout (int): connect timeout in seconds.
    """

    host: str
    hostname: str | None = None
    port: int | None = None
    username: str | None = None
    identity_file: str | None = None
    private_key: str | None = None
    ssh_config: bool = True
    known_hosts: str | None = None
    timeout: int = 30

    def __post_init__(self) -> None:
        require_id("ssh", "host", self.host)
        bool_of("ssh", "ssh_config", self.ssh_config)
