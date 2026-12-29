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

import pytest
from bundle import SERVICES
from pydantic import ValidationError
from settings import Settings


def test_ssh_takes_its_port_and_keys_together(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VFS_MIRAGE_PYTHON", "python3")
    monkeypatch.setenv("VFS_SSH_PORT", "2222")
    with pytest.raises(ValidationError, match="go together"):
        Settings(_env_file=None)

    monkeypatch.setenv("VFS_SSH_AUTHORIZED_KEYS", "/app/authorized_keys")
    settings = Settings(_env_file=None)

    assert (settings.ssh_port, settings.ssh_authorized_keys) == (
        2222,
        "/app/authorized_keys",
    )


def test_an_ssh_host_key_needs_the_ssh_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VFS_MIRAGE_PYTHON", "python3")
    monkeypatch.setenv("VFS_SSH_HOST_KEY", "/app/host_key")
    with pytest.raises(ValidationError, match="needs VFS_SSH_PORT"):
        Settings(_env_file=None)

    monkeypatch.setenv("VFS_SSH_PORT", "2222")
    monkeypatch.setenv("VFS_SSH_AUTHORIZED_KEYS", "/app/authorized_keys")

    assert Settings(_env_file=None).ssh_host_key == "/app/host_key"


def test_the_env_takes_every_service_its_image_names(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("VFS_MIRAGE_PYTHON", "python3")
    monkeypatch.setenv("VFS_SERVICES", SERVICES)

    assert Settings(_env_file=None).services == json.loads(SERVICES)


@pytest.mark.parametrize("service", ["gmail", "gcal"])
def test_mail_and_calendars_need_the_drive_env(
    monkeypatch: pytest.MonkeyPatch, service: str
) -> None:
    monkeypatch.setenv("VFS_MIRAGE_PYTHON", "python3")
    monkeypatch.setenv("VFS_SERVICES", json.dumps([service]))
    with pytest.raises(ValidationError, match="need gdrive"):
        Settings(_env_file=None)

    monkeypatch.setenv("VFS_SERVICES", json.dumps([service, "gdrive"]))

    assert Settings(_env_file=None).services == [service, "gdrive"]
