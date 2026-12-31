import errno

import pytest

from mirage import (
    RAMVFS,
    Deny,
    MountMode,
    Policy,
    Session,
    Workspace,
    code_mode,
    functions_cli,
)
from mirage.context.session_context import (
    reset_caller,
    set_current_session,
)
from mirage.io.errors import MemoryExhausted
from mirage.machine.handle import MachineHandle
from mirage.policy import Route, VfsContext
from mirage.policy.constants import ALL_COMMANDS
from mirage.runtime.python.local.runtime import LocalRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import RunResult
from mirage.types import FileStat, FileType, Limit, PathSpec
from mirage.vfs.base import VFS
from mirage.vfs.disk import DiskVFS
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.operations import number_lines
from mirage.workspace.agent.types import ToolResult
from mirage.workspace.files import Files
from mirage.workspace.store.ram import RAMWorkspaceStateStore
from mirage.workspace.tools.constants import TOOL_NAMES
from tests.fixtures.vfs_io import render

# The tools a workspace with no machine offers: every one but
# code_execute and code_wait, which require a sandbox.
FILE_TOOLS = TOOL_NAMES[:-2]


@pytest.fixture
def workspace():
    return Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)


@pytest.fixture
def ops(workspace):
    return workspace.tools


@pytest.mark.asyncio
async def test_shell_echo(ops):
    result = await ops.shell("echo hello")
    assert "hello" in result.text
    assert result.is_error is False


@pytest.mark.asyncio
async def test_shell_pipe(ops, workspace):
    await workspace.vfs.write("/pipe.txt", b"aaa\nbbb\naaa\n")
    result = await ops.shell("cat /pipe.txt | sort | uniq | wc -l")
    assert "2" in result.text


@pytest.mark.asyncio
async def test_shell_reports_failure(ops):
    result = await ops.shell("ls /nowhere")
    assert result.is_error is True


@pytest.mark.asyncio
async def test_read_numbers_lines(ops, workspace):
    await workspace.vfs.write("/hello.txt", b"line1\nline2\n")
    result = await ops.read("/hello.txt")
    assert result.text == "     1\tline1\n     2\tline2\n"
    assert result.is_error is False


@pytest.mark.asyncio
async def test_read_offset_and_limit(ops, workspace):
    await workspace.vfs.write("/multi.txt", b"a\nb\nc\nd\ne\n")
    result = await ops.read("/multi.txt", offset=1, limit=2)
    assert result.text == "     2\tb\n     3\tc\n"


async def _render_tally(client, path: PathSpec, **kwargs) -> bytes:
    return b"header:view"


@pytest.mark.asyncio
async def test_agent_reads_the_bytes_it_can_edit():
    ram = render(RAMVFS(), ".tally", _render_tally)
    with Workspace(
        {"/data": ram},
        mode=MountMode.WRITE,
        profiles={"review": {"mounts": {"/data": "read"}}},
    ) as ws:
        path = "/data/file.tally"
        await ws.vfs.write(path, b"header:stored")
        reviewer = await ws.session("reader", profile="review")
        assert (await reviewer.tools.read(path)).text == "     1\theader:view"
        assert (await reviewer.tools.read(path, -1)).text.endswith(
            "header:view"
        )
        assert (await ws.tools.read(path)).text == "     1\theader:stored"
        assert not (await ws.tools.edit(path, "header", "new")).is_error
        assert await ws.vfs.read(path, raw=True) == b"new:stored"
        await ws.vfs.write(path, b"changed")
        assert (await ws.tools.write(path, "overwrite")).is_error


@pytest.mark.asyncio
async def test_read_only_preview_keeps_the_last_writable_version(workspace):
    path = "/notes.txt"
    agent = await workspace.session("agent")
    await workspace.vfs.write(path, b"old\n")
    assert (await agent.tools.read(path)).text == "     1\told\n"
    await workspace.vfs.write(path, b"new\ntail\n")
    await workspace.set_session_profile("agent", {"mounts": {"/": "read"}})
    preview = await agent.tools.read(path, limit=1)
    assert preview.text == "     1\tnew\n"

    await workspace.set_session_profile("agent", {})
    stale = await agent.tools.edit(path, "new", "edited")
    assert stale.is_error and "changed since it was read" in stale.text
    await agent.tools.read(path)
    assert not (await agent.tools.edit(path, "new", "edited")).is_error
    assert await workspace.vfs.read(path) == b"edited\ntail\n"


@pytest.mark.asyncio
async def test_text_edits_preserve_bytes_or_refuse_the_entire_batch(
    ops, workspace
):
    original = b"prefix:payload\xff\n"
    await workspace.vfs.write("/text", b"\xef\xbb\xbfprefix")
    await workspace.vfs.write("/binary", original)
    result = await ops.batch_edit(
        [
            ("/text", "prefix", "new", False),
            ("/binary", "prefix", "new", False),
        ]
    )
    assert result.is_error
    assert result.text == "Error: file '/binary' is not valid UTF-8"
    assert await workspace.vfs.read("/binary") == original
    assert await workspace.vfs.read("/text") == b"\xef\xbb\xbfprefix"
    assert not (await ops.edit("/text", "prefix", "new")).is_error
    assert await workspace.vfs.read("/text") == b"\xef\xbb\xbfnew"


class _Lines(VFS):
    name = "lines"
    caches_reads = True

    def __init__(self):
        super().__init__()
        self.pulls = 0
        self.closed = 0

    async def read(self, path, offset=0, size=None):
        return self.parts()

    async def parts(self):
        try:
            for part in (b"skip\n\xc3", b"\xa9\r\n\n", b"last"):
                self.pulls += 1
                yield part
        finally:
            self.closed += 1


