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

from mirage.core.api.base import BackendClient
from mirage.core.disk.client import DiskState
from mirage.core.ram.client import RAMState
from mirage.vfs.base import VFS
from mirage.vfs.disk.disk import DiskVFS
from mirage.vfs.ram import RAMVFS


def test_base_command_args():
    b = VFS()
    assert isinstance(b.client, BackendClient)


def test_local_command_args():
    b = DiskVFS("/tmp")
    assert isinstance(b.client, DiskState)
    assert b.client.root is not None


def test_memory_command_args():
    b = RAMVFS()
    assert isinstance(b.client, RAMState)
    assert b.client.store is not None
