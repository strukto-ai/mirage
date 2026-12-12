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
import threading
from collections.abc import Coroutine, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, TypeVar

import mirageworld
from mirageworld import Run, run_token

FIXTURES = Path(__file__).resolve().parents[3] / "integ" / "fixtures"
T = TypeVar("T")

__all__ = ["LoopThread", "Run", "run_token", "serve"]


@contextmanager
def serve(service: str) -> Iterator[str]:
    """Run one of Mirage's fakes on the integ fixtures and yield its
    origin.

    The fake is the one the integ battery runs against, started on a port
    of its own. A bearer token of :func:`run_token`'s shape names its run
    and tenant, for a client whose config takes a bare origin and so
    cannot carry a run's path; any other token routes as before.

    Args:
        service (str): the service, as ``mirageworld list`` names it.
    """
    with mirageworld.serve(
        service,
        FIXTURES,
        env={mirageworld.RUN_TOKEN_ENV: mirageworld.RUN_TOKENS},
    ) as origin:
        yield origin


class LoopThread:
    """An event loop on a thread of its own, for a caller that cannot await.

    A synchronous callable handed to the code under test (a fetch count, a
    rewrite) runs a coroutine here and blocks until it ends; the fake it
    reaches is another process, so the caller's own loop waiting meanwhile
    holds nothing up.
    """

    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever)
        self.thread.start()

    def run(self, call: Coroutine[Any, Any, T]) -> T:
        """Run ``call`` on this thread's loop and return what it returns.

        Args:
            call (Coroutine[Any, Any, T]): the coroutine to run.
        """
        return asyncio.run_coroutine_threadsafe(call, self.loop).result()

    def close(self) -> None:
        """Stop the loop and its thread."""
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join()
        self.loop.close()