@pytest.mark.asyncio
async def test_read_only_preview_stops_and_leaves_no_partial_cache():
    lines = _Lines()
    with Workspace(
        {"/logs": (lines, MountMode.READ), "/tmp": (RAMVFS(), MountMode.WRITE)}
    ) as ws:
        assert (await ws.shell("ln -s /logs/a /tmp/alias")).exit_code == 0
        preview = await ws.tools.read("/tmp/alias", offset=1, limit=2)
        assert preview.text == "     2\té\r\n     3\t\n"
        assert (lines.pulls, lines.closed) == (2, 1)
        full = await ws.tools.read("/logs/a")
        assert full.text == "     1\tskip\n     2\té\r\n     3\t\n     4\tlast"
        assert (lines.pulls, lines.closed) == (5, 2)
        assert (await ws.tools.read("/logs/a", offset=10)).text == ""
        assert (await ws.tools.read("/logs/a", limit=0)).text == ""


@pytest.mark.asyncio
async def test_read_missing(ops):
    result = await ops.read("/nonexistent.txt")
    assert result.is_error is True
    assert "not found" in result.text


@pytest.mark.asyncio
async def test_write_then_read_back(ops, workspace):
    result = await ops.write("/new.txt", "hello world")
    assert result.is_error is False
    assert await workspace.vfs.read("/new.txt") == b"hello world"


@pytest.mark.asyncio
async def test_write_refuses_an_unread_file(ops, workspace):
    await workspace.vfs.write("/exists.txt", b"first")
    result = await ops.write("/exists.txt", "second")
    assert result.is_error is True
    assert "read all of it before overwriting it" in result.text
    assert await workspace.vfs.read("/exists.txt") == b"first"


@pytest.mark.asyncio
async def test_write_refuses_a_partly_read_file(ops, workspace):
    await workspace.vfs.write("/three.txt", b"1\n2\n3\n")
    await ops.read("/three.txt", 0, 1)
    result = await ops.write("/three.txt", "x")
    assert result.is_error is True
    assert "read all of it before overwriting it" in result.text
    assert await workspace.vfs.read("/three.txt") == b"1\n2\n3\n"


@pytest.mark.asyncio
async def test_a_negative_offset_never_counts_as_a_full_read(ops, workspace):
    await workspace.vfs.write("/a.txt", b"top\nbottom\n")
    await ops.read("/a.txt", offset=-1)
    assert (await ops.write("/a.txt", "replace")).is_error


@pytest.mark.asyncio
async def test_preview_after_a_change_requires_a_new_full_read(ops, workspace):
    await workspace.vfs.write("/a.txt", b"top\nold\n")
    assert (await workspace.shell("ln -s /a.txt /alias")).exit_code == 0
    await ops.read("/a.txt")
    await workspace.vfs.write("/a.txt", b"top\nnew\n")
    assert (await ops.read("/alias", limit=1)).text == "     1\ttop\n"
    result = await ops.batch_write([("/other", "ok"), ("/a.txt", "replace")])
    assert result.is_error
    assert "read all of it before overwriting it" in result.text
    assert not await workspace.vfs.exists("/other")
    assert await workspace.vfs.read("/a.txt") == b"top\nnew\n"
    await ops.read("/alias")
    assert not (await ops.write("/a.txt", "replace")).is_error


@pytest.mark.asyncio
async def test_preview_keeps_a_full_read_of_the_same_version(ops, workspace):
    await workspace.vfs.write("/a.txt", b"top\nold\n")
    await ops.read("/a.txt")
    await ops.read("/a.txt", limit=1)
    assert not (await ops.edit("/a.txt", "top", "heading")).is_error
    assert not (await ops.write("/a.txt", "replace")).is_error


@pytest.mark.asyncio
async def test_edit_after_a_preview_does_not_grant_overwrite(ops, workspace):
    await ops.write("/a.txt", "top\nold\n")
    await workspace.vfs.write("/a.txt", b"top\nnew\n")
    await ops.read("/a.txt", limit=1)
    assert not (await ops.edit("/a.txt", "top", "heading")).is_error
    assert (await ops.write("/a.txt", "replace")).is_error
    assert await workspace.vfs.read("/a.txt") == b"heading\nnew\n"


@pytest.mark.asyncio
async def test_write_overwrites_a_read_file(ops, workspace):
    await workspace.vfs.write("/exists.txt", b"first")
    await ops.read("/exists.txt")
    result = await ops.write("/exists.txt", "second")
    assert result.is_error is False
    assert await workspace.vfs.read("/exists.txt") == b"second"


@pytest.mark.asyncio
async def test_write_refuses_a_file_changed_since_read(ops, workspace):
    await workspace.vfs.write("/exists.txt", b"first")
    await ops.read("/exists.txt")
    await workspace.vfs.write("/exists.txt", b"moved")
    result = await ops.write("/exists.txt", "second")
    assert result.is_error is True
    assert "changed since it was read" in result.text
    assert await workspace.vfs.read("/exists.txt") == b"moved"


@pytest.mark.asyncio
async def test_write_creates_parents(ops, workspace):
    result = await ops.write("/nested/deep/file.txt", "hi")
    assert result.is_error is False
    assert await workspace.vfs.read("/nested/deep/file.txt") == b"hi"


@pytest.mark.asyncio
async def test_edit_replaces_once(ops, workspace):
    await workspace.vfs.write("/edit.txt", b"foo bar baz")
    result = await ops.edit("/edit.txt", "bar", "qux")
    assert result.is_error is False
    assert await workspace.vfs.read("/edit.txt") == b"foo qux baz"


@pytest.mark.asyncio
async def test_edit_keeps_a_utf8_bom(ops, workspace):
    await workspace.vfs.write("/bom.txt", b"\xef\xbb\xbfhello world")
    result = await ops.edit("/bom.txt", "world", "there")
    assert result.is_error is False
    assert await workspace.vfs.read("/bom.txt") == b"\xef\xbb\xbfhello there"


@pytest.mark.asyncio
async def test_edit_missing_file(ops):
    result = await ops.edit("/missing.txt", "x", "y")
    assert result.is_error is True
    assert "not found" in result.text


@pytest.mark.asyncio
async def test_edit_string_not_found(ops, workspace):
    await workspace.vfs.write("/nostr.txt", b"hello world")
    result = await ops.edit("/nostr.txt", "xyz", "abc")
    assert result.is_error is True
    assert "string not found in file" in result.text


