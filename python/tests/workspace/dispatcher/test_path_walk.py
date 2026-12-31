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

import dataclasses
import errno

import pytest

from mirage.types import (
    MountMode,
    PathSpec,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


@pytest.mark.asyncio
async def test_a_copy_writes_through_a_link_at_the_destination():
    # A copy writes its destination as a write does: the bytes land in
    # the link's target and the link stays.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("echo tgt > /ram/t.txt")
        await ws.shell("ln -s t.txt /ram/link")
        await ws.dispatch(
            "copy",
            PathSpec.from_str_path("/ram/a.txt"),
            dst=PathSpec.from_str_path("/ram/link"),
        )
        assert ws._namespace.readlink("/ram/link") == "t.txt"
        assert (await ws.shell("cat /ram/t.txt")).stdout == b"hi\n"


@pytest.mark.asyncio
async def test_a_copy_onto_a_link_to_its_source_is_refused():
    # Followed, both ends name one file, and a backend that replaces
    # its destination would delete the source before copying it.
    with Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("echo hi > /ram/a.txt")
        await ws.shell("ln -s a.txt /ram/self")
        with pytest.raises(OSError) as caught:
            await ws.dispatch(
                "copy",
                PathSpec.from_str_path("/ram/a.txt"),
                dst=PathSpec.from_str_path("/ram/self"),
            )
        assert caught.value.errno == errno.EINVAL
        assert (await ws.shell("cat /ram/a.txt")).stdout == b"hi\n"


@pytest.mark.asyncio
async def test_a_listing_that_does_not_follow_stops_at_a_link():
    # As open(2) answers a link with O_DIRECTORY | O_NOFOLLOW. A listing
    # that follows names the children under the link it was handed.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir /data/d && echo hi > /data/d/f.txt")
    await ws.shell("ln -s /data/d /data/dlink")
    link = PathSpec.from_str_path("/data/dlink")
    with pytest.raises(NotADirectoryError):
        await ws.dispatch("readdir", link, nofollow=True)
    listed, _ = await ws.dispatch("readdir", link)
    assert listed == ["/data/dlink/f.txt"]
    # A caller that already followed the link hands the directory it
    # reached, its typed spelling riding along, and lists that one.
    reached = dataclasses.replace(
        PathSpec.from_str_path("/data/d"),
        raw_path="/data/dlink/",
        dotted="/data/dlink/",
    )
    listed, _ = await ws.dispatch("readdir", reached)
    assert listed == ["/data/d/f.txt"]
    direct = PathSpec.from_str_path("/data/d")
    listed, _ = await ws.dispatch("readdir", direct)
    listed.append("/data/d/output-only")
    listed, _ = await ws.dispatch("readdir", direct)
    assert listed == ["/data/d/f.txt"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path, dotted, names",
    [
        # Below a link, and at a second one the first leads to.
        ("/data/one/d", None, ["/data/one/d/f"]),
        ("/data/one/two", None, ["/data/one/two/g"]),
        ("/data/one/two", "/data/one/./two/", ["/data/one/two/g"]),
        # `..` after a link leaves the folder the link leads to.
        ("/data/one", "/data/one/two/..", ["/far/two", "/far/up"]),
    ],
)
async def test_a_listing_keeps_every_link_on_the_path_it_was_handed(
    path, dotted, names
):
    ws = Workspace(
        {"/data/": RAMVFS(), "/far/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell(
        "mkdir -p /data/real/d /far/up /far/two; echo hi > /far/two/g"
    )
    await ws.shell("echo hi > /data/real/d/f; ln -s /data/real /data/one")
    await ws.shell("ln -s /far/two /data/real/two")
    spec = dataclasses.replace(PathSpec.from_str_path(path), dotted=dotted)
    listed, _ = await ws.dispatch("readdir", spec)
    assert sorted(entry.rstrip("/") for entry in listed) == names
    await ws.close()
