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

from functools import partial
from typing import Any

import pytest

import mirage.workspace.executor.builtins.dirs.cd as cd_module
from mirage import RAMVFS, MountMode, Workspace
from mirage.types import ContentType, FileStat, FileType, PathSpec
from mirage.utils.clock import Clock, ManualClock
from mirage.utils.path import resolve_symlinks
from mirage.workspace.executor.builtins.dirs import handle_cd
from mirage.workspace.files import Files
from mirage.workspace.session import SessionState
from mirage.workspace.session.session import vars_from_env
from tests.fixtures.fault_ram import FaultRAM


def dispatcher(dirs=(), files=()):
    seen = []

    async def dispatch(_op, scope):
        seen.append(scope.virtual)
        if scope.virtual in dirs:
            return FileStat(name=scope.virtual, type=FileType.DIRECTORY), None
        if scope.virtual in files:
            return FileStat(
                name=scope.virtual,
                type=FileType.FILE,
                content=ContentType.TEXT,
            ), None
        raise FileNotFoundError(scope.virtual)

    return dispatch, seen


def no_mount_root(_path: str) -> bool:
    return False


def session(cwd="/", **env) -> SessionState:
    return SessionState(session_id="test", cwd=cwd, vars=vars_from_env(env))


@pytest.mark.asyncio
async def test_cd_moves_the_session_and_records_the_previous_directory():
    dispatch, _ = dispatcher(dirs={"/data/sub"})
    sess = session(cwd="/data")
    stdout, io, node = await handle_cd(dispatch, no_mount_root, "sub", sess)
    assert io.exit_code == 0
    assert stdout is None
    assert sess.cwd == "/data/sub"
    assert sess.env["OLDPWD"] == "/data"
    assert node.command == "cd sub"


@pytest.mark.asyncio
async def test_cd_to_root_never_consults_the_backend():
    dispatch, seen = dispatcher()
    sess = session(cwd="/data")
    _, io, _ = await handle_cd(dispatch, no_mount_root, "/", sess)
    assert io.exit_code == 0
    assert sess.cwd == "/"
    assert seen == []


@pytest.mark.asyncio
async def test_cd_prints_the_destination_when_asked():
    dispatch, _ = dispatcher(dirs={"/data"})
    stdout, io, _ = await handle_cd(
        dispatch, no_mount_root, "/data", session(), print_path=True
    )
    assert io.exit_code == 0
    assert stdout == b"/data\n"


@pytest.mark.asyncio
async def test_cd_refuses_a_missing_directory_and_leaves_the_cwd_alone():
    dispatch, _ = dispatcher()
    sess = session(cwd="/data")
    _, io, node = await handle_cd(dispatch, no_mount_root, "nope", sess)
    assert io.exit_code == 1
    assert io.stderr == b"bash: cd: nope: No such file or directory\n"
    assert node.exit_code == 1
    assert sess.cwd == "/data"


@pytest.mark.asyncio
async def test_cd_refuses_a_regular_file():
    dispatch, _ = dispatcher(files={"/data/f.txt"})
    sess = session(cwd="/data")
    _, io, _ = await handle_cd(dispatch, no_mount_root, "f.txt", sess)
    assert io.exit_code == 1
    assert io.stderr == b"bash: cd: f.txt: Not a directory\n"
    assert sess.cwd == "/data"


@pytest.mark.asyncio
async def test_cd_accepts_a_mount_root_the_backend_cannot_stat():
    dispatch, _ = dispatcher()
    sess = session()
    _, io, _ = await handle_cd(dispatch, lambda p: p == "/data", "/data", sess)
    assert io.exit_code == 0
    assert sess.cwd == "/data"


@pytest.mark.asyncio
async def test_cd_searches_cdpath_before_the_cwd_relative_candidate():
    dispatch, seen = dispatcher(dirs={"/opt/sub"})
    sess = session(cwd="/data", CDPATH="/opt")
    stdout, io, _ = await handle_cd(
        dispatch, no_mount_root, "sub", sess, cdpath_target="sub"
    )
    assert io.exit_code == 0
    assert sess.cwd == "/opt/sub"
    assert seen == ["/opt/sub"]
    assert stdout == b"/opt/sub\n"


@pytest.mark.asyncio
async def test_cd_falls_back_to_the_cwd_when_no_cdpath_entry_matches():
    dispatch, seen = dispatcher(dirs={"/data/sub"})
    sess = session(cwd="/data", CDPATH="/opt")
    stdout, io, _ = await handle_cd(
        dispatch, no_mount_root, "sub", sess, cdpath_target="sub"
    )
    assert io.exit_code == 0
    assert sess.cwd == "/data/sub"
    assert seen == ["/opt/sub", "/data/sub"]
    assert stdout is None


@pytest.mark.asyncio
async def test_cd_skips_the_cdpath_search_for_an_explicitly_relative_operand():
    dispatch, seen = dispatcher(dirs={"/data/sub"})
    sess = session(cwd="/data", CDPATH="/opt")
    _, io, _ = await handle_cd(
        dispatch, no_mount_root, "./sub", sess, cdpath_target="./sub"
    )
    assert io.exit_code == 0
    assert seen == ["/data/sub"]


@pytest.mark.asyncio
async def test_cd_follows_a_symlink_to_its_target():
    dispatch, _ = dispatcher(dirs={"/real"})
    sess = session()
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/link",
        sess,
        follow=partial(resolve_symlinks, links={"/link": "/real"}),
    )
    assert io.exit_code == 0
    assert sess.cwd == "/real"


