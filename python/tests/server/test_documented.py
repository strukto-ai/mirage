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

import copy
from pathlib import Path
from typing import Any

import pytest

from mirage.commands.cli.specs import cli_spec_for
from mirage.server.documented import documented_config
from mirage.workspace.tools.registry import ToolRegistry

SECOND = {"provider": "env", "ref": "", "key": "HOME"}
POINTER = {"from": "env", "ref": "", "key": "HOME"}
SCRIPT = {"source": "x = 1", "language": "python", "module": False}


def _mount(prefix: str, **block: Any) -> dict[str, Any]:
    return {"mounts": {prefix: {"vfs": "ram", **block}}}


def _tool(source: dict[str, Any], **config: Any) -> dict[str, Any]:
    return {"tools": {"t": {"source": source, "config": config}}}


@pytest.mark.parametrize(
    ("written", "shown"),
    [
        (_mount("data"), _mount("/data")),
        (_mount("//a/b/"), _mount("/a/b")),
        (_mount(""), _mount("/")),
        (
            {"mounts": {"tmp/": "@gpu"}},
            {
                "mounts": {
                    "/tmp": {
                        "vfs": "machine",
                        "config": {"root": "/tmp", "machines": ["gpu"]},
                    }
                }
            },
        ),
        (_mount("/a", mode="r"), _mount("/a", mode="read")),
        (_mount("/a", mode="RW"), _mount("/a", mode="write")),
        (_mount("/a", mode="Exec"), _mount("/a", mode="exec")),
        (
            _mount("/a", read="BOUNDED", ttl=5, write="CONDITIONAL"),
            _mount("/a", read="bounded", ttl=5, write="conditional"),
        ),
        (
            {"mode": "RWX", "read": "Fresh", "write": "Conditional"},
            {"mode": "exec", "read": "fresh", "write": "conditional"},
        ),
        (
            _mount("/a", vfs="databricks_volume", config={"schema_name": "s"}),
            _mount("/a", vfs="databricks_volume", config={"schema": "s"}),
        ),
        (
            _mount(
                "/a", vfs="nextcloud", config={"verify_ssl": "off", "url": "u"}
            ),
            _mount(
                "/a", vfs="nextcloud", config={"verify_ssl": False, "url": "u"}
            ),
        ),
        (
            _tool({"cli": "gh"}, timeout="30", app={"installation_id": "7"}),
            _tool({"cli": "gh"}, timeout=30.0, app={"installation_id": 7}),
        ),
        (_tool({"cli": "office"}), _tool({"cli": "officecli"})),
        (
            {"env": {"A": SECOND, "B": "x", "C": {"value": "y"}}},
            {"env": {"A": POINTER, "B": "x", "C": {"value": "y"}}},
        ),
        (
            {"env": {"A": {"value": "x", "readonly": "no"}}},
            {"env": {"A": {"value": "x", "readonly": False}}},
        ),
        (
            {"route_policy": {"script": SCRIPT, "env": {"A": SECOND}}},
            {
                "route_policy": {
                    "script": SCRIPT,
                    "runtime": "monty",
                    "env": {"A": POINTER},
                }
            },
        ),
        (
            {"processes": "workspace"},
            {"processes": {"list": "workspace", "kill": "workspace"}},
        ),
        (
            {
                "profiles": {
                    "p": {"env": {"A": SECOND}, "mounts": {"a/": "rw"}}
                }
            },
            {
                "profiles": {
                    "p": {
                        "env": {"A": POINTER},
                        "mounts": {"/a": {"mode": "write"}},
                    }
                }
            },
        ),
        (
            {"network": False, "max_memory": "1G", "machines": {"m": {}}},
            {"network": False, "max_memory": "1G", "machines": {"m": {}}},
        ),
    ],
)
def test_a_config_shows_as_the_docs_write_it(
    written: dict[str, Any], shown: dict[str, Any]
):
    before = copy.deepcopy(written)
    assert documented_config(written) == shown
    assert documented_config(shown) == shown
    assert written == before


def test_two_mounts_at_one_prefix_are_refused():
    config = {"mounts": {"/data": {"vfs": "ram"}, "data/": {"vfs": "disk"}}}
    with pytest.raises(ValueError, match="duplicate mount prefix: '/data/'"):
        documented_config(config)


def test_a_vfs_named_as_code_is_not_run(tmp_path: Path):
    ran = tmp_path / "ran"
    module = tmp_path / "wiki.py"
    module.write_text(f"open({str(ran)!r}, 'w').close()\nclass Wiki: ...\n")
    config = _mount("/a", vfs=f"{module}:Wiki", config={"schema_name": "s"})
    assert documented_config(config) == config
    assert not ran.exists()


@pytest.mark.parametrize(
    "config",
    [
        _mount("/a", vfs="nextcloud", config={"verify_ssl": "maybe"}),
        _mount("/a", vfs="nextcloud", config={"verify_ssl": POINTER}),
        _tool({"script": "x.py"}, timeout="30"),
        _tool({"cli": "./x.py:TREE"}, timeout="30"),
        _tool({"mcp": "https://h/mcp"}, auth={"token": "t"}),
        _tool({"openapi": "https://h/api.json"}, headers={"X-A": "7"}),
        _tool({"graphql": "query Q { a }"}, base_url="https://h"),
        {"mounts": "x", "tools": {"t": "x"}, "env": "x"},
    ],
)
def test_a_config_with_one_way_to_write_it_shows_as_written(
    config: dict[str, Any],
):
    assert documented_config(config) == config


def test_an_overrides_settings_are_read_by_the_installed_tool():
    tools = ToolRegistry()
    tools.install("t", cli_spec_for("gh"), {"token": "k"})
    written = _tool({"script": "x.py"}, token="k", timeout="30")
    shown = _tool({"script": "x.py"}, token="k", timeout=30.0)
    installed = tools.registrations().values()
    assert documented_config(written, installed) == shown
    bare = {"tools": {"t": {"config": {"timeout": "30"}}}}
    assert documented_config(bare, installed) == {
        "tools": {"t": {"config": {"timeout": 30.0}}}
    }