@pytest.mark.asyncio
async def test_edit_refuses_ambiguous(ops, workspace):
    await workspace.vfs.write("/multi.txt", b"aa bb aa")
    result = await ops.edit("/multi.txt", "aa", "cc")
    assert result.is_error is True
    assert "replace_all" in result.text
    assert await workspace.vfs.read("/multi.txt") == b"aa bb aa"


@pytest.mark.asyncio
async def test_edit_replace_all(ops, workspace):
    await workspace.vfs.write("/all.txt", b"aa bb aa")
    result = await ops.edit("/all.txt", "aa", "cc", replace_all=True)
    assert result.is_error is False
    assert "2 occurrence(s)" in result.text
    assert await workspace.vfs.read("/all.txt") == b"cc bb cc"


@pytest.mark.asyncio
async def test_a_write_list_writes_every_file(ops, workspace):
    await workspace.vfs.write("/old.txt", b"first")
    await ops.read("/old.txt")
    result = await ops.call(
        "write",
        {
            "files": [
                {"path": "/old.txt", "content": "second"},
                {"path": "/new/deep.txt", "content": "made"},
            ]
        },
    )
    assert result == ToolResult("Written: /old.txt\nWritten: /new/deep.txt\n")
    assert await workspace.vfs.read("/old.txt") == b"second"
    assert await workspace.vfs.read("/new/deep.txt") == b"made"


@pytest.mark.asyncio
async def test_a_write_list_with_one_bad_file_writes_none(ops, workspace):
    # An unread file, a file changed since it was read and a file listed
    # twice each refuse the whole list before anything is written.
    await workspace.vfs.write("/unread.txt", b"x")
    await workspace.vfs.write("/moved.txt", b"x")
    await ops.read("/moved.txt")
    await workspace.vfs.write("/moved.txt", b"y")
    unread = await ops.batch_write([("/a.txt", "a"), ("/unread.txt", "b")])
    assert unread.is_error
    assert "read all of it before overwriting it" in unread.text
    moved = await ops.batch_write([("/a.txt", "a"), ("/moved.txt", "b")])
    assert moved.is_error
    assert "changed since it was read" in moved.text
    twice = await ops.batch_write([("/a.txt", "a"), ("a.txt", "b")])
    assert twice == ToolResult("Error: file '/a.txt' is listed twice", True)
    assert not await workspace.vfs.exists("/a.txt")
    assert await workspace.vfs.read("/moved.txt") == b"y"


@pytest.mark.asyncio
async def test_an_edit_list_applies_in_order_across_files(ops, workspace):
    await workspace.vfs.write("/one.txt", b"alpha beta")
    await workspace.vfs.write("/two.txt", b"x x x")
    result = await ops.call(
        "edit",
        {
            "edits": [
                {
                    "path": "/one.txt",
                    "old_string": "alpha",
                    "new_string": "gamma",
                },
                {
                    "path": "/two.txt",
                    "old_string": "x",
                    "new_string": "y",
                    "replace_all": True,
                },
                {
                    "path": "/one.txt",
                    "old_string": "gamma beta",
                    "new_string": "done",
                },
            ]
        },
    )
    assert result == ToolResult(
        "Edited: /one.txt (2 occurrence(s))\nEdited: /two.txt (3 occurrence(s))\n"
    )
    assert await workspace.vfs.read("/one.txt") == b"done"
    assert await workspace.vfs.read("/two.txt") == b"y y y"


@pytest.mark.asyncio
async def test_an_edit_list_with_one_bad_edit_writes_none(ops, workspace):
    await workspace.vfs.write("/one.txt", b"alpha")
    await workspace.vfs.write("/two.txt", b"x x")
    missing = await ops.batch_edit(
        [("/one.txt", "alpha", "gamma", False), ("/two.txt", "zz", "y", False)]
    )
    assert missing == ToolResult(
        "Error: edit 2 (/two.txt): string not found in file: 'zz'", True
    )
    twice = await ops.batch_edit(
        [("/one.txt", "alpha", "gamma", False), ("/two.txt", "x", "y", False)]
    )
    assert twice == ToolResult(
        "Error: edit 2 (/two.txt): string appears 2 times. Pass replace_all=true",
        True,
    )
    gone = await ops.batch_edit(
        [("/one.txt", "alpha", "gamma", False), ("/nope.txt", "a", "b", False)]
    )
    assert gone == ToolResult("Error: file '/nope.txt' not found", True)
    assert await workspace.vfs.read("/one.txt") == b"alpha"
    assert await workspace.vfs.read("/two.txt") == b"x x"


@pytest.mark.asyncio
async def test_a_list_reports_each_file_a_store_did_not_take(tmp_path):
    # A disk mount writes each file on its own: one that fails is named,
    # the one that landed stays written, and the call is a failure.
    ws = Workspace(
        {"/d/": DiskVFS(str(tmp_path)), "/ro/": (RAMVFS(), MountMode.READ)},
        mode=MountMode.WRITE,
    )
    try:
        result = await ws.tools.batch_write(
            [("/d/a.txt", "a"), ("/ro/b.txt", "b")]
        )
        assert result.is_error
        assert result.text.startswith(
            "Written: /d/a.txt\nNot written: /ro/b.txt ("
        )
        assert (tmp_path / "a.txt").read_text() == "a"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_tool_takes_one_form_or_the_list(ops):
    both = await ops.call(
        "write",
        {
            "path": "/a",
            "content": "a",
            "files": [{"path": "/b", "content": "b"}],
        },
    )
    assert both == ToolResult(
        "Error: pass files, or path and content, not both", True
    )
    neither = await ops.call("write", {"path": "/a"})
    assert neither == ToolResult(
        "Error: pass path and content, or files", True
    )
    mixed = await ops.call(
        "edit",
        {
            "replace_all": True,
            "edits": [{"path": "/a", "old_string": "a", "new_string": "b"}],
        },
    )
    assert mixed.is_error
    assert "not both" in mixed.text
    short = await ops.call("edit", {"path": "/a", "old_string": "a"})
    assert short == ToolResult(
        "Error: pass path, old_string and new_string, or edits", True
    )


