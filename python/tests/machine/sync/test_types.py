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

from collections.abc import AsyncIterator
from inspect import iscoroutinefunction
from unittest.mock import create_autospec

import pytest

from mirage.machine.sync import (
    GuestChangeTracker,
    GuestSyncTransport,
    ScratchPolicy,
    SyncScheduler,
)


async def _archive() -> AsyncIterator[bytes]:
    yield b"archive"


@pytest.mark.asyncio
async def test_scheduler_adapter_accepts_epoch_milliseconds():
    scheduler = create_autospec(SyncScheduler, instance=True, spec_set=True)
    epoch_ms = 1_750_000_000_000
    await scheduler.schedule_flush_at(epoch_ms=epoch_ms)
    await scheduler.cancel_flush()


@pytest.mark.asyncio
async def test_transport_adapter_exposes_async_helper_and_archive_operations():
    transport = create_autospec(
        GuestSyncTransport, instance=True, spec_set=True
    )
    assert isinstance(GuestSyncTransport.provider_id, property)
    assert not iscoroutinefunction(GuestSyncTransport.supports_pause)
    await transport.exec_helper(request={"op": "probe"})
    await transport.stream_to_guest(remote_path="/workspace", body=_archive())
    await transport.stream_from_guest(remote_path="/workspace")
    await transport.pause_sandbox()


@pytest.mark.asyncio
async def test_tracking_adapter_accepts_streams_revisions_and_scratch_policy():
    tracker = create_autospec(GuestChangeTracker, instance=True, spec_set=True)
    base_archive = _archive()
    since_rev, new_rev = 7, 8
    scratch_policy = ScratchPolicy(ignore=("data/raw/**",), include=())
    await tracker.probe()
    await tracker.hydrate(base_archive=base_archive, base_rev=since_rev)
    await tracker.apply_host_delta(delta=_archive(), new_rev=new_rev)
    await tracker.capture_diff(
        since_rev=new_rev, scratch_policy=scratch_policy
    )
    await tracker.ack_published(new_rev=new_rev)
