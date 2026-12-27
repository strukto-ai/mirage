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

from mirage.core.s3.transport import _client_kwargs
from mirage.types import PathSpec
from mirage.vfs.s3 import S3VFS, S3Config


@pytest.mark.asyncio
async def test_a_read_of_the_mount_root_is_a_directory():
    root = PathSpec(virtual="/s3", directory="/s3", vfs_path="")
    with pytest.raises(IsADirectoryError):
        await S3VFS(S3Config(bucket="b")).read(root)


def test_s3_client_kwargs_support_path_style_and_session_token():
    config = S3Config(
        bucket="my-bucket",
        region="us-west-2",
        endpoint_url="https://example.com",
        aws_access_key_id="access-key",
        aws_secret_access_key="secret-key",
        aws_session_token="session-token",
        path_style=True,
    )
    kwargs = _client_kwargs(config)
    assert kwargs["aws_session_token"] == "session-token"
    assert kwargs["config"].s3 == {"addressing_style": "path"}


def test_s3_client_kwargs_route_through_proxy():
    config = S3Config(
        bucket="b", proxy="http://proxy-user:proxy-secret@localhost:8080"
    )
    proxies = _client_kwargs(config)["config"].proxies
    assert proxies == {
        "http": "http://proxy-user:proxy-secret@localhost:8080",
        "https": "http://proxy-user:proxy-secret@localhost:8080",
    }


def test_s3_client_kwargs_treat_empty_proxy_as_disabled():
    config = S3Config(bucket="b", proxy="")
    assert _client_kwargs(config)["config"].proxies is None


def test_s3_state_redacts_proxy_credentials():
    vfs = S3VFS(
        S3Config(bucket="b", proxy="http://proxy-user:proxy-secret@host:8080")
    )
    blob = repr(vfs.get_state())
    assert "proxy-user" not in blob
    assert "proxy-secret" not in blob
    assert "<REDACTED>" in blob
