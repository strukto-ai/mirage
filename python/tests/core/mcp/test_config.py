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

import re

import pytest
from pydantic import ValidationError

from mirage.core.mcp.config import MCPAuth, MCPConfig, MCPMountConfig
from mirage.vfs.secrets import REDACTED_SECRET, redacted_config_dump


def test_auth_is_optional():
    assert MCPConfig(url="http://x/mcp").auth is None


@pytest.mark.parametrize(
    "auth",
    [
        {"type": "header", "token": "t"},
        {"type": "query", "name": "key", "token": "t"},
        {"type": "bearer", "token": "t", "name": "x-api-key"},
        {"type": "header", "name": "x-api-key:", "token": "t"},
        {"type": "header", "name": "x\r\nevil: 1", "token": "t"},
        {"type": "basic", "token": "t"},
        {"type": "basic", "username": "a:b", "token": "t"},
        {"type": "basic", "username": "u", "name": "x-api-key", "token": "t"},
        {"type": "bearer", "username": "u", "token": "t"},
        {"type": "bearer", "token": "t", "extra": 1},
    ],
)
def test_an_auth_block_that_cannot_build_one_header_is_refused(auth):
    with pytest.raises(ValidationError):
        MCPConfig(url="https://x/mcp", auth=auth)


def test_basic_auth_takes_a_username_and_keeps_the_token_secret():
    config = MCPConfig(
        url="https://x/mcp",
        auth={"type": "basic", "username": "pk-lf", "token": "sk-lf"},
    )
    assert config.auth is not None
    assert config.auth.username == "pk-lf"
    assert "sk-lf" not in repr(config)


def test_the_token_never_prints():
    config = MCPConfig(
        url="https://x/mcp", auth={"type": "bearer", "token": "s3cr3t"}
    )
    assert "s3cr3t" not in repr(config)


def test_a_snapshot_redacts_every_header():
    config = MCPConfig(url="https://x/mcp", headers={"DD-API-KEY": "k"})
    assert redacted_config_dump(config) == {
        "url": "https://x/mcp",
        "command": None,
        "args": None,
        "cwd": None,
        "env": None,
        "machine": None,
        "headers": REDACTED_SECRET,
        "auth": None,
        "oauth": None,
    }


def test_a_snapshot_redacts_a_command_s_env():
    config = MCPConfig(
        command="server", machine="box", cwd="/srv", env={"TOKEN": "t"}
    )
    dumped = redacted_config_dump(config)
    assert (dumped["cwd"], dumped["env"]) == ("/srv", REDACTED_SECRET)


def test_a_snapshot_redacts_the_oauth_secrets():
    config = MCPConfig(
        url="https://x/mcp",
        oauth={"client_id": "c", "client_secret": "s", "refresh_token": "r"},
    )
    dumped = redacted_config_dump(config)
    assert dumped["oauth"]["client_id"] == "c"
    assert "s" not in (
        dumped["oauth"]["client_secret"],
        dumped["oauth"]["refresh_token"],
    )
    assert dumped["oauth"]["client_secret"] == REDACTED_SECRET


@pytest.mark.parametrize(
    "oauth, error",
    [
        (
            {"client_id": "c"},
            "oauth needs a client_secret, a refresh_token, or both",
        ),
        (
            {"client_id": "c", "client_secret": "s", "token_url": "ftp://x"},
            "token_url must be an https URL, or http on this machine",
        ),
        (
            {
                "client_id": "c",
                "client_secret": "s",
                "token_url": "http://auth.example/token",
            },
            "token_url must be an https URL, or http on this machine",
        ),
    ],
)
def test_oauth_refuses_credentials_no_grant_can_use(oauth, error):
    with pytest.raises(ValueError, match=re.escape(error)):
        MCPConfig(url="https://x/mcp", oauth=oauth)


def test_auth_and_oauth_together_are_refused():
    with pytest.raises(ValueError, match="set auth or oauth, not both"):
        MCPConfig(
            url="https://x/mcp",
            auth={"type": "bearer", "token": "t"},
            oauth={"client_id": "c", "client_secret": "s"},
        )


