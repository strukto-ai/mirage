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
    """

    model_config = SettingsConfigDict(
        env_prefix="VFS_", env_file=".env", extra="ignore"
    )

    mirage_python: str
    gateway_url: str = "http://gateway:18765/mcp"
    services: list[Literal["linear", "airtable", "hubspot", "gdrive"]] = []
