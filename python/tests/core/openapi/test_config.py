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
from pydantic import ValidationError

from mirage.core.openapi.config import OpenAPIConfig

BASE = {"spec": "https://x/openapi.json", "base_url": "https://x"}


def test_selection_and_auth_are_optional():
    config = OpenAPIConfig(**BASE)
    assert (config.tags, config.operations, config.auth) == (None, None, None)


@pytest.mark.parametrize(
    "auth",
    [
        {"type": "bearer", "token": "t"},
        {"type": "header", "name": "x-api-key", "token": "t"},
        {"type": "query", "name": "api_key", "token": "t"},
        {"type": "basic", "username": "AC1", "token": "t"},
    ],
)
def test_each_auth_type_takes_its_own_fields(auth):
    assert OpenAPIConfig(**BASE, auth=auth).auth.type == auth["type"]


@pytest.mark.parametrize(
    "auth",
    [
        {"type": "bearer", "token": "t", "name": "x"},
        {"type": "header", "token": "t"},
        {"type": "header", "name": "x\r\nevil: 1", "token": "t"},
        {"type": "query", "token": "t"},
        {"type": "basic", "token": "t"},
        {"type": "basic", "username": "a:b", "token": "t"},
        {"type": "bearer", "token": "t", "username": "u"},
        {"type": "bearer", "token": "s3cr3t\n"},
        {"type": "oauth2", "token": "t"},
        {"type": "bearer", "token": "t", "extra": 1},
    ],
)
def test_an_auth_block_that_does_not_fit_its_type_is_refused(auth):
    with pytest.raises(ValidationError):
        OpenAPIConfig(**BASE, auth=auth)


def test_unknown_fields_are_refused():
    with pytest.raises(ValidationError):
        OpenAPIConfig(**BASE, servers=["https://evil"])


def test_the_token_never_prints():
    config = OpenAPIConfig(**BASE, auth={"type": "bearer", "token": "s3cr3t"})
    assert "s3cr3t" not in repr(config)


@pytest.mark.parametrize(
    "base_url",
    [
        "api.example.com",
        "ftp://api.example.com",
        "https://api.example.com/v1?k=1",
        "https://api.example.com/#f",
        "https://user:pass@api.example.com",
        "https://",
    ],
)
def test_a_base_url_that_is_not_a_plain_http_url_is_refused(base_url):
    with pytest.raises(ValidationError):
        OpenAPIConfig(spec="https://x/o.json", base_url=base_url)


def test_a_base_url_may_carry_a_path():
    config = OpenAPIConfig(spec="x", base_url="https://api.example.com/v1/")
    assert config.base_url == "https://api.example.com/v1/"


def test_headers_take_names_and_secret_values():
    config = OpenAPIConfig(
        **BASE, headers={"User-Agent": "agent/1.0 (ops@example.com)"}
    )
    assert config.headers["User-Agent"].get_secret_value() == (
        "agent/1.0 (ops@example.com)"
    )
    assert "ops@example.com" not in repr(config)


@pytest.mark.parametrize(
    "headers", [{"bad name:": "x"}, {"X-Tenant": "a\r\nX-Evil: 1"}]
)
def test_a_header_no_request_can_carry_is_refused(headers):
    with pytest.raises(ValidationError):
        OpenAPIConfig(**BASE, headers=headers)


@pytest.mark.parametrize(
    "extra",
    [
        {"auth": {"type": "bearer", "token": "t"}},
        {"headers": {"X-Api-Key": "k"}},
    ],
)
def test_credentials_over_plain_http_to_a_remote_host_are_refused(extra):
    with pytest.raises(ValidationError):
        OpenAPIConfig(spec="x", base_url="http://api.example.com", **extra)


@pytest.mark.parametrize(
    "base_url", ["http://127.0.0.1:8000", "http://localhost", "http://[::1]"]
)
def test_credentials_over_plain_http_to_a_local_host_are_kept(base_url):
    config = OpenAPIConfig(
        spec="x", base_url=base_url, auth={"type": "bearer", "token": "t"}
    )
    assert config.base_url == base_url


def test_flags_is_on_unless_set_and_takes_only_a_boolean():
    assert OpenAPIConfig(**BASE).flags is True
    assert OpenAPIConfig(**BASE, flags=False).flags is False
    with pytest.raises(ValidationError):
        OpenAPIConfig(**BASE, flags="maybe")
