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

from mirage.core.api.timeout import stall_timeout
from mirage.core.hf_buckets.client import HfBucketsClient
from mirage.vfs.hf_buckets.config import HfBucketsConfig


def test_client_holds_config():
    cfg = HfBucketsConfig(bucket="myorg/mybkt")
    acc = HfBucketsClient(cfg)
    assert acc.config is cfg


def test_bucket_uri():
    cfg = HfBucketsConfig(bucket="myorg/mybkt")
    acc = HfBucketsClient(cfg)
    assert acc.bucket_uri == "hf://buckets/myorg/mybkt"


@pytest.mark.asyncio
async def test_the_client_owns_a_pool_that_close_drains():
    acc = HfBucketsClient(HfBucketsConfig(bucket="org/b"))
    session = acc.account.pool.get()
    assert not session.closed
    await acc.close()
    assert session.closed
    # A VFS closes its client once; a CLI verb may close one it built
    # again, which must be harmless.
    await acc.close()


def test_the_calls_of_a_mount_share_one_operator():
    # Each operator opens connections of its own.
    acc = HfBucketsClient(HfBucketsConfig(bucket="org/b"))
    assert acc.operator() is acc.operator()


@pytest.mark.asyncio
async def test_close_lets_go_of_the_operator():
    acc = HfBucketsClient(HfBucketsConfig(bucket="org/b"))
    operator = acc.operator()
    await acc.close()
    assert acc.operator() is not operator


def test_bucket_path_applies_the_key_prefix_once():
    acc = HfBucketsClient(
        HfBucketsConfig(bucket="org/b", key_prefix="/lead/trail/")
    )
    assert acc.bucket_path("a.txt") == "lead/trail/a.txt"
    assert acc.bucket_path("/sub/a.txt") == "lead/trail/sub/a.txt"
    assert (
        HfBucketsClient(HfBucketsConfig(bucket="org/b")).bucket_path("/a.txt")
        == "a.txt"
    )
    # opendal normalizes its root's empty segments away and the Hub matches
    # paths exactly, so the direct calls have to agree with the listing.
    assert (
        HfBucketsClient(
            HfBucketsConfig(bucket="org/b", key_prefix="a//b")
        ).bucket_path("/x.txt")
        == "a/b/x.txt"
    )
    assert (
        HfBucketsClient(
            HfBucketsConfig(bucket="org/b", key_prefix="/")
        ).bucket_path("/x.txt")
        == "x.txt"
    )


def test_the_pool_waits_the_configured_timeout_without_progress():
    assert HfBucketsClient(
        HfBucketsConfig(bucket="o/b")
    ).account.pool._timeout == stall_timeout(30)
    assert HfBucketsClient(
        HfBucketsConfig(bucket="o/b", timeout=5)
    ).account.pool._timeout == stall_timeout(5)
