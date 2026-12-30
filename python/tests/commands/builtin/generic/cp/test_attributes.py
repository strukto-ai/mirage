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

import pytest

from mirage.types import MountMode
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

_CP_SETUP = (
    "cd /d && printf abc > f && chmod 640 f && touch -d '2020-01-02 03:04:05'"
    " f && mkdir -p a/b dest && printf x > a/b/f; "
)


# Each line pinned on debian:stable-slim (coreutils 9.7). Mirrored in
# cp.test.ts.
@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["ram", "disk"])
@pytest.mark.parametrize(
    "line,out,err,code",
    [
        (
            "cp --parents a/b/f dest; find dest | sort",
            "dest\ndest/a\ndest/a/b\ndest/a/b/f\n",
            "",
            0,
        ),
        (
            "cp --parents a/b/f g",
            "",
            "cp: with --parents, the destination must be a directory\n"
            "Try 'cp --help' for more information.\n",
            1,
        ),
        ("cp -s f g; readlink g", "f\n", "", 0),
        (
            "cp -s f a/g",
            "",
            "cp: a/g: can make relative symbolic links only in current"
            " directory\n",
            1,
        ),
        (
            "ln -s t lnk; printf T > t; cp --remove-destination f lnk;"
            " test ! -L lnk && cat t lnk",
            "Tabc",
            "",
            0,
        ),
        (
            "printf zz > g; cp --attributes-only f g; cat g; stat -c '%s' g",
            "zz2\n",
            "",
            0,
        ),
        ("cp --attributes-only f h; stat -c '%s %a' h", "0 640\n", "", 0),
        (
            "printf zz > g; cp --attributes-only -b f g; cat g~; echo; cat g",
            "zz\n",
            "",
            0,
        ),
        ("cp -l f h; cat h", "abc", "", 0),
        (
            "ln -s f l; cp --remove-destination f l; test ! -L l && cat l",
            "abc",
            "",
            0,
        ),
        (
            "ln -s f l; cp -b f l; echo rc=$?; test -L l~ && cat l",
            "rc=0\nabc",
            "",
            0,
        ),
    ],
)
async def test_cp_link_parent_and_attribute_options(
    tmp_path, backend, line, out, err, code
):
    vfs = RAMVFS() if backend == "ram" else DiskVFS(root=str(tmp_path))
    ws = Workspace({"/d": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(_CP_SETUP + line)
        assert (await result.materialize_stdout()).decode() == out
        assert (await result.materialize_stderr()).decode() == err
        assert result.exit_code == code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["ram", "disk"])
async def test_cp_p_keeps_the_mode_and_times(tmp_path, backend):
    vfs = RAMVFS() if backend == "ram" else DiskVFS(root=str(tmp_path))
    ws = Workspace({"/d": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(_CP_SETUP + "cp -p f g; stat -c '%a %Y' f g")
        source, copy = (
            (await result.materialize_stdout()).decode().split("\n")[:2]
        )
        assert source == copy
        assert source.startswith("640 ")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["ram", "disk"])
@pytest.mark.parametrize(
    "line, out",
    [
        ("chmod 750 f; cp f g; stat -c '%a' g", "750\n"),
        ("chmod 4777 f; cp f g; stat -c '%a' g", "755\n"),
        ("chmod 750 f; umask 077; cp f g; stat -c '%a' g", "700\n"),
        (
            "printf x > g; chmod 600 g; chmod 755 f; cp f g; stat -c '%a' g",
            "600\n",
        ),
        (
            "mkdir -m 700 s; mkdir -m 750 s/t; cp -r s u; stat -c '%a' u u/t",
            "700\n750\n",
        ),
        (
            "mkdir -m 777 s u; mkdir -m 700 u/s; cp -r s u; stat -c '%a' u/s",
            "700\n",
        ),
        (
            "chmod 750 f; cp --attributes-only f h; stat -c '%a %s' h",
            "750 0\n",
        ),
    ],
)
async def test_cp_makes_a_new_copy_with_the_source_mode_under_the_umask(
    tmp_path, backend, line, out
):
    vfs = RAMVFS() if backend == "ram" else DiskVFS(root=str(tmp_path))
    ws = Workspace({"/d": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    try:
        result = await ws.shell(_CP_SETUP + line)
        assert (await result.materialize_stdout()).decode() == out
        assert result.exit_code == 0
    finally:
        await ws.close()
