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

import asyncio

import pytest

from mirage.execution.types import MachineName
from mirage.machine.e2b import timeout as e2b_timeout
from mirage.machine.e2b.constants import (
    BUSY_TIMEOUT_SECONDS,
    IDLE_MARGIN_SECONDS,
)
from mirage.machine.e2b.timeout import SandboxTimeout

BOX = MachineName("e2b", "box")
IDLE = 10


class Sent:
    """The timeouts a SandboxTimeout sent E2B, in order: ``hold`` keeps
    one on its way until set, and ``fail`` loses it."""

    def __init__(self, idle: float = IDLE, sandbox: str | None = "sb-1"):
        self.timeouts: list[tuple[str, int]] = []
        self.sandbox = sandbox
        self.hold: asyncio.Event | None = None
        self.fail = False
        self.timeout = SandboxTimeout(
            BOX, idle, lambda: self.sandbox, self.send
        )

    async def send(self, sandbox_id: str, seconds: int) -> None:
        if self.hold is not None:
            await self.hold.wait()
        if self.fail:
            raise RuntimeError("no answer")
        self.timeouts.append((sandbox_id, seconds))


async def _settled():
    for _ in range(5):
        await asyncio.sleep(0)


async def _worked(sent: Sent) -> None:
    await sent.timeout.became_busy()
    sent.timeout.became_idle()
    await _settled()


@pytest.mark.asyncio
async def test_work_sets_the_busy_then_the_idle_timeout():
    sent = Sent()
    await sent.timeout.became_busy()
    await _settled()
    assert sent.timeouts == [("sb-1", BUSY_TIMEOUT_SECONDS)]
    sent.timeout.became_idle()
    await _settled()
    assert sent.timeouts == [("sb-1", BUSY_TIMEOUT_SECONDS), ("sb-1", IDLE)]


@pytest.mark.asyncio
async def test_an_idle_timeout_under_a_second_is_sent_as_one():
    sent = Sent(idle=0.5)
    await _worked(sent)
    assert sent.timeouts[-1] == ("sb-1", 1)


@pytest.mark.asyncio
async def test_timeouts_asked_while_one_is_sent_collapse_to_the_newest():
    sent = Sent()
    sent.hold = asyncio.Event()
    sent.timeout.push(600)
    await _settled()
    sent.timeout.push(20)
    sent.timeout.push(30)
    sent.hold.set()
    await _settled()
    assert [seconds for _, seconds in sent.timeouts] == [600, 30]


@pytest.mark.asyncio
async def test_a_sandbox_not_started_yet_is_sent_no_timeout():
    sent = Sent(sandbox=None)
    await _worked(sent)
    assert sent.timeouts == []


@pytest.mark.asyncio
async def test_long_work_pushes_the_busy_timeout_out_again(monkeypatch):
    monkeypatch.setattr(e2b_timeout, "BUSY_REFRESH_SECONDS", 0.001)
    sent = Sent()

    def busy():
        return [t for _, t in sent.timeouts if t == BUSY_TIMEOUT_SECONDS]

    await sent.timeout.became_busy()
    for _ in range(1000):
        if len(busy()) >= 3:
            break
        await asyncio.sleep(0.001)
    pushed = len(busy())
    sent.timeout.became_idle()
    await asyncio.sleep(0.02)
    assert pushed >= 3
    assert len(busy()) <= pushed + 1
    assert sent.timeouts[-1] == ("sb-1", IDLE)


@pytest.mark.asyncio
async def test_the_idle_timeout_lapses_a_margin_early(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    sent = Sent()
    assert not sent.timeout.lapsed()
    await _worked(sent)
    clock[0] += IDLE - IDLE_MARGIN_SECONDS - 0.01
    assert not sent.timeout.lapsed()
    clock[0] += 0.01
    assert sent.timeout.lapsed()


@pytest.mark.asyncio
async def test_a_lapsed_idle_timeout_is_stale_once(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    sent = Sent()
    await _worked(sent)
    assert not sent.timeout.stale()
    clock[0] += IDLE
    assert sent.timeout.stale()
    assert not sent.timeout.stale()
    assert not sent.timeout.sleeps()


@pytest.mark.asyncio
async def test_work_after_the_idle_timeout_sends_no_busy_timeout(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    sent = Sent()
    await _worked(sent)
    before = list(sent.timeouts)
    clock[0] += IDLE
    await sent.timeout.became_busy()
    await _settled()
    assert sent.timeouts == before
    assert sent.timeout.stale()
    sent.timeout.stop_refresher()


@pytest.mark.asyncio
async def test_the_sandbox_may_sleep_only_while_its_idle_timeout_runs():
    sent = Sent()
    assert not sent.timeout.sleeps()
    await sent.timeout.became_busy()
    assert not sent.timeout.sleeps()
    sent.timeout.became_idle()
    assert sent.timeout.sleeps()
    await _settled()


@pytest.mark.asyncio
async def test_work_out_of_idle_waits_for_its_busy_timeout():
    sent = Sent()
    await _worked(sent)
    sent.hold = asyncio.Event()
    waking = asyncio.create_task(sent.timeout.became_busy())
    await _settled()
    assert not waking.done()
    assert sent.timeout.sleeps()
    sent.hold.set()
    await waking
    assert sent.timeouts[-1] == ("sb-1", BUSY_TIMEOUT_SECONDS)
    assert not sent.timeout.sleeps()
    assert not sent.timeout.stale()
    sent.timeout.stop_refresher()


@pytest.mark.asyncio
async def test_work_out_of_idle_whose_busy_timeout_misses_is_stale():
    sent = Sent()
    await _worked(sent)
    sent.fail = True
    await sent.timeout.became_busy()
    assert sent.timeout.sleeps()
    assert sent.timeout.stale()
    assert not sent.timeout.stale()
    sent.timeout.stop_refresher()


@pytest.mark.asyncio
async def test_work_after_the_idle_timeout_waits_for_a_timeout_on_its_way(
    monkeypatch,
):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    sent = Sent()
    await sent.timeout.became_busy()
    await _settled()
    sent.hold = asyncio.Event()
    sent.timeout.became_idle()
    await _settled()
    clock[0] += IDLE
    waking = asyncio.create_task(sent.timeout.became_busy())
    await _settled()
    assert not waking.done()
    sent.hold.set()
    await waking
    assert sent.timeouts[-1] == ("sb-1", IDLE)
    assert sent.timeout.stale()
    sent.timeout.stop_refresher()


@pytest.mark.asyncio
async def test_work_that_stops_waiting_for_its_busy_timeout_is_kept_up(
    monkeypatch,
):
    monkeypatch.setattr(e2b_timeout, "BUSY_REFRESH_SECONDS", 0.001)
    sent = Sent()

    def busy():
        return [t for _, t in sent.timeouts if t == BUSY_TIMEOUT_SECONDS]

    await _worked(sent)
    before = len(busy())
    sent.hold = asyncio.Event()
    waking = asyncio.create_task(sent.timeout.became_busy())
    await _settled()
    waking.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waking
    sent.hold.set()
    for _ in range(1000):
        if len(busy()) >= before + 2:
            break
        await asyncio.sleep(0.001)
    assert len(busy()) >= before + 2
    sent.timeout.stop_refresher()
