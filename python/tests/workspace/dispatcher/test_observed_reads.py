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

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from mirage.workspace.dispatcher.observed_reads import (
    observe_reads,
    observe_stream,
)
from tests.fixtures.dispatched_ops import path_of


def _read(**changes):
    rec = {"op": "read", "path": "/data/f", "complete": False}
    return SimpleNamespace(**{**rec, "fingerprint": "v1", **changes})


def _call(*records, window=(0, None)):
    return SimpleNamespace(
        path=path_of("/data/f"),
        window=window,
        read_records=records,
        caller="who",
    )


@pytest.mark.parametrize(
    ("record", "window", "delivered", "seen"),
    [
        (_read(complete=True), (0, None), False, True),
        (_read(complete=True), (0, 5), False, False),
        (_read(), (0, 5), True, True),
        (_read(fingerprint=None), (0, None), True, False),
        (_read(path="/data/g"), (0, None), True, False),
        (_read(op="stat"), (0, None), True, False),
    ],
)
def test_a_read_is_observed_once_its_caller_had_it(
    record, window, delivered, seen
):
    mount = MagicMock()
    observe_reads(_call(record, window=window), mount, delivered=delivered)
    observed = [call.args for call in mount.cache_manager.observe.mock_calls]
    assert observed == ([(record, "who")] if seen else [])


@pytest.mark.asyncio
async def test_a_stream_is_observed_as_its_bytes_arrive():
    mount = MagicMock()
    record = _read()

    async def source():
        yield b""
        yield b"x"

    stream = observe_stream(_call(record), mount, source())
    pulled = [await anext(stream), await anext(stream)]
    assert pulled == [b"", b""]
    mount.cache_manager.observe.assert_not_called()
    assert await anext(stream) == b"x"
    mount.cache_manager.observe.assert_called_once_with(record, "who")
    await stream.aclose()