@pytest.mark.asyncio
async def test_a_relative_path_resolves_against_the_cwd(ops, workspace):
    await ops.shell("mkdir -p /w && cd /w")
    wrote = await ops.write("a.txt", "hello\n")
    read = await ops.read("a.txt")
    edited = await ops.edit("a.txt", "hello", "hi")
    assert wrote.text == "Written: /w/a.txt"
    assert read.text == "     1\thello\n"
    assert edited.text == "Edited: /w/a.txt (1 occurrence(s))"
    assert await workspace.vfs.read("/w/a.txt") == b"hi\n"
    assert not await workspace.vfs.exists("/a.txt")


@pytest.mark.asyncio
async def test_a_relative_path_follows_a_link_before_its_dots(ops):
    await ops.shell(
        "mkdir -p /data/dir /src && echo far > /data/config.txt"
        " && echo near > /src/config.txt && ln -s /data/dir /src/link"
        " && cd /src"
    )
    read = await ops.read("link/../config.txt")
    assert read.text == "     1\tfar\n"


@pytest.mark.asyncio
async def test_another_spelling_keeps_the_read_history(ops, workspace):
    await ops.shell(
        "mkdir -p /w && cd /w && echo one > a.txt && echo two > b.txt"
    )
    await ops.read("a.txt")
    await ops.read("b.txt")
    await workspace.vfs.write("/w/a.txt", b"moved\n")
    stale = await ops.edit("./a.txt", "moved", "x")
    rewritten = await ops.write("/w/./b.txt", "three\n")
    assert stale.is_error and "changed since it was read" in stale.text
    assert rewritten.is_error is False


@pytest.mark.asyncio
async def test_a_link_spelling_keeps_the_read_history(ops, workspace):
    await ops.shell(
        "mkdir -p /w /data/dir && cd /w && echo far > /data/config.txt"
        " && ln -s /data/dir /w/link"
    )
    await ops.read("/data/config.txt")
    await workspace.vfs.write("/data/config.txt", b"moved\n")
    linked = await ops.edit("link/../config.txt", "moved", "x")
    assert linked.is_error and "changed since it was read" in linked.text


@pytest.mark.asyncio
async def test_ls(ops):
    await ops.write("/dir/a.txt", "a")
    await ops.write("/dir/b.txt", "b")
    result = await ops.ls("/dir")
    assert "a.txt" in result.text
    assert "b.txt" in result.text


@pytest.mark.asyncio
async def test_grep(ops, workspace):
    await workspace.vfs.write(
        "/search.txt", b"hello world\ngoodbye world\nhello again\n"
    )
    result = await ops.grep("hello", "/")
    assert "hello" in result.text
    assert result.is_error is False


@pytest.mark.asyncio
async def test_grep_reports_no_match_as_success(ops, workspace):
    # grep exits 1 when nothing matched. That is the empty answer, not a
    # broken search, so the agent must not be told the call failed.
    await workspace.vfs.write("/search.txt", b"hello world\n")
    result = await ops.grep("nothing-matches-this", "/")
    assert result.is_error is False


@pytest.mark.asyncio
async def test_grep_reports_a_real_failure_as_an_error(ops):
    # An unreadable path exits 2. Reported as a success, the diagnostic
    # would read to the agent like a search that found nothing.
    result = await ops.grep("hello", "/nope.txt")
    assert result.is_error is True


@pytest.mark.asyncio
async def test_ls_quotes_awkward_paths(ops):
    await ops.write("/od d/a.txt", "a")
    result = await ops.ls("/od d")
    assert "a.txt" in result.text


def test_number_lines_splits_on_newline_only():
    # str.splitlines would break on the form feed and renumber, which
    # is how this drifted from the TypeScript tool.
    assert number_lines("a\x0cb\n", 0, 10) == "     1\ta\x0cb\n"


def test_number_lines_keeps_unterminated_last_line():
    assert number_lines("a\nb", 0, 10) == "     1\ta\n     2\tb"


def test_number_lines_empty():
    assert number_lines("", 0, 10) == ""


@pytest.mark.asyncio
async def test_glob_finds_files_by_name(ops):
    await ops.write("/src/a.py", "a")
    await ops.write("/src/deep/b.py", "b")
    await ops.write("/src/c.txt", "c")
    result = await ops.glob("**/*.py", "/src")
    assert result.text.split() == ["/src/a.py", "/src/deep/b.py"]
    assert result.is_error is False


@pytest.mark.asyncio
async def test_glob_matches_a_pattern_with_directories_in_it(ops):
    await ops.write("/src/deep/b.py", "b")
    result = await ops.glob("src/**/*.py")
    assert result.text.split() == ["/src/deep/b.py"]


@pytest.mark.asyncio
async def test_glob_follows_a_link_to_a_file(ops):
    await ops.write("/src/a.py", "a")
    await ops.shell("ln -s /src/a.py /src/link.py")
    await ops.shell("ln -s /src/none.py /src/dangling.py")
    result = await ops.glob("*.py", "/src")
    assert result.text.split() == ["/src/a.py", "/src/link.py"]


@pytest.mark.asyncio
async def test_glob_skips_directories(ops):
    await ops.write("/cache.py/inner.txt", "x")
    await ops.write("/src/a.py", "a")
    result = await ops.glob("**/*.py")
    assert result.text.split() == ["/src/a.py"]


@pytest.mark.asyncio
async def test_glob_matches_only_the_named_level(ops):
    await ops.write("/src/a.py", "a")
    await ops.write("/src/deep/b.py", "b")
    result = await ops.glob("*.py", "/src")
    assert result.text.split() == ["/src/a.py"]


@pytest.mark.asyncio
async def test_file_actions_use_the_session_shell_and_files(ops):
    await ops.call("shell", {"command": "printf 'axb\\na.b\\na.b\\n' > /log"})
    result = await ops.call(
        "grep",
        {
            "path": "/log",
            "pattern": "a.b",
            "fixed_strings": True,
            "context": 1,
            "max_count": 1,
        },
    )
    assert result.text == "1-axb\n2:a.b\n3-a.b\n"


