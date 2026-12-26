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

import pytest

from mirage.config import load_config, resolve_secrets


@pytest.mark.parametrize(
    "connections",
    [
        None,
        [],
        {"not a name": {"type": "github", "token": "hidden-token"}},
        {"work": "hidden-token"},
        {"work": {"type": "unknown", "token": "hidden-token"}},
        {"work": {"token": "hidden-token"}},
        {
            "work": {
                "type": "github",
                "token": "hidden-token",
                "repo": "not-an-account-field",
            }
        },
        {
            "work": {
                "type": "github",
                "token": {"from": "env", "key": "TOKEN", "extra": True},
            }
        },
        {
            "work": {
                "type": "mcp",
                "url": {"from": "env", "key": "URL"},
                "token": "hidden-token",
            }
        },
    ],
)
def test_invalid_declarations_do_not_echo_credentials(connections):
    with pytest.raises(ValueError) as exc:
        load_config({"connections": connections, "mounts": {}})
    assert "hidden-token" not in str(exc.value)


def test_plain_mount_still_needs_a_vfs():
    with pytest.raises(ValueError, match="mount requires vfs or connection"):
        load_config({"mounts": {"/repo": {}}})


@pytest.mark.asyncio
async def test_mismatched_mount_does_not_receive_credentials():
    config = load_config(
        {
            "connections": {
                "work": {"type": "github", "token": "hidden-token"}
            },
            "mounts": {"/repo": {"connection": "work", "vfs": "notion"}},
        }
    )
    with pytest.raises(ValueError, match="does not match") as exc:
        await resolve_secrets(config)
    assert "hidden-token" not in str(exc.value)


@pytest.mark.asyncio
async def test_local_mcp_account_supplies_one_key_to_files_and_tools(
    monkeypatch,
):
    monkeypatch.setenv("ISSUES_API_KEY", "private-material")
    config = load_config(
        {
            "connections": {
                "issues": {
                    "type": "mcp",
                    "url": "https://issues.example.com/mcp",
                    "auth.type": "header",
                    "auth.name": "X-API-Key",
                    "token": {"from": "env", "key": "ISSUES_API_KEY"},
                }
            },
            "mounts": {"/issues": {"connection": "issues"}},
            "tools": {"tracker": {"source": "mcp", "connection": "issues"}},
        }
    )
    resolved = await resolve_secrets(config)
    auth = {"type": "header", "name": "X-API-Key", "token": "private-material"}
    assert resolved.mounts["/issues"].config["auth"] == auth
    assert resolved.tools["tracker"].config["auth"] == auth
    assert "private-material" not in config.model_dump_json()


@pytest.mark.asyncio
async def test_local_app_key_can_come_from_a_secret_source(monkeypatch):
    monkeypatch.setenv("APP_KEY", "private-material")
    config = load_config(
        {
            "connections": {
                "work": {
                    "type": "github",
                    "app.app_id": 1,
                    "app.installation_id": 2,
                    "app.private_key": {"from": "env", "key": "APP_KEY"},
                }
            },
            "mounts": {
                "/repo": {
                    "connection": "work",
                    "config": {"owner": "acme", "repo": "tools"},
                }
            },
        }
    )
    resolved = await resolve_secrets(config)
    assert resolved.mounts["/repo"].vfs == "github"
    assert (
        resolved.mounts["/repo"].config["app"]["private_key"]
        == "private-material"
    )
