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
import errno

import pytest

from mirage.cache.index.scope import command_scope
from mirage.core.object_store.fs.stat import make_stat
from mirage.types import FileStat, FileType
from tests.core.object_store.conftest import (
    MODIFIED,
    FakeStore,
    make_driver,
    make_remembering_driver,
    spec,
)


def test_stat_maps_the_driver_meta_onto_filestat(accessor):
    store = FakeStore({"a.txt": b"hi"})
    stat = make_stat(make_driver(store))
    st = asyncio.run(stat(accessor, spec("/a.txt")))
    assert st.size == 2
    assert st.modified == MODIFIED
    assert st.fingerprint == "fp-a.txt"
    assert st.revision == "rev-a.txt"
    assert st.extra == {"etag": "fp-a.txt"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path,asked",
    [
        # A folder, or a name nothing stands at, is looked at once.
        ("/dir", ["dir", "dir/"]),
        ("/none", ["none", "none/"]),
        # A file is what a stat is asked for most: its row must be live.
        ("/a.txt", ["a.txt", "a.txt"]),
    ],
)
async def test_a_command_stats_one_path_twice(accessor, path, asked):
    driver, seen = make_remembering_driver(
        FakeStore({"a.txt": b"hi", "dir/f": b"x"})
    )
    stat = make_stat(driver)

    async def answer() -> FileStat | None:
        try:
            return await stat(accessor, spec(path))
        except FileNotFoundError:
            return None

    async with command_scope():
        assert await answer() == await answer()
    assert seen == asked


def test_stat_root_is_a_directory_without_connecting(accessor):
    store = FakeStore()
    stat = make_stat(make_driver(store))
    st = asyncio.run(stat(accessor, spec("/")))
    assert st.type == FileType.DIRECTORY
    assert store.connects == 0


def test_stat_prefix_is_a_directory(accessor):
    store = FakeStore({"dir/f.txt": b"x"})
    stat = make_stat(make_driver(store))
    assert asyncio.run(stat(accessor, spec("/dir"))).type == FileType.DIRECTORY


def test_stat_names_a_refused_file_as_typed(accessor):
    # Nothing below the refused key, so it is the file; the store's own
    # error names the key, which carries the mount's prefix.
    store = FakeStore({"rd/b.txt": b"x"})
    store.refused.add("rd/b.txt")
    with pytest.raises(PermissionError) as caught:
        asyncio.run(make_stat(make_driver(store))(accessor, spec("/rd/b.txt")))
    assert caught.value.errno == errno.EACCES
    assert caught.value.filename == "/mnt/rd/b.txt"


@pytest.mark.parametrize(
    "refused, path",
    [({"rd/b.txt", "rd/b.txt/"}, "/rd/b.txt"), ({"rd/"}, "/rd/")],
    ids=["head-and-probe", "probe-only"],
)
def test_stat_names_a_refused_probe(accessor, refused, path):
    # Without ListBucket the probe is refused; a slashed path skips the head.
    store = FakeStore({"rd/b.txt": b"x"})
    store.refused.update(refused)
    with pytest.raises(PermissionError) as caught:
        asyncio.run(make_stat(make_driver(store))(accessor, spec(path)))
    assert caught.value.errno == errno.EACCES
    assert caught.value.filename == "/mnt" + path


def test_stat_reads_a_refused_key_with_keys_below_as_a_directory(accessor):
    # A grant scoped to rd/* refuses HEAD on the bare key rd.
    store = FakeStore({"rd/a.txt": b"x"})
    store.refused.add("rd")
    st = asyncio.run(make_stat(make_driver(store))(accessor, spec("/rd")))
    assert st.type == FileType.DIRECTORY


def test_stat_missing_is_enoent(accessor):
    stat = make_stat(make_driver(FakeStore({"a.txt": b"hi"})))
    with pytest.raises(FileNotFoundError):
        asyncio.run(stat(accessor, spec("/never")))


def test_stat_trailing_slash_prefers_the_coexisting_prefix(accessor):
    store = FakeStore({"csv": b"file", "csv/inner.txt": b"x"})
    stat = make_stat(make_driver(store))
    assert asyncio.run(stat(accessor, spec("/csv"))).type != (
        FileType.DIRECTORY
    )
    assert (
        asyncio.run(stat(accessor, spec("/csv/"))).type == FileType.DIRECTORY
    )
