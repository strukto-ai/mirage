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

from mirage.commands.spec.types import WordKind
from mirage.policy import (
    CommandContext,
    MountRootPolicy,
    decision_of,
    render_deny,
)
from mirage.policy.builtin.mount_root import (
    has_no_target_flag,
    has_symlink_flag,
)
from mirage.policy.types import CommandWord
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount import MountRegistry


def _registry() -> MountRegistry:
    registry = MountRegistry()
    registry.mount("/data", RAMVFS(), MountMode.WRITE)
    return registry


def _path(virtual: str, raw: str | None = None) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual,
        vfs_path="",
        raw_path=raw or virtual,
        resolved=True,
    )


def _ctx(
    command: str,
    paths: list[PathSpec],
    argv: list[str] | None = None,
    operands: list[PathSpec] | None = None,
) -> CommandContext:
    return CommandContext(
        command=command,
        paths=tuple(paths),
        words=(
            CommandWord(command, WordKind.NAME),
            *(
                CommandWord(p.raw_path, WordKind.OPERAND, path=p)
                for p in (paths if operands is None else operands)
            ),
        ),
        argv=tuple(argv or []),
        cwd="/",
    )


@pytest.mark.parametrize(
    "cmd,needle",
    [
        ("rm", "Is a directory"),
        ("mv", "Device or resource busy"),
        ("ln", "File exists"),
    ],
)
@pytest.mark.asyncio
async def test_mount_root_refuses(cmd, needle):
    # ln refuses a mount root only as the link NAME, which -T pins;
    # without it a directory operand is the directory to link into.
    argv = ["-T"] if cmd == "ln" else []
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx(cmd, [_path("/data")], argv)
    )
    assert deny is not None
    assert needle in deny.reason
    # Every mount-root refusal is the filesystem's own error, in the
    # command's own voice: the command plane renders `<cmd>: <reason>`,
    # and no policy refusal is recorded.
    assert deny.error is not None
    assert render_deny(cmd, deny) == (f"{cmd}: {deny.reason}\n".encode(), 1)
    assert decision_of(deny) is None


@pytest.mark.parametrize("cmd", ["rmdir", "mkdir", "touch"])
@pytest.mark.asyncio
async def test_mount_root_leaves_rmdir_mkdir_and_touch_to_the_command(cmd):
    # GNU answers each of their operands and goes on to the next, naming
    # it as typed: the dispatcher refuses an rmdir of a mount root with
    # EBUSY, mkdir finds the directory already there, and touch sets its
    # times as any directory's. A refusal here would stop the whole line.
    policy = MountRootPolicy(_registry())
    assert await policy.pre_command(_ctx(cmd, [_path("/data")])) is None


@pytest.mark.asyncio
async def test_non_root_paths_and_no_paths_pass():
    policy = MountRootPolicy(_registry())
    for cmd in ("rm", "rmdir", "mv", "mkdir", "touch", "ln"):
        assert (
            await policy.pre_command(_ctx(cmd, [_path("/data/file.txt")]))
            is None
        )
    assert await policy.pre_command(_ctx("rm", [], ["-r"])) is None


@pytest.mark.parametrize(
    "argv,raw,virtual,reason",
    [
        (
            ["-r"],
            "/data/x/..",
            "/data",
            "refusing to remove '.' or '..' directory: skipping '/data/x/..'",
        ),
        (
            ["-r"],
            "//",
            "//",
            "it is dangerous to operate recursively on "
            "'//' (same as '/')\nrm: use --no-preserve-root to override this "
            "failsafe",
        ),
        (
            ["-r", "--no-pres"],
            "/",
            "/",
            "cannot remove '/': Device or resource busy",
        ),
    ],
)
@pytest.mark.asyncio
async def test_rm_refuses_a_mount_root_in_gnu_order(
    argv, raw, virtual, reason
):
    registry = _registry()
    registry.mount("/", RAMVFS(), MountMode.WRITE)
    deny = await MountRootPolicy(registry).pre_command(
        _ctx("rm", [_path(virtual, raw)], argv)
    )
    assert deny is not None
    assert deny.reason == reason


@pytest.mark.asyncio
async def test_rm_r_on_a_mount_root_is_refused_never_an_unmount():
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx("rm", [_path("/data")], ["-rf"])
    )
    assert deny is not None
    assert "Device or resource busy" in deny.reason


@pytest.mark.asyncio
async def test_ln_wording_follows_the_link_kind():
    # GNU words the refusal by link kind: ln -s says "symbolic link",
    # plain ln says "link" (pinned by integ guard_root_ln_is_eexist). A
    # mount root is only refused as the link NAME, which -T pins.
    policy = MountRootPolicy(_registry())
    deny = await policy.pre_command(
        _ctx("ln", [_path("/data/k.txt"), _path("/data")], ["-sT"])
    )
    assert deny is not None
    assert deny.reason == (
        "failed to create symbolic link '/data': File exists"
    )
    deny = await policy.pre_command(
        _ctx("ln", [_path("/data/k.txt"), _path("/data")], ["-T"])
    )
    assert deny is not None
    assert deny.reason == "failed to create link '/data': File exists"


