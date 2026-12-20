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

import os

import pytest

from mirage.accessor.disk import DiskAccessor
from mirage.core.disk.fs.rm import rm_r
from mirage.types import PathSpec


@pytest.mark.skipif(
    os.geteuid() == 0, reason="root ignores the permission bits under test"
)
@pytest.mark.asyncio
async def test_a_refused_entry_is_named_below_the_operand(tmp_path):
    # GNU rm names the entry it could not remove, so the error carries
    # that entry's virtual path, never the host's.
    (tmp_path / "d" / "e").mkdir(parents=True)
    (tmp_path / "d" / "e" / "f").write_text("a")
    (tmp_path / "d" / "e").chmod(0o555)
    operand = PathSpec(vfs_path="d", virtual="/data/d", directory="/data/d")
    try:
        with pytest.raises(PermissionError) as caught:
            await rm_r(DiskAccessor(tmp_path), operand)
    finally:
        (tmp_path / "d" / "e").chmod(0o755)
    assert caught.value.filename.startswith("/data/d/e")
    assert str(tmp_path) not in str(caught.value)
