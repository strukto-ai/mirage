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

import tomllib
from pathlib import Path

import pytest
from bundle import (
    DRIVE_SERVER,
    HOST_ALIAS,
    MAIL_MODULES,
    MULTI,
    OURS,
    host_key,
    lay,
    mail,
    multi,
)

QUICKBOOKS = "coopbench-star-pm-v2-quickbooks-server"


def test_the_agent_trusts_the_vfs_envs_host_key_and_no_other(
    tmp_path: Path,
) -> None:
    vfs, agent = tmp_path / "vfs", tmp_path / "agent"
    vfs.mkdir()
    agent.mkdir()

    host_key(vfs, agent)

    kind, body = (vfs / "host_key.pub").read_text().split()[:2]
    assert (vfs / "host_key").exists()
    assert (agent / "known_hosts").read_text() == (
        f"{HOST_ALIAS} {kind} {body}\n"
    )
    assert kind == "ssh-ed25519"


def test_the_drive_env_gets_the_benchmarks_own_delivery_into_gmail(
    tmp_path: Path,
) -> None:
    server = tmp_path / "envs" / DRIVE_SERVER
    for module in (*MAIL_MODULES, "gdrive/gdrive_service.py"):
        (server / module).parent.mkdir(parents=True, exist_ok=True)
        (server / module).write_text(f"# {module}\n")
    drive = tmp_path / "envs" / "mirage-gdrive"

    mail(tmp_path, drive)

    package = drive / "mocks" / "benchmark"
    for module in MAIL_MODULES:
        assert (package / module).read_text() == f"# {module}\n"
    assert (package / "__init__.py").exists()
    assert (package / "gsuite" / "__init__.py").exists()
    assert (package / "BaseService" / "__init__.py").exists()
    assert not (package / "gdrive").exists()


def test_a_drive_server_that_moved_its_delivery_is_refused(
    tmp_path: Path,
) -> None:
    (tmp_path / "envs" / DRIVE_SERVER).mkdir(parents=True)

    with pytest.raises(ValueError, match="no longer has gsuite/mail.py"):
        mail(tmp_path, tmp_path / "envs" / "mirage-gdrive")


def published(bundle: Path) -> Path:
    """The benchmark's multi env, naming its own servers.

    Args:
        bundle (Path): the bundle it goes in.
    """
    env = bundle / "envs" / MULTI / "env.toml"
    env.parent.mkdir(parents=True)
    named = "".join(f'  "{name}",\n' for name in (*OURS, QUICKBOOKS))
    env.write_text(f'type = "multi"\nmcp_server_envs = [\n{named}]\n')
    return env


def test_each_mocked_server_gives_its_place_to_its_mock(
    tmp_path: Path,
) -> None:
    env = published(tmp_path)

    multi(tmp_path)
    multi(tmp_path)

    assert tomllib.loads(env.read_text())["mcp_server_envs"] == [
        *(f"mirage-{service}" for service in OURS.values()),
        QUICKBOOKS,
        "mirage-vfs",
    ]
    assert {"slack", "gmail", "gcalendar", "contacts"} < set(OURS.values())


def test_a_bundle_has_an_env_for_each_mock(tmp_path: Path) -> None:
    envs = tmp_path / "envs"
    for module in MAIL_MODULES:
        (envs / DRIVE_SERVER / module).parent.mkdir(
            parents=True, exist_ok=True
        )
        (envs / DRIVE_SERVER / module).write_text("")
    published(tmp_path)
    (tmp_path / "tasks").mkdir()
    (tmp_path / "evals").mkdir()

    lay(tmp_path, "r", "m")

    laid = {p.name for p in envs.glob("mirage-*")}
    assert laid == {"mirage-vfs", *(f"mirage-{n}" for n in OURS.values())}
    assert (
        "ARG MIRAGE_REF=r\n"
        in (envs / "mirage-vfs" / "Dockerfile").read_text()
    )
    for name in ("gdrive", "gmail", "gcalendar", "contacts"):
        mocks = envs / f"mirage-{name}" / "mocks"
        assert "ARG MIRAGE_REF=m\n" in (mocks / "Dockerfile").read_text()
        assert (mocks / "benchmark" / "gsuite" / "contacts.py").exists()
