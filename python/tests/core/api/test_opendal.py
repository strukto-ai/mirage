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
import gc
import sys

import pytest

from mirage.core.api.opendal import Listing, Upload

# A listing is cancelled while its request is open, and the thread stands
# still until the answer is in, before Python gets to free the listing.
CANCELLED_MID_REQUEST = """
import asyncio, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import opendal
from mirage.core.api.opendal import Listing

asked, answer, answered = (threading.Event() for _ in range(3))

class Hub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        asked.set()
        answer.wait(10)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"[]")
        answered.set()
    def log_message(self, *args):
        pass

hub = ThreadingHTTPServer(("127.0.0.1", 0), Hub)
threading.Thread(target=hub.serve_forever, daemon=True).start()

class Entries:
    def __init__(self, inner):
        self.inner = inner
    def __aiter__(self):
        return self
    def __anext__(self):
        step = self.inner.__anext__()
        step.add_done_callback(stand_still)
        return step

class Operator:
    def __init__(self):
        # Each has connections of its own.
        self.op = opendal.AsyncOperator(
            "hf",
            repo_type="bucket",
            repo_id="o/b",
            endpoint=f"http://127.0.0.1:{hub.server_port}",
        )
    async def list(self, path, recursive):
        return Entries(await self.op.list(path, recursive=recursive))

def stand_still(step):
    if step.cancelled() and not answer.is_set():
        answer.set()
        answered.wait(10)
        # A call made since has come back, so opendal has that answer too.
        later = threading.Thread(target=asyncio.run, args=(read(),))
        later.start()
        later.join()

async def read():
    try:
        async for entry in Listing(Operator(), "/", recursive=True):
            pass
    except ValueError:
        pass

async def main():
    for _ in range(5):
        for event in (asked, answer, answered):
            event.clear()
        reading = asyncio.create_task(read())
        await asyncio.to_thread(asked.wait, 10)
        reading.cancel()
        await asyncio.wait((reading,))
        assert reading.cancelled()

asyncio.run(main())
print("alive")
"""


class _Held:
    """What opendal hands out: a listing and a file in one, held by each of
    its steps under way.

    Args:
        let_go (list[bool]): on Python letting go of it, whether a step
            under way still holds it.
    """

    def __init__(self, let_go: list[bool]) -> None:
        self.let_go = let_go
        self.steps: list[asyncio.Future] = []

    def _step(self) -> asyncio.Future:
        step = asyncio.get_running_loop().create_future()
        self.steps.append(step)
        return step

    def __aiter__(self) -> "_Held":
        return self

    def __anext__(self) -> asyncio.Future:
        return self._step()

    def write(self, data: bytes) -> asyncio.Future:
        return self._step()

    def close(self) -> asyncio.Future:
        return self._step()

    def __del__(self) -> None:
        self.let_go.append(any(not step.done() for step in self.steps))


class _Operator:
    def __init__(self, let_go: list[bool]) -> None:
        self.let_go = let_go

    async def list(self, path: str, recursive: bool = False) -> _Held:
        return _Held(self.let_go)


async def _cancelled(call) -> None:
    running = asyncio.ensure_future(call)
    for _ in range(3):
        await asyncio.sleep(0)
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running


@pytest.mark.asyncio
async def test_a_cancelled_listing_is_opendals_to_free():
    let_go: list[bool] = []

    async def read():
        return [entry async for entry in Listing(_Operator(let_go), "/")]

    await _cancelled(read())
    assert let_go == [True]


@pytest.mark.asyncio
@pytest.mark.parametrize("step", ["write", "close"])
async def test_a_cancelled_upload_is_opendals_to_free(step):
    let_go: list[bool] = []

    async def send():
        upload = Upload(_Held(let_go))
        await (upload.write(b"x") if step == "write" else upload.close())

    await _cancelled(send())
    assert let_go == [True]


@pytest.mark.asyncio
async def test_an_upload_that_fails_as_it_is_cancelled_says_nothing():
    unread: list[dict] = []
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda _, context: unread.append(context))
    held = _Held([])
    writing = asyncio.ensure_future(Upload(held).write(b"x"))
    await asyncio.sleep(0)
    held.steps.pop().set_exception(OSError("the connection is gone"))
    writing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await writing
    del writing
    gc.collect()
    assert unread == []


@pytest.mark.asyncio
async def test_an_upload_raises_what_its_step_does():
    held = _Held([])
    writing = asyncio.ensure_future(Upload(held).write(b"x"))
    await asyncio.sleep(0)
    held.steps[0].set_exception(OSError("no space left"))
    with pytest.raises(OSError, match="no space left"):
        await writing


@pytest.mark.asyncio
async def test_the_process_outlives_a_listing_cancelled_mid_request():
    # In a process of its own: a listing Python frees crashes it.
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        CANCELLED_MID_REQUEST,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out, err = await child.communicate()
    assert (child.returncode, out, err) == (0, b"alive\n", b"")
