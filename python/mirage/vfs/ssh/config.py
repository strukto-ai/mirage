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

from pydantic import BaseModel, ConfigDict, SecretStr


class SSHConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    host: str
    """Host name, IP address or `~/.ssh/config` alias of the remote."""
    hostname: str | None = None
    """Address to connect to instead of `host`."""
    port: int | None = None
    """SSH port; unset uses the client's default, `22` unless
    `~/.ssh/config` sets one for the host."""
    username: str | None = None
    """Login user; unset uses the local user name unless `~/.ssh/config`
    sets one for the host."""
    identity_file: str | None = None
    """Path to a private key; `~` is expanded. With its public key beside it
    (`<path>.pub`), the SSH agent offers only that key. With neither this
    nor `private_key` set, the SSH agent and the default keys in `~/.ssh`
    are tried."""
    private_key: SecretStr | None = None
    """A private key's own text, such as one a credential pointer reads
    from a secret store; offered after `identity_file`'s. When set, the
    SSH agent and Kerberos are not tried."""
    password: SecretStr | None = None
    """Password for password authentication; prefer `identity_file`."""
    passphrase: SecretStr | None = None
    """Passphrase of an encrypted `identity_file` or `private_key`;
    ignored when both are unset."""
    root: str = "/"
    """Path on the remote that becomes the mount root."""
    timeout: int = 30
    """Seconds to wait for the TCP connection, and again for
    authentication."""
    ssh_config: bool = True
    """Whether to read `~/.ssh/config`, whose entry for `host` can set the
    address, port, user, keys and jump hosts; `false` leaves it unread."""
    known_hosts: str | None = None
    """Path to a `known_hosts` file the server's host key is checked
    against; unset disables host-key checking."""
