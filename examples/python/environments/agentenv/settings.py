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


from typing import Literal

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """The env's settings, read from ``VFS_`` environment variables and
    a ``.env`` file.

    Args:
        mirage_python (str): a Python with ``mirage-ai``, which runs the
            Mirage daemon (``VFS_MIRAGE_PYTHON``).
        gateway_url (str): the env gateway's MCP endpoint
            (``VFS_GATEWAY_URL``).
        services (list[str]): the services that run on Mirage's mocks
            (``VFS_SERVICES``, a JSON list).
        ssh_port (int | None): where the daemon serves SSH to an agent
            that runs its commands in the acting user's workspace
            (``VFS_SSH_PORT``); unset, it serves none.
        ssh_authorized_keys (str | None): the file of public keys that
            SSH server takes (``VFS_SSH_AUTHORIZED_KEYS``), needed with
            ``ssh_port``.
        ssh_host_key (str | None): the private host key that SSH server
            answers with (``VFS_SSH_HOST_KEY``), so an agent can pin it;
            unset, the daemon mints one of its own at each start.
    """

    model_config = SettingsConfigDict(
        env_prefix="VFS_", env_file=".env", extra="ignore"
    )

    mirage_python: str
    gateway_url: str = "http://gateway:18765/mcp"
    services: list[
        Literal[
            "linear",
            "airtable",
            "hubspot",
            "gdrive",
            "slack",
            "gmail",
            "gcal",
        ]
    ] = []
    ssh_port: int | None = None
    ssh_authorized_keys: str | None = None
    ssh_host_key: str | None = None

    @model_validator(mode="after")
    def _keys_with_port(self) -> "Settings":
        if (self.ssh_port is None) != (self.ssh_authorized_keys is None):
            raise ValueError(
                "VFS_SSH_PORT and VFS_SSH_AUTHORIZED_KEYS go together"
            )
        if self.ssh_host_key is not None and self.ssh_port is None:
            raise ValueError("VFS_SSH_HOST_KEY needs VFS_SSH_PORT")
        return self

    @model_validator(mode="after")
    def _google_with_drive(self) -> "Settings":
        if {"gmail", "gcal"} & {*self.services} and (
            "gdrive" not in self.services
        ):
            raise ValueError("gmail and gcal need gdrive in VFS_SERVICES")
        return self
