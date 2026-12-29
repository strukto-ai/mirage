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

import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Annotated, Literal

import pytest
from pydantic import AfterValidator, BaseModel, Field, SecretStr, create_model

from mirage.server.resources.fields import (
    config_fields,
    model_fields,
    types_of,
)


class Auth(BaseModel):
    type: Literal["bearer", "header"]
    token: SecretStr | None = None


class Config(BaseModel):
    url: str = Field(description="Where it is.")
    tags: list[str] = []
    """Words to find
    it by."""
    retries: int = 3
    """How often it is tried."""
    mode: Literal[1, 2] = 1
    auth: Auth | None = None
    hook: Callable[[], None] | None = None


class Patient(Config):
    retries: int = 9


def trimmed(value: str) -> str:
    return value.strip()


Trimmed = Annotated[str, AfterValidator(trimmed)]


class Checked(BaseModel):
    since: Trimmed | None = None
    teams: list[Trimmed]
    key: Annotated[SecretStr, Field(min_length=1)] | None = None


@dataclass
class RuntimeConfig:
    host: str
    port: int = 22
    api_key: str = ""
    env: dict[str, str] = field(default_factory=dict)


def test_a_model_is_read_as_a_config_writes_it():
    fields = {f["name"]: f for f in model_fields(Config)}
    assert fields["url"] == {
        "name": "url",
        "type": "string",
        "secret": False,
        "required": True,
        "description": "Where it is.",
    }
    assert fields["tags"]["type"] == "list"
    assert fields["tags"]["description"] == "Words to find it by."
    assert fields["retries"]["default"] == 3
    assert fields["mode"]["type"] == "number"
    assert fields["mode"]["options"] == ["1", "2"]
    assert fields["auth.type"]["group"] == "auth"
    assert fields["auth.type"]["options"] == ["bearer", "header"]
    assert fields["auth.token"]["secret"] is True
    assert "hook" not in fields


def test_a_field_a_subclass_redeclares_keeps_its_text():
    fields = {f["name"]: f for f in model_fields(Patient)}
    assert fields["retries"]["default"] == 9
    assert fields["retries"]["description"] == "How often it is tried."
    assert fields["url"]["description"] == "Where it is."


def test_a_model_with_no_source_is_listed_without_texts(caplog):
    made = create_model("Made", host=(str, ...))
    with caplog.at_level(logging.DEBUG, logger="mirage"):
        assert model_fields(made) == [
            {
                "name": "host",
                "type": "string",
                "secret": False,
                "required": True,
            }
        ]
    assert [r.levelno for r in caplog.records] == [logging.DEBUG]


# What a client does with the setting left out; none for a secret.
@pytest.mark.parametrize(
    ("type", "name", "default"),
    [
        ("box", "root_folder_id", "0"),
        ("discord", "base_url", "https://discord.com/api/v10"),
        ("dropbox", "root_path", "/"),
        ("minio", "path_style", True),
        ("nextcloud", "verify_ssl", True),
        ("notion", "api_version", "2025-09-03"),
        ("r2", "path_style", False),
        ("s3", "path_style", False),
        ("sharepoint", "site_filter", "*"),
        ("wandb", "api_key", None),
    ],
)
def test_a_setting_shows_its_text_and_default(type, name, default):
    fields = {f["name"]: f for f in types_of("vfs")[type]}
    assert fields[name].get("default") == default
    assert fields[name]["description"]


def test_a_checked_type_is_listed_as_the_type_it_checks():
    plain = {"type": "string", "secret": False, "required": False}
    assert model_fields(Checked) == [
        {**plain, "name": "since"},
        {**plain, "name": "teams", "type": "list", "required": True},
        {**plain, "name": "key", "secret": True},
    ]


def test_a_runtime_config_marks_its_credentials_secret():
    fields = {f["name"]: f for f in config_fields(RuntimeConfig)}
    assert fields["host"]["required"] is True
    assert fields["port"] == {
        "name": "port",
        "type": "number",
        "secret": False,
        "required": False,
        "default": 22,
    }
    assert fields["api_key"]["secret"] is True
    assert "default" not in fields["api_key"]
    assert "env" not in fields