@pytest.mark.asyncio
async def test_grep_takes_gnu_options(ops):
    await ops.write("/src/a.py", "Needle\nhay\n")
    await ops.write("/src/b.txt", "needle\n")
    loose = await ops.grep("needle", "/src", ignore_case=True, include="*.py")
    names = await ops.grep("needle", "/src", files_with_matches=True)
    counted = await ops.grep("e", "/src/a.py", count=True)
    literal = await ops.grep("-dash", "/src")
    assert loose.text == "/src/a.py:1:Needle\n"
    assert names.text == "/src/b.txt\n"
    assert counted.text == "1\n"
    assert literal.is_error is False


async def _guarded() -> Workspace:
    ws = Workspace(
        {"/": RAMVFS(), "/vault": RAMVFS(), "/ro": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "guarded": {
                "paths": {"hide": ["/vault"]},
                "mounts": {"/ro": {"mode": "r"}},
            }
        },
    )
    await ws.shell("echo key > /vault/key.txt && echo r > /ro/r.txt")
    ws.create_session("agent", profile="guarded")
    return ws


@pytest.mark.asyncio
async def test_every_tool_acts_under_the_session_profile():
    ws = await _guarded()
    ops = Session(ws, "agent").tools
    try:
        read = await ops.call("read", {"path": "/vault/key.txt"})
        listed = await ops.call("ls", {"path": "/"})
        globbed = await ops.call("glob", {"pattern": "/*/*.txt"})
        found = await ops.call("grep", {"pattern": "key", "path": "/vault"})
        shown = await ops.call("read", {"path": "/ro/r.txt"})
        default = await ws.tools.call("read", {"path": "/vault/key.txt"})
    finally:
        await ws.close()
    assert read.text == "Error: file '/vault/key.txt' not found"
    assert "vault" not in listed.text
    assert globbed.text == "/ro/r.txt\n"
    assert found.is_error
    assert shown.text == "     1\tr\n"
    assert default.text == "     1\tkey\n"


@pytest.mark.asyncio
async def test_a_refused_write_or_edit_is_a_tool_error():
    ws = await _guarded()
    ops = Session(ws, "agent").tools
    try:
        await ops.call("read", {"path": "/ro/r.txt"})
        written = await ops.call(
            "write", {"path": "/ro/r.txt", "content": "x"}
        )
        edited = await ops.call(
            "edit", {"path": "/ro/r.txt", "old_string": "r", "new_string": "R"}
        )
        hidden = await ops.call(
            "write", {"path": "/vault/new/n.txt", "content": "x"}
        )
    finally:
        await ws.close()
    assert written.is_error and written.text.startswith("Error: ")
    assert edited.is_error and edited.text.startswith("Error: ")
    assert hidden.is_error and hidden.text.startswith("Error: ")


class LockedFile(Policy):
    """Refuse every op on one file, a stat included."""

    async def pre_vfs(self, ctx: VfsContext) -> Deny | None:
        if ctx.path.virtual == "/d/locked.txt":
            return Deny("locked")
        return None


@pytest.mark.asyncio
async def test_a_file_refused_down_to_its_stat_is_a_tool_error():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir /d && echo l > /d/locked.txt && echo o > /d/open.txt"
    )
    ws.policies.add(LockedFile())
    try:
        read = await ws.tools.call("read", {"path": "/d/locked.txt"})
        written = await ws.tools.call(
            "write", {"path": "/d/locked.txt", "content": "x"}
        )
        edited = await ws.tools.call(
            "edit",
            {"path": "/d/locked.txt", "old_string": "l", "new_string": "m"},
        )
        globbed = await ws.tools.call("glob", {"pattern": "/d/*.txt"})
        literal = await ws.tools.call("glob", {"pattern": "/d/locked.txt"})
    finally:
        await ws.close()
    assert read.is_error and "not found" not in read.text
    assert edited.is_error and "not found" not in edited.text
    assert written.is_error and written.text.startswith("Error: ")
    assert globbed.text == "/d/open.txt\n"
    assert literal.text == "" and not literal.is_error


@pytest.mark.asyncio
async def test_a_probe_out_of_memory_leaves_the_read_error(monkeypatch):
    async def exhausted(self, path, *, session_id=None):
        raise MemoryExhausted()

    monkeypatch.setattr(Files, "exists", exhausted)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        read = await ws.tools.call("read", {"path": "/gone.txt"})
    finally:
        await ws.close()
    assert read.is_error
    assert read.text == "Error: /gone.txt: No such file or directory"


@pytest.mark.asyncio
async def test_a_probe_that_fails_leaves_the_tool_error(monkeypatch):
    # A backend that cannot answer the existence probe proves nothing, so
    # the tool reports the failure as its result instead of raising it.
    real = Files.exists

    async def flaky(self, path, *, session_id=None):
        if path == "/d/flaky.txt":
            raise OSError(errno.EIO, "Input/output error", path)
        return await real(self, path, session_id=session_id)

    monkeypatch.setattr(Files, "exists", flaky)
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir /d")
    try:
        read = await ws.tools.call("read", {"path": "/d/flaky.txt"})
        written = await ws.tools.call(
            "write", {"path": "/d/flaky.txt", "content": "x"}
        )
    finally:
        await ws.close()
    # The read's own error stands, never the probe's.
    assert read.is_error and read.text == (
        "Error: /d/flaky.txt: No such file or directory"
    )
    assert written.is_error and "Input/output error" in written.text


@pytest.mark.asyncio
async def test_a_bound_session_is_kept_rather_than_widened():
    ws = await _guarded()
    wide = ws.tools
    token = set_current_session(ws.get_session("agent"))
    try:
        read = await wide.call("read", {"path": "/vault/key.txt"})
    finally:
        reset_caller(token)
        await ws.close()
    assert read.text == "Error: file '/vault/key.txt' not found"