@pytest.mark.asyncio
async def test_ln_judges_its_link_name_not_a_redirect_after_it():
    policy = MountRootPolicy(_registry())
    deny = await policy.pre_command(
        _ctx(
            "ln",
            [_path("/data/k.txt"), _path("/data"), _path("/data/o.txt")],
            ["-sT"],
            [_path("/data/k.txt"), _path("/data")],
        )
    )
    assert deny is not None
    assert deny.reason == (
        "failed to create symbolic link '/data': File exists"
    )


def test_ln_flag_scan_honors_option_boundaries():
    assert has_no_target_flag(("-sT", "a", "b"))
    assert has_no_target_flag(("-s", "--no-target-directory", "a", "b"))
    assert not has_no_target_flag(("-s", "--", "-T", "/mnt"))
    assert not has_no_target_flag(("-SfooT", "a", "b"))
    assert not has_no_target_flag(("-S", "T", "a", "b"))
    assert not has_no_target_flag(("--suffix", "T", "a", "b"))
    assert not has_no_target_flag(("-t", "T", "a"))
    assert has_symlink_flag(("-bs", "a", "b"))
    assert not has_symlink_flag(("-S", "s", "a", "b"))
    assert not has_symlink_flag(("--", "-s", "b"))


@pytest.mark.parametrize(
    "cmd,needle",
    [
        (
            "tar",
            "tar: /data: Cannot open: Device or resource busy\n"
            "tar: Error is not recoverable: exiting now\n",
        ),
        ("zip", "zip: cannot read '/data': Device or resource busy\n"),
        ("cp", "cp: cannot copy '/data': Device or resource busy\n"),
    ],
)
@pytest.mark.asyncio
async def test_whole_mount_archivers_refused(cmd, needle):
    # zip's first operand is the archive it writes, cp's last is the
    # destination, so each line puts the mount root in a source slot.
    operands = {
        "tar": [_path("/data")],
        "zip": [_path("/out.zip"), _path("/data")],
        "cp": [_path("/data"), _path("/dst")],
    }[cmd]
    argv = ["-cf", "/out.tar"] if cmd == "tar" else []
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx(cmd, operands, argv=argv)
    )
    assert deny is not None
    assert render_deny(cmd, deny)[0] == needle.encode()


@pytest.mark.asyncio
async def test_tar_refusal_names_the_operand_as_typed_and_exits_two():
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx("tar", [_path("/data", raw=".")], argv=["-cf", "/out.tar"])
    )
    assert deny is not None
    err, code = render_deny("tar", deny)
    assert b"tar: .: Cannot open" in err
    assert b"Error is not recoverable" in err
    # tar's fatal-error code, from the operand-exit table, not from the
    # policy: a Deny carries no number.
    assert code == 2


@pytest.mark.asyncio
async def test_extracting_into_a_mount_root_is_allowed():
    # `-C /data` is a path-valued flag, so it reaches paths but never
    # operands; refusing it would block the safe direction.
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx(
            "tar",
            [_path("/archive.tar"), _path("/data")],
            operands=[_path("/archive.tar")],
        )
    )
    assert deny is None


@pytest.mark.asyncio
async def test_copying_into_a_mount_root_is_allowed():
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx("cp", [_path("/src/a.txt"), _path("/data")])
    )
    assert deny is None


@pytest.mark.asyncio
async def test_zip_archive_slot_is_not_a_source():
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx("zip", [_path("/data"), _path("/src/a.txt")])
    )
    assert deny is None


@pytest.mark.parametrize(
    "argv,denied",
    [
        (["--exclude", "-d"], True),
        (["--include", "--delete"], True),
        (["--temp-path", "-qd"], True),
        (["--excl", "-d"], True),
        (["-qxd"], True),
        (["--", "--delete"], True),
        (["--exclude=-d", "--delete"], False),
        (["--include", "-d", "-qd"], False),
        (["--del"], False),
    ],
)
@pytest.mark.asyncio
async def test_only_zip_delete_treats_sources_as_members(argv, denied):
    operands = [_path("/out.zip"), _path("/data")]
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx("zip", operands, argv)
    )
    assert (deny is not None) == denied


@pytest.mark.parametrize(
    "argv,denied",
    [
        (["-cf", "/a.tar"], True),
        (["--create", "-f", "/a.tar"], True),
        (["cf", "/a.tar"], True),
        (["-tf", "/a.tar"], False),
        (["-xf", "/a.tar"], False),
        (["xzf", "/a.tar"], False),
        (["-xf", "/a.tar", "-C", "/cache"], False),
    ],
)
@pytest.mark.asyncio
async def test_only_tar_create_reads_its_operands_from_the_filesystem(
    argv, denied
):
    """Under -t and -x an operand names a member, not a path.

    A selector that happens to spell a mount root is not a mount, so
    refusing it would deny an ordinary listing or extraction.
    """
    deny = await MountRootPolicy(_registry()).pre_command(
        _ctx("tar", [_path("/data")], argv=argv)
    )
    assert (deny is not None) is denied


