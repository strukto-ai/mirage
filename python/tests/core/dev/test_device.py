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

from mirage.core.dev.device import active_device
from mirage.core.ram.client import RAMState
from mirage.vfs.dev.store import DevStore
from mirage.vfs.ram.store import RAMStore


def test_active_device_uses_live_dev_state():
    client = RAMState(DevStore())
    assert active_device(client, "/null") == "null"

    del client.store.files["/null"]
    assert active_device(client, "/null") is None

    client.store.files["/null"] = b"regular"
    assert active_device(client, "/null") is None


def test_active_device_is_absent_on_ordinary_ram_store():
    assert active_device(RAMState(RAMStore()), "/null") is None