@pytest.mark.asyncio
async def test_a_stored_session_serves_the_first_call():
    store = RAMWorkspaceStateStore()
    ram = RAMVFS()
    writer = Workspace(
        {"/": ram}, mode=MountMode.WRITE, workspace_id="shared", store=store
    )
    writer.create_session("agent")
    await writer.ensure_sessions_loaded()
    await writer.flush_sessions()
    attached = Workspace(
        {"/": ram}, mode=MountMode.WRITE, workspace_id="shared", store=store
    )
    try:
        tools = Session(attached, "agent").tools
        assert tools.names() == FILE_TOOLS
        written = await tools.call(
            "write", {"path": "/a.txt", "content": "x\n"}
        )
    finally:
        await writer.close()
        await attached.close()
    assert written.text == "Written: /a.txt"


@pytest.mark.parametrize(
    "profile,mode,names",
    [
        (None, MountMode.WRITE, FILE_TOOLS),
        (None, MountMode.READ, ("shell", "read", "ls", "grep", "glob")),
        (
            {"commands": {"*": "deny", "cat": "allow"}},
            MountMode.WRITE,
            ("shell", "read", "write", "edit", "glob"),
        ),
        (
            {"commands": {"*": "deny"}},
            MountMode.WRITE,
            ("read", "write", "edit", "glob"),
        ),
        (
            {"commands": {"grep": {"decision": "deny", "reason": "no"}}},
            MountMode.WRITE,
            ("shell", "read", "write", "edit", "ls", "glob"),
        ),
        (
            {"mounts": {"/": "read"}},
            MountMode.WRITE,
            ("shell", "read", "ls", "grep", "glob"),
        ),
        (
            {"mounts": {"/": "read"}, "paths": {"show": {"/out": "rw"}}},
            MountMode.WRITE,
            FILE_TOOLS,
        ),
    ],
)
def test_the_tool_list_follows_the_profile(profile, mode, names):
    ws = Workspace({"/": RAMVFS()}, mode=mode)
    if profile is not None:
        ws.create_session("agent", profile=profile)
    session = Session(ws, "agent" if profile is not None else None)
    assert session.tools.names() == names


def test_a_deny_written_under_one_mount_keeps_the_tool():
    # `deny: [ls]` under /data refuses ls on a line inside /data only,
    # so the ls tool still runs elsewhere; under / it is every line.
    ws = Workspace({"/": RAMVFS(), "/data": RAMVFS()}, mode=MountMode.WRITE)
    no_ls = {"commands": {"ls": {"decision": "deny", "reason": "no"}}}
    ws.create_session("scoped", profile={"mounts": {"/data": no_ls}})
    ws.create_session("rooted", profile={"mounts": {"/": no_ls}})
    assert "ls" in Session(ws, "scoped").tools.names()
    assert "ls" not in Session(ws, "rooted").tools.names()


@pytest.mark.asyncio
async def test_a_tool_the_profile_does_not_offer_is_no_tool():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    ws.create_session("ro", profile={"mounts": {"/": "read"}})
    with pytest.raises(KeyError):
        await Session(ws, "ro").tools.call(
            "write", {"path": "/x", "content": "y"}
        )


@pytest.mark.asyncio
async def test_glob_past_the_walk_limit_says_why():
    ops = Workspace(
        {
            "/": (
                RAMVFS(),
                MountMode.WRITE,
                {ALL_COMMANDS: Limit(walk_limit=2)},
            )
        },
        mode=MountMode.WRITE,
    ).tools
    for name in "abc":
        await ops.write(f"/{name}.py", "x")
    result = await ops.glob("*.py", "/")
    assert (result.text, result.is_error) == (
        "/*.py: matches more than 2 files (walk_limit); narrow the path",
        True,
    )


@pytest.mark.asyncio
async def test_a_tool_call_on_a_staged_mount_lands_as_one_unit():
    # The call is one unit: its files are held until every one is written,
    # then land in one request on a store that writes a batch.
    ram = RAMVFS()
    ws = Workspace({"/d/": ram}, mode=MountMode.WRITE, write="staged")
    requests: list[int] = []
    batch_write = ram.batch_write

    async def counted(files: list[tuple[PathSpec, bytes]]) -> None:
        requests.append(len(files))
        await batch_write(files)

    ram.batch_write = counted  # type: ignore[method-assign]
    try:
        result = await ws.tools.batch_write(
            [("/d/a.txt", "a"), ("/d/b.txt", "b"), ("/d/c.txt", "c")]
        )
        assert not result.is_error, result.text
        assert requests == [3]
        await ws.tools.call("read", {"path": "/d/a.txt"})
        edited = await ws.tools.edit("/d/a.txt", "a", "z")
        assert not edited.is_error, edited.text
        assert await ws.vfs.read("/d/a.txt") == b"z"
    finally:
        await ws.close()


# code_execute runs a program, so it is offered where a sandbox runs one
# and the profile lets the session run that sandbox's command.
@pytest.mark.parametrize(
    "profile,offered",
    [
        (None, True),
        (
            {"commands": {"python3": {"decision": "deny", "reason": "no"}}},
            False,
        ),
        ({"commands": {"*": "deny"}}, False),
        ({"commands": {"node": {"decision": "deny", "reason": "no"}}}, True),
    ],
)
def test_code_execute_is_offered_where_a_program_can_run(profile, offered):
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    if profile is not None:
        ws.create_session("agent", profile=profile)
    session = Session(ws, "agent" if profile is not None else None)
    assert ws.code_runtimes() == ("monty",)
    assert ("code_execute" in session.tools.names()) is offered
    assert (session.tools.code_tool() is not None) is offered
    assert session.tools.code_tool("quickjs") is None


def test_code_execute_is_not_offered_where_python3_cannot_call_functions():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[LocalRuntime()]
    )
    assert ws.code_runtimes() == ()
    assert "code_execute" not in ws.tools.names()