@pytest.mark.parametrize(
    "token",
    [
        "",
        "s3cr3t\n",
        "s3cr3t\x00",
        " s3cr3t",
        "s3cr3t ",
        "s3cr3t\x7f",
        "sécret",
    ],
)
def test_a_token_no_header_can_carry_is_refused_unprinted(token):
    with pytest.raises(ValidationError) as caught:
        MCPConfig(url="https://x/mcp", auth={"type": "bearer", "token": token})
    assert "s3cr3t" not in str(caught.value)


def test_a_token_with_a_space_inside_is_taken():
    config = MCPConfig(
        url="https://x/mcp", auth={"type": "bearer", "token": "a b"}
    )
    assert config.auth.token.get_secret_value() == "a b"


def test_a_refused_auth_never_prints_its_token_alone():
    with pytest.raises(ValidationError) as caught:
        MCPAuth(type="bearer", token="s3cr3t\n")
    assert "s3cr3t" not in str(caught.value)


def test_a_refused_auth_block_never_prints_its_token():
    with pytest.raises(ValidationError) as caught:
        MCPConfig(
            url="https://x/mcp",
            auth={"type": "bearer", "token": "s3cr3t", "name": "x"},
        )
    assert "s3cr3t" not in str(caught.value)


@pytest.mark.parametrize(
    "headers, wording",
    [
        ({"bad name": "v"}, "'bad name' is not a header name"),
        ({"X-Key": "a\nb"}, "header 'X-Key' holds a character no header"),
    ],
)
def test_a_header_no_request_can_carry_is_refused(headers, wording):
    with pytest.raises(ValidationError) as caught:
        MCPConfig(url="https://x/mcp", headers=headers)
    assert wording in str(caught.value)


def test_a_command_runs_on_a_named_machine():
    config = MCPConfig(command="server", args=["--stdio"], machine="box")
    assert (config.url, config.command, config.args, config.machine) == (
        None,
        "server",
        ["--stdio"],
        "box",
    )


def test_a_command_takes_a_folder_and_an_environment_it_hides():
    config = MCPConfig(
        command="server",
        machine="box",
        cwd="/srv",
        env={"TOKEN": "s3cr3t"},
    )
    assert config.cwd == "/srv"
    assert config.env is not None
    assert config.env["TOKEN"].get_secret_value() == "s3cr3t"
    assert "s3cr3t" not in repr(config)


@pytest.mark.parametrize(
    ("fields", "wording"),
    [
        ({}, "set url or command"),
        (
            {"url": "http://x/mcp", "command": "server", "machine": "box"},
            "set url or command",
        ),
        ({"url": "http://x/mcp", "machine": "box"}, "go with a command"),
        ({"url": "http://x/mcp", "args": ["-v"]}, "go with a command"),
        ({"url": "http://x/mcp", "cwd": "/srv"}, "go with a command"),
        ({"url": "http://x/mcp", "env": {"A": "1"}}, "go with a command"),
        ({"command": "server"}, "named machine"),
        ({"command": "server", "machine": " "}, "named machine"),
        ({"command": " ", "machine": "box"}, "must not be empty"),
        ({"command": "-a", "machine": "box"}, "must not start with '-'"),
        ({"command": "srv\0name", "machine": "box"}, "must not contain NUL"),
        (
            {"command": "server", "machine": "box", "args": ["a\0b"]},
            "must not contain NUL",
        ),
        (
            {"command": "server", "machine": "box", "headers": {"a": "b"}},
            "go with a url",
        ),
        (
            {
                "command": "server",
                "machine": "box",
                "auth": {"type": "bearer", "token": "t"},
            },
            "go with a url",
        ),
    ],
)
def test_a_server_is_a_url_or_a_command_on_a_machine(fields, wording):
    with pytest.raises(ValidationError, match=wording):
        MCPConfig.model_validate(fields)


def test_a_mounted_server_needs_a_url():
    with pytest.raises(ValidationError, match="url\n  Field required"):
        MCPMountConfig(command="server", machine="box")


@pytest.mark.parametrize("field", ["cwd", "env"])
def test_a_mounted_server_takes_no_command_setting(field):
    value = "/srv" if field == "cwd" else {"A": "1"}
    with pytest.raises(ValidationError, match=field):
        MCPMountConfig.model_validate({"url": "http://x/mcp", field: value})
