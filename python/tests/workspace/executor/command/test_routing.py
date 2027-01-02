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

from dataclasses import replace

import pytest

from mirage.commands.spec import SPECS
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.io.async_line_iterator import SharedInput
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    UnreadableInput,
)
from mirage.types import Follow, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.command import routing
from mirage.workspace.executor.command.routing import (
    default_cwd_operand,
    followed_stdin,
    merge_scopes,
    path_flag_scopes,
    routable_scopes,
)


def _path(virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual, directory=virtual, vfs_path="", resolved=True
    )


@pytest.mark.parametrize(
    "argv, expected",
    [
        (["--version", ".", "/a", "/b"], True),
        ([".", "/a", "/b", "-V"], True),
        (["--help", ".", "/a", "/b"], True),
        (["--bogus", ".", "/a", "/b"], True),
        ([".", "--", "--version", "/a", "/b"], False),
        (["--arg", "x", "--version", ".", "/a", "/b"], False),
        ([".", "/a", "/b"], False),
    ],
)
def test_option_loop_exits_only_for_a_parsed_early_answer(argv, expected):
    assert routing.option_loop_exits("jq", SPECS["jq"], argv, "/") is expected


def test_option_loop_exit_rules_do_not_apply_to_custom_grammars():
    spec = CommandSpec(arguments=(Argument("--version", action="store_true"),))
    assert not routing.option_loop_exits("jq", spec, ["--version"], "/")
    assert not routing.option_loop_exits("jq", None, ["--version"], "/")


def test_merge_scopes_keeps_operand_order_and_dedupes():
    a, b = _path("/m/a"), _path("/m/b")
    dup = _path("/m/a")
    merged = merge_scopes([a, b], [dup, _path("/m/c")])
    assert [p.virtual for p in merged] == ["/m/a", "/m/b", "/m/c"]


def test_routable_scopes_drop_awk_assignment_operands():
    a, assign, b = _path("/m/a"), _path("/x=1"), _path("/m/b")
    assign = PathSpec(
        virtual="/x=1",
        directory="/",
        vfs_path="",
        resolved=True,
        raw_path="x=1",
    )
    routed = routable_scopes("awk", [a, assign, b])
    assert [p.virtual for p in routed] == ["/m/a", "/m/b"]
    assert routable_scopes("cat", [a, assign, b]) == [a, assign, b]


def test_routable_scopes_keep_a_dash_that_names_an_output():
    src = _path("/m/in")
    dash = PathSpec(
        virtual="/m/-",
        directory="/m",
        vfs_path="",
        resolved=True,
        raw_path="-",
    )
    assert routable_scopes("split", [src, dash]) == [src, dash]
    assert routable_scopes("split", [dash, src]) == [src]
    assert routable_scopes("cat", [src, dash]) == [src]


@pytest.mark.asyncio
async def test_awk_assignment_operand_keeps_the_line_on_one_mount():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("printf '1\\n' > /data/a; printf '2\\n' > /data/b")
        result = await ws.shell("awk '{print x, $0}' /data/a x=5 /data/b")
        assert (result.exit_code, result.stdout) == (0, b" 1\n5 2\n")
    finally:
        await ws.close()


def test_path_flag_scopes_reads_path_valued_flags():
    scopes = path_flag_scopes("shuf", ["--output=/dst/out", "/src/in"], "/")
    assert [s.virtual for s in scopes] == ["/dst/out"]


def test_path_flag_scopes_unknown_command_is_empty():
    assert path_flag_scopes("nosuchcmd", ["-x", "/a"], "/") == []


@pytest.mark.parametrize(
    "cmd, flag",
    [
        ("grep", "-f"),
        ("rg", "-f"),
        ("zgrep", "-f"),
        ("sed", "-f"),
        ("awk", "-f"),
        ("jq", "--from-file"),
    ],
)
def test_path_flag_scopes_leaves_a_program_file_out(cmd: str, flag: str):
    # The program file is read before routing, so a pattern file on
    # another mount does not make the line cross-mount, for every command
    # that reads one: the keys come from the reader's own table.
    assert path_flag_scopes(cmd, [flag, "/other/p", "/data/in"], "/") == []


@pytest.mark.parametrize(
    "cmd, argv",
    [
        ("grep", ["--exclude-from", "/other/skip.lst", "foo", "/data/in"]),
        ("curl", ["-o", "/other/body", "-D", "/data/h", "http://x.test/"]),
        (
            "curl",
            [
                "--dump-header",
                "-",
                "--output",
                "/other/body",
                "http://x.test/",
            ],
        ),
        (
            "jq",
            [
                "--slurpfile",
                "s",
                "/other/s.json",
                "--rawfile",
                "r",
                "/dev/fd/63",
                ".",
            ],
        ),
    ],
)
def test_path_flag_scopes_leaves_dispatch_files_out(cmd: str, argv: list[str]):
    # The handler reaches them through the dispatcher, so they name no
    # mount the line has to run on (DISPATCH_FLAG_KEYS).
    assert path_flag_scopes(cmd, argv, "/") == []