@pytest.mark.asyncio
async def test_code_mode_binds_a_workspace_or_one_session() -> None:
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        default = code_mode(ws)
        assert default.name == "code_execute"
        assert default.input_schema["required"] == ["code"]
        await default.execute({"code": "store('n', 42)"})
        read = {"code": "print(load('n'))"}
        assert (await code_mode(ws, "monty").execute(read)).text == "42\n"
        other = code_mode(await ws.session("other"))
        assert (await other.execute(read)).text == "None\n"
        with pytest.raises(ValueError, match="code_execute is unavailable"):
            code_mode(ws, "quickjs")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_sdk_code_tool_describes_and_runs_only_the_sessions_commands():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        code_mode="claude_code",
    )
    try:
        ws.register_cli(
            "orders",
            functions_cli('''
def quote(weight: int):
    """Price a shipment."""
    return {"price": weight * 5}

def cancel():
    """Cancel a shipment."""
    return "cancelled"
'''),
        )
        session = await ws.session(
            "agent", profile={"commands": {"orders": {"cancel": "deny"}}}
        )
        code = session.tools.code_tool()
        assert code is not None
        assert code.name == "code_execute"
        assert code.input_schema["required"] == ["code"]
        assert "mcp__orders__quote" in code.description
        assert "mcp__orders__cancel" not in code.description
        assert "await tool_search(" in code.description
        searched = await code.execute(
            {
                "code": """
rows = (await tool_search(query="shipment"))["tools"]
print(len(rows), rows[0]["name"], rows[0]["inputSchema"]["required"])
print((await tool_search(query="cancel"))["tools"])
print((await tool_search(query="WEIGHT", limit=1))["tools"][0]["name"])
for args in [
    {"query": 1}, {"query": "", "limit": True},
    {"query": "", "limit": 21}, {"query": "", "extra": True},
]:
    try:
        await tool_search(args)
    except RuntimeError as error:
        print(str(error).split(":")[0])
"""
            }
        )
        assert (
            searched.text
            == """
1 mcp__orders__quote ['weight']
[]
mcp__orders__quote
tool_search
tool_search
tool_search
tool_search
""".lstrip()
        )
        assert "JavaScript" not in code.description
        assert (await code.execute({})).is_error
        assert (
            await code.execute({"code": "print(2)", "runtime": "quickjs"})
        ).is_error
        program = (
            "store('price', (await mcp__orders__quote(weight=3))['price'])"
        )
        assert not (await code.execute({"code": program})).is_error
        read = {"code": "print(load('price'))"}
        assert (await session.tools.call("code_execute", read)).text == "15\n"
        assert (await ws.tools.call("code_execute", read)).text == "None\n"
        await session.shell("python3() { echo replaced; }")
        assert (await code.execute({"code": "print(2)"})).is_error
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_wait_survives_interpreter_shadowing():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        session = await ws.session("owner")
        code = code_mode(session)
        started = await code.execute({"code": "yield_control()\nprint('end')"})
        assert started.cell_id
        await session.shell("python3() { echo replaced; }")
        offered = await session.tools.offered()
        assert "code_execute" not in offered and "code_wait" in offered
        done = await session.tools.call(
            "code_wait", {"cell_id": started.cell_id}
        )
        assert done.text == "Script completed\nend\n"
        assert "code_wait" not in await session.tools.offered()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_execute_runs_a_python_program_as_the_line_an_agent_types():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        code = "print('a b', 1 + 1)\nopen('/out.txt', 'w').write(\"x'y\")\n"
        said = await ws.tools.call(
            "code_execute", {"runtime": "monty", "code": code}
        )
        assert (said.text, said.is_error) == ("a b 2\n", False)
        assert await ws.vfs.read("/out.txt") == b"x'y"
        failed = await ws.tools.call(
            "code_execute", {"runtime": "monty", "code": "1 / 0"}
        )
        assert failed.is_error
        assert "ZeroDivisionError" in failed.text
        history = await (await ws.shell("history")).stdout_str()
        assert "python3 -c '1 / 0'" in history
    finally:
        await ws.close()


class _Box(MachineHandle):
    provider = "box"

    async def connect(self) -> None:
        return None

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        await output(f"{self.name}\n".encode())
        return RunResult(exit_code=0)


class _OnBox(Policy):
    def pre_execute(self, ctx):
        return Route(machine="box")


@pytest.mark.asyncio
async def test_a_route_policy_does_not_move_a_program_off_its_sandbox():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "py": MontyRuntime(),
            "box": _Box("box", {"captures": ["python3"]}),
        },
        policies=[_OnBox()],
    )
    try:
        assert ws.code_machine("monty") == "py"
        assert (await ws.shell("python3 -c 'print(1)'")).stdout == b"box\n"
        said = await ws.tools.code_execute(
            "monty", "store('k', 1)\nprint('py')"
        )
        assert (said.text, said.is_error) == ("py\n", False)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_stored_value_reaches_a_later_program_of_the_same_session():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        max_env=4096,
    )
    ws.create_session("other")
    other = Session(ws, "other")
    try:
        kept = await ws.tools.code_execute(
            "monty", "store('rows', [{'id': 1}, {'id': 2}])"
        )
        assert (kept.text, kept.is_error) == ("", False)
        read = "print(load('rows'), load('none'))"
        said = await ws.tools.code_execute("monty", read)
        assert said.text == "[{'id': 1}, {'id': 2}] None\n"
        elsewhere = await other.tools.code_execute("monty", read)
        assert elsewhere.text == "None None\n"
        for value in ("print", "{(1, 2): 'a'}"):
            refused = await ws.tools.code_execute(
                "monty", f"store('f', {value})"
            )
            assert refused.is_error
            assert (
                "Only plain serializable objects can be stored" in refused.text
            )
        big = (
            "try:\n    store('big', 'x' * 5000)\n"
            "except ValueError as error:\n    print(type(error).__name__, error)"
        )
        past = await ws.tools.code_execute("monty", big)
        assert past.text == (
            "ValueError store: the stored values would pass 4096 bytes\n"
        )
        await ws.close_session("other")
        assert "other" not in ws.registry.stored
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_closed_session_drops_its_values_when_its_record_fails_to_go(
    monkeypatch: pytest.MonkeyPatch,
):
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    ws.create_session("other")
    try:
        await Session(ws, "other").tools.code_execute("monty", "store('k', 1)")
        assert "other" in ws.registry.stored

        async def failed(ids: list[str]) -> None:
            raise OSError("the disk went away")

        monkeypatch.setattr(ws._session_mgr._store, "delete", failed)
        with pytest.raises(OSError, match="the disk went away"):
            await ws.close_session("other")
        monkeypatch.undo()
        assert "other" not in ws.registry.stored
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_execute_names_a_runtime_its_workspace_does_not_run():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        said = await ws.tools.call(
            "code_execute", {"runtime": "quickjs", "code": "1"}
        )
        assert said.is_error
        assert said.text == (
            "code_execute: runtime 'quickjs' is not one of this workspace's: monty\n"
        )
    finally:
        await ws.close()