@pytest.mark.asyncio
async def test_cd_follows_a_symlink_that_is_only_a_prefix_of_the_operand():
    dispatch, _ = dispatcher(dirs={"/real/sub"})
    sess = session()
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/link/sub",
        sess,
        follow=partial(resolve_symlinks, links={"/link": "/real"}),
    )
    assert io.exit_code == 0
    assert sess.cwd == "/real/sub"


@pytest.mark.asyncio
async def test_cd_follows_a_chain_of_symlinks_to_the_final_target():
    dispatch, _ = dispatcher(dirs={"/real"})
    sess = session()
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/a",
        sess,
        follow=partial(resolve_symlinks, links={"/a": "/b", "/b": "/real"}),
    )
    assert io.exit_code == 0
    assert sess.cwd == "/real"


# GNU bash 5.2 (debian:stable-slim), with /link -> /deep/real:
#   cd -L /link/..      PWD=/            cd -P /link/..      PWD=/deep
#   cd -L /link/sub/..  PWD=/link        cd -P /link/sub/..  PWD=/deep/real
# -L simplifies `..` textually against the path as typed; -P resolves the
# link first, so `..` lands in the target's parent. Either way the name in
# front of a `..` has to be a directory, so the targets exist here (bash
# answers `cd /link/..` over a dangling link with ENOENT). mirage reports the
# physical name in both modes, so the -L rows above land in the same
# directory bash does while spelling it /deep/real.
@pytest.mark.asyncio
async def test_cd_logical_mode_simplifies_dotdot_before_following_links():
    dispatch, _ = dispatcher(dirs={"/deep", "/deep/real"})
    sess = session()
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/link/..",
        sess,
        follow=partial(resolve_symlinks, links={"/link": "/deep/real"}),
    )
    assert io.exit_code == 0
    assert sess.cwd == "/"


@pytest.mark.asyncio
async def test_cd_physical_mode_applies_dotdot_to_the_link_target():
    dispatch, _ = dispatcher(dirs={"/deep", "/deep/real"})
    sess = session()
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/link/..",
        sess,
        follow=partial(resolve_symlinks, links={"/link": "/deep/real"}),
        physical=True,
    )
    assert io.exit_code == 0
    assert sess.cwd == "/deep"


@pytest.mark.asyncio
async def test_cd_physical_mode_resolves_a_link_in_the_middle_of_the_path():
    dispatch, _ = dispatcher(dirs={"/deep/real", "/deep/real/sub"})
    sess = session()
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/link/sub/..",
        sess,
        follow=partial(resolve_symlinks, links={"/link": "/deep/real"}),
        physical=True,
    )
    assert io.exit_code == 0
    assert sess.cwd == "/deep/real"


@pytest.mark.asyncio
async def test_cd_physical_mode_reads_dotdot_off_a_relative_operands_spelling():
    # A relative operand reaches cd as a PathSpec whose `virtual` was
    # already normalized against cwd, so -P has to read `raw_path`.
    dispatch, _ = dispatcher(dirs={"/deep/real"})
    sess = session(cwd="/link/sub")
    operand = PathSpec(
        virtual="/link", directory="/link/", vfs_path="", raw_path=".."
    )
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        operand,
        sess,
        follow=partial(resolve_symlinks, links={"/link": "/deep/real"}),
        physical=True,
    )
    assert io.exit_code == 0
    assert sess.cwd == "/deep/real"


@pytest.mark.asyncio
async def test_cd_normalizes_dotdot_when_the_workspace_has_no_symlinks():
    dispatch, seen = dispatcher(dirs={"/data"})
    sess = session(cwd="/data/sub")
    _, io, _ = await handle_cd(dispatch, no_mount_root, "..", sess)
    assert io.exit_code == 0
    assert seen == ["/data"]
    assert sess.cwd == "/data"


@pytest.mark.asyncio
async def test_cd_reports_eloop_on_a_symlink_cycle():
    dispatch, _ = dispatcher()
    sess = session(cwd="/data")
    _, io, _ = await handle_cd(
        dispatch,
        no_mount_root,
        "/a",
        sess,
        follow=partial(resolve_symlinks, links={"/a": "/b", "/b": "/a"}),
    )
    assert io.exit_code == 1
    assert io.stderr == b"bash: cd: /a: Too many levels of symbolic links\n"
    assert sess.cwd == "/data"


class _ClockSeen(Files):
    seen: list[Clock | None] = []

    def __init__(self, *args: Any, clock: Clock | None = None, **kwargs: Any):
        _ClockSeen.seen.append(clock)
        super().__init__(*args, clock=clock, **kwargs)


@pytest.mark.asyncio
async def test_cd_reads_links_on_the_workspace_clock(monkeypatch):
    monkeypatch.setattr(cd_module, "Files", _ClockSeen)
    _ClockSeen.seen = []
    clock = ManualClock()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        await ws.shell(
            "mkdir /data/d && ln -s /data/d /data/link && cd /data/link"
        )
    finally:
        await ws.close()
    assert _ClockSeen.seen and all(c is clock for c in _ClockSeen.seen)


GNU_CD_REFUSALS = [
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; cd d/e; echo rc=$?",
        "rc=1\n",
        "bash: line 1: cd: d/e: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_CD_REFUSALS
)
async def test_cd_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