@pytest.mark.asyncio
async def test_rg_searches_the_cwd_once_dash_f_takes_stdin():
    # ripgrep 14.1.1: an attached stdin wins over the cwd, but `-f -`
    # reads it for patterns first, which leaves only the cwd to search.
    # The `-` arrives classified, so its spelling is what says stdin.
    ws = Workspace(mounts={"/ram": (RAMVFS(), MountMode.WRITE)})
    try:
        reg = ws._registry
        dash = PathSpec(
            virtual="/ram/-",
            directory="/ram/",
            vfs_path="",
            resolved=True,
            raw_path="-",
        )
        operand = default_cwd_operand(
            ["rg", "-f", dash], "rg", reg, "/ram", b"a\n"
        )
        assert operand is not None and operand.raw_path == ""
        assert (
            default_cwd_operand(
                ["rg", "-f", _path("/ram/p")], "rg", reg, "/ram", b"a\n"
            )
            is None
        )
        assert (
            default_cwd_operand(["rg", "a"], "rg", reg, "/ram", b"a\n") is None
        )
        # --files lists the cwd, unless a later option searches after all.
        for words, lists in (
            (["rg", "-l", "--files"], True),
            (["rg", "--files", "-l", "a"], False),
            (["rg", "--files", "--json", "a"], False),
        ):
            listed = default_cwd_operand(words, "rg", reg, "/ram", b"a\n")
            assert (listed is not None) == lists
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rg_searches_the_cwd_when_stdin_is_a_device():
    # ripgrep 14.1.1 searches stdin only when a file, FIFO or socket is
    # attached (grep_cli::is_readable_stdin): `rg a < /dev/null` searches
    # the cwd, while an empty file or pipe is still searched.
    ws = Workspace(mounts={"/ram": (RAMVFS(), MountMode.WRITE)})
    try:
        reg = ws._registry
        operand = default_cwd_operand(
            ["rg", "a"], "rg", reg, "/ram", DeviceInput()
        )
        assert operand is not None and operand.raw_path == ""
        assert default_cwd_operand(["rg", "a"], "rg", reg, "/ram", b"") is None
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "raw, stdin, follows, virtual, walk_error",
    [
        (
            "/dev/fd/0",
            UnreadableInput(True),
            Follow.NONE,
            "/dev/fd/0",
            "ENOENT",
        ),
        ("/dev/stdin", UnreadableInput(True), Follow.NONE, "/dev/stdin", None),
        (
            "/dev/stdin",
            UnreadableInput(True),
            Follow.LAST,
            "/dev/stdin",
            "ENOENT",
        ),
        (
            "/dev/stdin/",
            UnreadableInput(True),
            Follow.NONE,
            "/dev/stdin",
            "ENOENT",
        ),
        (
            "/dev/stdin/",
            DirectoryInput("/data/d"),
            Follow.NONE,
            "/data/d",
            None,
        ),
        (
            "/dev/stdin",
            DirectoryInput("/data/d"),
            Follow.DIRECTORY,
            "/data/d",
            None,
        ),
        (
            "/dev/stdin",
            SharedInput(b"x", path="/data/f"),
            Follow.LAST,
            "/data/f",
            None,
        ),
        (
            "/dev/stdin",
            SharedInput(b"x", path="/data/f"),
            Follow.DIRECTORY,
            "/dev/stdin",
            None,
        ),
        ("/dev/stdin", SharedInput(b"x"), Follow.LAST, "/dev/stdin", None),
        (
            "/dev/fd/0/",
            SharedInput(b"x", path="/data/f"),
            Follow.NONE,
            "/dev/fd/0",
            "ENOTDIR",
        ),
        ("/dev/stdin", None, Follow.LAST, "/dev/null", None),
    ],
)
def test_followed_stdin_resolves_the_descriptor_link(
    raw: str,
    stdin: ByteSource | None,
    follows: Follow,
    virtual: str,
    walk_error: str | None,
):
    operand = replace(PathSpec.from_str_path(raw.rstrip("/")), raw_path=raw)
    (word,) = followed_stdin([operand], stdin, follows)
    assert isinstance(word, PathSpec)
    assert (word.virtual, word.raw_path, word.walk_error) == (
        virtual,
        raw,
        walk_error,
    )


def test_followed_stdin_leaves_other_words_alone():
    word = PathSpec.from_str_path("/data/f")
    assert followed_stdin(
        ["-l", word], UnreadableInput(True), Follow.LAST
    ) == [
        "-l",
        word,
    ]