class _Long(VFS):
    """One file of ``size`` bytes, made as it is pulled, in lines of
    ``width``."""

    name = "long"

    def __init__(self, size, width=16, sized=True):
        super().__init__()
        self.size = size
        self.width = width
        self.sized = sized
        self.pulled = 0

    async def stat(self, path):
        return FileStat(
            name=path.virtual.rsplit("/", 1)[-1],
            type=FileType.FILE,
            size=self.size if self.sized else None,
        )

    async def read(self, path, offset=0, size=None):
        return self.parts()

    async def parts(self):
        at = 0
        while at < self.size:
            part = bytearray(b"x" * min(65536, self.size - at))
            first = self.width - 1 - at % self.width
            for i in range(first, len(part), self.width):
                part[i] = 10
            at += len(part)
            self.pulled += len(part)
            yield bytes(part)


_MIB = 1024 * 1024
_MODES = pytest.mark.parametrize("mode", [MountMode.READ, MountMode.WRITE])


@pytest.mark.asyncio
@_MODES
@pytest.mark.parametrize("sized", [True, False])
@pytest.mark.parametrize("size", [READ_BYTES, READ_BYTES + 1, 200 * _MIB])
async def test_a_long_file_shows_the_lines_asked_for(mode, size, sized):
    file = _Long(size, sized=sized)
    with Workspace({"/d": (file, mode)}) as ws:
        result = await ws.tools.read("/d/f", offset=5000, limit=2)
    line = "x" * 15
    assert result.text == f"  5001\t{line}\n  5002\t{line}\n"
    whole = mode == MountMode.WRITE and (not sized or size <= READ_BYTES)
    assert file.pulled <= (READ_BYTES + 65536 if whole else 3 * 65536)


@pytest.mark.asyncio
@_MODES
@pytest.mark.parametrize("sized", [True, False])
async def test_a_line_too_long_to_show_is_named(mode, sized):
    file = _Long(200 * _MIB, 200 * _MIB, sized)
    with Workspace({"/d": (file, mode)}) as ws:
        result = await ws.tools.read("/d/f")
    assert result.is_error
    assert result.text == (
        "Error: line 1 is over 8 MiB; read part of it in a command, "
        "as with cut -c"
    )
    assert file.pulled <= READ_BYTES + 2 * 65536


@pytest.mark.asyncio
@_MODES
async def test_a_read_stays_within_the_memory_the_workspace_has(mode):
    with Workspace({"/d": (_Long(_MIB), mode)}, max_memory="256KB") as ws:
        result = await ws.tools.read("/d/f", limit=1_000_000)
    assert result.is_error
    assert "memory exhausted" in result.text


@pytest.mark.asyncio
@_MODES
async def test_a_long_file_is_read_with_room_for_only_the_limit(mode):
    file = _Long(2 * READ_BYTES, sized=False)
    with Workspace({"/d": (file, mode)}, max_memory=READ_BYTES) as ws:
        result = await ws.tools.read("/d/f", limit=1)
    assert result.text == "     1\t" + "x" * 15 + "\n"


@pytest.mark.asyncio
@_MODES
async def test_a_line_whose_newline_is_past_the_limit_is_named(mode):
    file = _Long(2 * (READ_BYTES + 1), READ_BYTES + 1)
    with Workspace({"/d": (file, mode)}) as ws:
        result = await ws.tools.read("/d/f", offset=1, limit=1)
    assert "line 2 is over 8 MiB" in result.text


@pytest.mark.asyncio
@_MODES
async def test_more_lines_than_a_read_holds_are_refused(mode):
    file = _Long(200 * _MIB)
    with Workspace({"/d": (file, mode)}) as ws:
        result = await ws.tools.read("/d/f", limit=100_000_000)
    assert result.is_error
    assert result.text == (
        "Error: the lines asked for are over 8 MiB; read fewer with limit"
    )
    assert file.pulled <= READ_BYTES + 2 * 65536


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "grown, refused",
    [("tail\n" * (READ_BYTES // 4), False), ("x" * (READ_BYTES + 1), True)],
    ids=["lines", "one line"],
)
async def test_a_file_grown_too_long_is_edited_as_it_is_never_overwritten(
    ops, workspace, grown, refused
):
    await workspace.vfs.write("/a.txt", b"top\n")
    await ops.read("/a.txt")
    await workspace.vfs.write("/a.txt", f"mark{grown}".encode())
    assert (await ops.edit("/a.txt", "mark", "edit")).is_error
    assert (await ops.read("/a.txt", limit=1)).is_error is refused
    denied = await ops.write("/a.txt", "gone")
    assert denied.text == (
        "Error: file '/a.txt' was too long to read in full (over 8 MiB); "
        "overwrite it in a command"
    )
    assert not (await ops.edit("/a.txt", "mark", "edit")).is_error
    assert (await workspace.vfs.stat("/a.txt")).size == len(grown) + 4
    assert (await ops.write("/a.txt", "gone")).text == denied.text
    await workspace.vfs.write("/a.txt", b"short\n")
    await ops.read("/a.txt")
    assert not (await ops.write("/a.txt", "new")).is_error


@pytest.mark.asyncio
async def test_a_long_file_shows_the_stored_bytes_the_agent_can_edit():
    ram = RAMVFS()

    async def view(*_args, **_kwargs):
        return b"view"

    render(ram, ".tally", view)
    with Workspace({"/data": ram}, mode=MountMode.WRITE) as ws:
        await ws.vfs.write("/data/f.tally", b"stored\n" * (READ_BYTES // 4))
        shown = await ws.tools.read("/data/f.tally", limit=1)
    assert shown.text == "     1\tstored\n"
