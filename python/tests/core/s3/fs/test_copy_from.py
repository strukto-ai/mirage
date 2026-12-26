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

from typing import Any

import pytest
from botocore.exceptions import ClientError

from mirage.core.s3.client import S3StorageClient
from mirage.core.s3.fs.copy import copy_from
from mirage.errors.classify import classify
from mirage.errors.types import FsCondition
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec
from mirage.vfs.s3 import S3Config

SRC = PathSpec(vfs_path="in/a.txt", virtual="/x/in/a.txt", directory="/x/in")
DST = PathSpec(
    vfs_path="out/a.txt", virtual="/y/out/a.txt", directory="/y/out"
)


class CopyClient:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.sent: list[dict[str, Any]] = []

    async def copy_object(self, **kwargs: Any) -> dict[str, Any]:
        self.sent.append(kwargs)
        if self.error is not None:
            raise self.error
        return {}


def _client(bucket: str, key: str = "fake", **extra: Any) -> S3StorageClient:
    return S3StorageClient(
        S3Config(
            bucket=bucket,
            region="us-east-1",
            aws_access_key_id=key,
            aws_secret_access_key="fake",
            **extra,
        )
    )


def _use_sdk(client: S3StorageClient, sdk: CopyClient, monkeypatch) -> None:
    async def cached_client(factory: Any) -> CopyClient:
        return sdk

    monkeypatch.setattr(client, "cached_client", cached_client)


def _code(code: str, status: int) -> ClientError:
    return ClientError(
        {
            "Error": {"Code": code},
            "ResponseMetadata": {"HTTPStatusCode": status},
        },
        "CopyObject",
    )


@pytest.mark.asyncio
async def test_one_service_copies_across_buckets(monkeypatch):
    dst, src = _client("b2", key_prefix="p"), _client("b1")
    sdk = CopyClient()
    _use_sdk(dst, sdk, monkeypatch)
    scope = RecordingScope()
    try:
        await copy_from(dst, src, SRC, DST)
    finally:
        scope.close()
    assert [(r.op, r.path) for r in scope.records] == [("copy", DST.virtual)]
    assert sdk.sent == [
        {
            "Bucket": "b2",
            "Key": "p/out/a.txt",
            "CopySource": {"Bucket": "b1", "Key": "in/a.txt"},
        }
    ]


@pytest.mark.asyncio
async def test_other_credentials_ask_nothing(monkeypatch):
    dst, src = _client("b2"), _client("b1", key="other")
    sdk = CopyClient()
    _use_sdk(dst, sdk, monkeypatch)
    with pytest.raises(OSError) as info:
        await copy_from(dst, src, SRC, DST)
    assert classify(info.value) is FsCondition.EXDEV
    assert sdk.sent == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error,condition",
    [
        (_code("AccessDenied", 403), FsCondition.EXDEV),
        (_code("NoSuchKey", 404), FsCondition.ENOENT),
    ],
)
async def test_a_refusal_moves_the_bytes_and_a_missing_source_is_missing(
    monkeypatch, error, condition
):
    dst, src = _client("b2"), _client("b1")
    _use_sdk(dst, CopyClient(error), monkeypatch)
    with pytest.raises(OSError) as info:
        await copy_from(dst, src, SRC, DST)
    assert classify(info.value) is condition
