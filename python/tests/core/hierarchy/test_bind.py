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

import gc
import weakref

from mirage.core.hierarchy.bind import per_client

from .conftest import FakeClient


def test_builds_once_per_client():
    built: list[FakeClient] = []

    def build(client: FakeClient) -> list[str]:
        built.append(client)
        return [f"routes-{len(built)}"]

    cached = per_client(build)
    client = FakeClient()
    first = cached(client)
    assert cached(client) is first
    assert built == [client]


def test_distinct_clients_get_distinct_builds():
    cached = per_client(lambda client: object())
    one = FakeClient()
    two = FakeClient()
    assert cached(one) is not cached(two)


def test_cache_is_weak():
    cached = per_client(lambda client: object())
    client = FakeClient()
    cached(client)
    ref = weakref.ref(client)
    del client
    gc.collect()
    assert ref() is None