def test_watches_only_the_commands_whose_operands_it_reads():
    policy = MountRootPolicy(_registry())
    for command in ("rm", "rmdir", "mv", "mkdir", "touch", "ln", "tar"):
        assert policy.watches_command(command, "")
    assert policy.watches_command("zip", "") and policy.watches_command(
        "cp", ""
    )
    assert not policy.watches_command("[", "")
    assert not policy.watches_command("cat", "")


GNU_MOUNT_ROOT = [
    (
        "rmdir sub; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'sub': Device or resource busy\n",
        0,
    ),
    (
        "rmdir sub/; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'sub/': Device or resource busy\n",
        0,
    ),
    (
        "rmdir ./sub; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove './sub': Device or resource busy\n",
        0,
    ),
    (
        "mkdir d; rmdir d/../sub; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'd/../sub': Device or resource busy\n",
        0,
    ),
    (
        "mkdir d; rmdir d/..; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'd/..': Directory not empty\n",
        0,
    ),
    (
        "rmdir ..; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove '..': Directory not empty\n",
        0,
    ),
    (
        "rmdir .; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove '.': Invalid argument\n",
        0,
    ),
    (
        "cd sub; rmdir .; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove '.': Invalid argument\n",
        0,
    ),
    (
        "cd sub; rmdir ..; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove '..': Directory not empty\n",
        0,
    ),
    (
        "cd sub; rmdir ../sub; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove '../sub': Device or resource busy\n",
        0,
    ),
    (
        "mkdir sub/e; rmdir sub/e/..; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'sub/e/..': Directory not empty\n",
        0,
    ),
    (
        "rmdir -p sub; echo rc=$?",
        "rc=1\n",
        "rmdir: failed to remove 'sub': Device or resource busy\n",
        0,
    ),
    (
        "rm -r sub/..; echo rc=$?",
        "rc=1\n",
        "rm: refusing to remove '.' or '..' directory: skipping 'sub/..'\n",
        0,
    ),
    (
        "rm -d sub; echo rc=$?",
        "rc=1\n",
        "rm: cannot remove 'sub': Device or resource busy\n",
        0,
    ),
    (
        "rm -rf sub; echo rc=$?; ls",
        "rc=1\nsub\n",
        "rm: cannot remove 'sub': Device or resource busy\n",
        0,
    ),
    (
        "mv sub x; echo rc=$?",
        "rc=1\n",
        "mv: cannot move 'sub' to 'x': Device or resource busy\n",
        0,
    ),
    (
        "mkdir d; rmdir -v d/..; echo rc=$?",
        "rmdir: removing directory, 'd/..'\nrc=1\n",
        "rmdir: failed to remove 'd/..': Directory not empty\n",
        0,
    ),
    (
        "mkdir d; rmdir --ignore-fail-on-non-empty d/..; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir sub; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'sub': File exists\n",
        0,
    ),
    (
        "mkdir ./sub/; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory './sub/': File exists\n",
        0,
    ),
    (
        "mkdir d; mkdir d/../sub; echo rc=$?",
        "rc=1\n",
        "mkdir: cannot create directory 'd/../sub': File exists\n",
        0,
    ),
    (
        "touch sub; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "touch ./sub; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "ln -sT x sub; echo rc=$?",
        "rc=1\n",
        "ln: failed to create symbolic link 'sub': File exists\n",
        0,
    ),
    (
        "ln -sT x ./sub; echo rc=$?",
        "rc=1\n",
        "ln: failed to create symbolic link './sub': File exists\n",
        0,
    ),
    (
        "mkdir e; rmdir sub e; echo rc=$?; ls",
        "rc=1\nsub\n",
        "rmdir: failed to remove 'sub': Device or resource busy\n",
        0,
    ),
    (
        "mkdir e; rmdir e sub; echo rc=$?; ls",
        "rc=1\nsub\n",
        "rmdir: failed to remove 'sub': Device or resource busy\n",
        0,
    ),
    (
        "mkdir e; mkdir sub e/f; echo rc=$?; ls e",
        "rc=1\nf\n",
        "mkdir: cannot create directory 'sub': File exists\n",
        0,
    ),
    (
        "touch g sub h; echo rc=$?; ls",
        "rc=0\ng\nh\nsub\n",
        "",
        0,
    ),
    (
        "touch -d 2001-01-01 sub; "
        "echo rc=$?; "
        'ls -ld --time-style=+%F sub | cut -d" " -f6-',
        "rc=0\n2001-01-01 sub\n",
        "",
        0,
    ),
    (
        "touch -c sub/; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_MOUNT_ROOT
)
async def test_a_mount_root_answers_as_a_mount_point_does(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory with a tmpfs mounted at sub, which mirage mounts on
    # its own: rmdir, mkdir and touch answer each operand as typed and go
    # on, a final `.` or `..` is rmdir(2)'s own refusal, and a mount
    # point's times are set as any directory's.
    ws = Workspace(
        {"/data": RAMVFS(), "/data/sub": RAMVFS()}, mode=MountMode.WRITE
    )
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
