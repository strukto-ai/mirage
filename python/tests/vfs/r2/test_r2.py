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

from collections.abc import AsyncIterator
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from mirage.cache.types import MatchWrite, ReplaceRequest
from mirage.types import PathSpec
from mirage.vfs.r2 import R2VFS, R2Config
from mirage.vfs.s3 import S3VFS, S3Config
from tests.e2e.s3_mock import patch_s3_session

ENDPOINT = "https://account-123.r2.cloudflarestorage.com"


def test_account_id_selects_the_provider_endpoint():
    config = R2Config(bucket="b", account_id="account-123")
    assert config.resolved_endpoint_url() == ENDPOINT


def test_a_custom_endpoint_can_replace_the_account_id():
    with pytest.raises(ValueError, match="account_id or endpoint_url"):
        R2Config(bucket="b").resolved_endpoint_url()
    config = R2Config(
        bucket="b",
        endpoint_url="http://localhost:9000",
        key_prefix="/team/reports/",
        path_style=True,
    )
    assert config.resolved_endpoint_url() == "http://localhost:9000"
    s3 = config.to_s3_config()
    assert s3.endpoint_url == "http://localhost:9000"
    assert s3.region == config.region
    assert s3.key_prefix == "team/reports/"
    assert s3.path_style is True


async def nine_megabytes() -> AsyncIterator[bytes]:
    for _ in range(9):
        yield b"x" * (1024 * 1024)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "vfs",
    [
        R2VFS(R2Config(bucket="b", account_id="account-123")),
        S3VFS(S3Config(bucket="b", endpoint_url=ENDPOINT)),
    ],
    ids=["r2", "s3-at-r2-address"],
)
async def test_a_streamed_conditional_write_is_sent_in_parts(vfs):
    # Whole, it would be held until its end: R2 compares as the parts end.
    sdk = AsyncMock()
    sdk.create_multipart_upload.return_value = {"UploadId": "upload"}
    sdk.upload_part.return_value = {"ETag": '"part"'}
    sdk.complete_multipart_upload.return_value = {"ETag": '"new"'}
    sdk.put_object.return_value = {"ETag": '"new"'}
    path = PathSpec(virtual="/r2/f", directory="/r2/", vfs_path="f")
    with patch_s3_session(
        SimpleNamespace(client=lambda **_: nullcontext(sdk))
    ):
        written = await vfs._replace(
            ReplaceRequest(path, nine_megabytes(), MatchWrite("old"))
        )
    assert written is not None and written.size == 9 * 1024 * 1024
    sdk.put_object.assert_not_called()
    assert sdk.upload_part.await_count == 2
    ended = sdk.complete_multipart_upload.await_args.kwargs
    assert ended["IfMatch"] == '"old"'
