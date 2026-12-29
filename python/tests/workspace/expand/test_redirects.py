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

import json
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
import pytest_asyncio

from mirage import RAMVFS, MountMode, Workspace

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def ws() -> AsyncIterator[Workspace]:
    workspace = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await workspace.shell("mkdir -p /data")
        await workspace.shell("cd /data")
        yield workspace
    finally:
        await workspace.close()


async def _stdout(ws: Workspace, cmd: str) -> str:
    io = await ws.shell(cmd)
    return (io.stdout or b"").decode()


async def test_redirect_bare_target_resolves_against_cwd(ws: Workspace):
    # A redirect target is a path by definition: `> BARE` must write
    # cwd/BARE even though the bare word would classify as text.
    await ws.shell("echo hi > BARE")
    io = await ws.shell("cat /data/BARE")
    assert (io.stdout or b"") == b"hi\n"


async def test_redirect_extensionless_relative_target(ws: Workspace):
    await ws.shell("mkdir -p /data/sub")
    await ws.shell("echo hi > sub/OUT")
    io = await ws.shell("cat /data/sub/OUT")
    assert (io.stdout or b"") == b"hi\n"


async def test_redirect_append_relative_target(ws: Workspace):
    await ws.shell("echo one > LOG")
    await ws.shell("echo two >> LOG")
    io = await ws.shell("cat /data/LOG")
    assert (io.stdout or b"") == b"one\ntwo\n"


async def test_redirect_stdin_relative_source(ws: Workspace):
    await ws.shell("echo hi > IN")
    io = await ws.shell("wc -l < IN")
    assert (io.stdout or b"").strip() == b"1"


async def test_redirect_absolute_target_unchanged(ws: Workspace):
    await ws.shell("echo hi > /data/ABS")
    io = await ws.shell("cat /data/ABS")
    assert (io.stdout or b"") == b"hi\n"


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        (
            "v=mirage\ncat <<END\nval=$v\nbrace=${v}\nsub=$(echo inner)\nEND",
            "val=mirage\nbrace=mirage\nsub=inner\n",
        ),
        ("cat <<END\nmath=$((2 + 3))\nEND", "math=5\n"),
        ("cat <<END\n[$__undefined_var__]\nEND", "[]\n"),
        ("v=real\ncat <<END\nesc=\\$v exp=$v\nEND", "esc=$v exp=real\n"),
        ("cat <<END\nline \\\njoined\nEND", "line joined\n"),
        (
            "v=zzz\ncat <<'END'\nraw=$v\nsub=$(echo x)\nEND",
            "raw=$v\nsub=$(echo x)\n",
        ),
        ("cat <<EN'D'\nmixed=$((1+1))\nEND\n", "mixed=$((1+1))\n"),
        (
            "cat <<-END\n\ttab-stripped\n   spaces-kept\nEND",
            "tab-stripped\n   spaces-kept\n",
        ),
        ("v=deep\ncat <<-END\n\t$v\n\t\tEND", "deep\n"),
        ("cat <<END | tr a-z A-Z\nshout this\nEND", "SHOUT THIS\n"),
    ],
)
async def test_heredoc_body_expansion(ws: Workspace, line: str, expected: str):
    assert await _stdout(ws, line) == expected


async def test_procsub_stdin_redirect(ws: Workspace):
    out = await _stdout(ws, "sort < <(printf 'b\\na\\n')")
    assert out == "a\nb\n"


@pytest.mark.parametrize(
    "command",
    [
        "echo $(printf warning >&2) > >(cat)",
        "echo $(printf warning >&2) > >(cat) 2>/dev/null",
        "printf warning > >(cat >&2)",
    ],
)
async def test_procsub_keeps_diagnostics(ws: Workspace, command: str):
    io = await ws.shell(command + "; echo after=$?")
    assert io.exit_code == 0
    assert (await io.stdout_str()).endswith("after=0\n")
    assert await io.stderr_str() == "warning"


@pytest.mark.parametrize("target", ["'/data/Q'", '"/data/Q"', "/data/Q"])
async def test_redirect_target_quoting_is_syntactic(
    ws: Workspace, target: str
):
    # Quoting a redirect target names the same file in bash. A
    # single-quoted target used to leave the parsed target empty, so the
    # write silently went nowhere and exited 0 (silent data loss).
    io = await ws.shell(f"printf 'V\\n' > {target}")
    assert io.exit_code == 0
    assert (io.stderr or b"") == b""
    assert await _stdout(ws, "cat /data/Q") == "V\n"


async def test_redirect_single_quoted_target_appends(ws: Workspace):
    await ws.shell("printf 'one\\n' > '/data/APP'")
    await ws.shell("printf 'two\\n' >> '/data/APP'")
    assert await _stdout(ws, "cat /data/APP") == "one\ntwo\n"


async def test_redirect_single_quoted_stderr_target_captures(ws: Workspace):
    # The empty-target fallback swallowed stderr entirely: the command
    # failed with no message anywhere.
    io = await ws.shell("cat /data/missing 2> '/data/ERR'")
    assert io.exit_code != 0
    assert (
        b"No such file or directory"
        in (await _stdout(ws, "cat /data/ERR")).encode()
    )


async def test_redirect_single_quoted_stdin_source_reads_file(ws: Workspace):
    await ws.shell("printf 'a\\nb\\n' > /data/IN")
    assert await _stdout(ws, "wc -l < '/data/IN'") == "2\n"


async def test_redirect_single_quoted_both_streams_target(ws: Workspace):
    await ws.shell("{ echo out; echo err >&2; } &> '/data/BOTH'")
    assert await _stdout(ws, "cat /data/BOTH") == "out\nerr\n"


async def test_single_quoted_targets_do_not_alias_each_other(ws: Workspace):
    # Every single-quoted target collapsed to the same empty path, so
    # distinct files aliased onto one phantom entry and a read of an
    # unrelated name returned another file's bytes. Asserted on the
    # bytes rather than the message: the missing-source wording for `<`
    # still differs between the hosts and from GNU.
    await ws.shell("printf 'first\\n' > '/data/A1'")
    io = await ws.shell("cat < '/data/A2'")
    assert io.exit_code != 0
    assert b"first" not in (io.stdout or b"")


async def test_redirect_single_quoted_target_with_space(ws: Workspace):
    await ws.shell("printf 'S\\n' > '/data/sp ace.txt'")
    assert await _stdout(ws, "cat '/data/sp ace.txt'") == "S\n"


async def test_herestring_single_quoted_body_into_redirect(ws: Workspace):
    # `<<< 'text'` shares the target-type gate; it delivered an empty
    # body (a bare newline) instead of the text.
    await ws.shell("cat <<< 'hi' > /data/HS")
    assert await _stdout(ws, "cat /data/HS") == "hi\n"


# A later unbraced variable with a suffix once left a file named `$`
# under /api/<c> instead of the expanded path.


async def test_redirect_second_unbraced_var_with_suffix(ws: Workspace):
    await ws.shell("c=aa; id=1; mkdir -p /api/$c")
    io = await ws.shell("echo hi > /api/$c/$id.json")
    assert io.exit_code == 0
    assert await _stdout(ws, "cat /api/aa/1.json") == "hi\n"
    assert await _stdout(ws, "find /api -type f") == "/api/aa/1.json\n"


async def test_heredoc_into_second_unbraced_var_target(ws: Workspace):
    await ws.shell("c=aa; id=1; mkdir -p /api/$c")
    await ws.shell("cat > /api/$c/$id.json <<EOF\nbody\nEOF")
    assert await _stdout(ws, "cat /api/aa/1.json") == "body\n"


async def test_redirect_three_unbraced_vars_no_suffix(ws: Workspace):
    await ws.shell("a=x; b=y; c=z; mkdir -p /w/$a/$b")
    await ws.shell("echo hi > /w/$a/$b/$c")
    assert await _stdout(ws, "cat /w/x/y/z") == "hi\n"


async def test_word_second_unbraced_var_stays_one_argument(ws: Workspace):
    assert (
        await _stdout(ws, "c=aa; id=1; echo /api/$c/$id.json")
        == "/api/aa/1.json\n"
    )


async def test_assignment_second_unbraced_var_stays_assignment(ws: Workspace):
    assert (
        await _stdout(ws, "c=aa; id=1; p=/api/$c/$id.json; echo $p")
        == "/api/aa/1.json\n"
    )


# A leading backslash or blank line belongs to the body. Quoting
# anywhere in the delimiter suppresses expansion (issue #1050).


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("cat <<'END'\n\\first\nsecond\nEND", "\\first\nsecond\n"),
        ("cat <<'END'\n  first\nsecond\nEND", "  first\nsecond\n"),
        (
            "hb=val; cat <<END\n\\a $hb\n\\$hb\nsecond\nEND",
            "\\a val\n$hb\nsecond\n",
        ),
        (
            "cat <<'END' | tr a-z A-Z\n\\first\nsecond\nEND",
            "\\FIRST\nSECOND\n",
        ),
        ("cat <<-'END'\n\t\\first\n\tsecond\n\tEND", "\\first\nsecond\n"),
        ("cat <<'END'\n\nfirst\nEND", "\nfirst\n"),
        ("cat <<'END'\n\nEND", "\n"),
        ("cat <<'END'\n\n\\first\nEND", "\n\\first\n"),
        ("hb=val; cat <<END\n\n\n$hb\nEND", "\n\nval\n"),
        ("cat <<-'END'\n\n\tfirst\n\tEND", "\nfirst\n"),
        ('cat <<"E\\$F"\n\\first\nE$F', "\\first\n"),
        ('cat <<"E\\"F"\n\\first\nE"F', "\\first\n"),
    ],
)
async def test_heredoc_leading_whitespace_and_escapes(
    ws: Workspace, line: str, expected: str
):
    assert await _stdout(ws, line) == expected


async def test_heredoc_keeps_indentation_after_a_backslash_line(ws: Workspace):
    body = (
        "\\begin{table}[!ht]\n  \\begin{center}\n"
        "  \\end{center}\n\\end{table}\n"
    )
    assert await _stdout(ws, f"cat <<'END'\n{body}END") == body


# Backslash-newline continues the delimiter without quoting it.


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("hb=val; cat <<EO\\\nF\n$hb\nEOF\n", "val\n"),
        ("cat <<EO\\\nF\nbody\nEOF\n", "body\n"),
        ("hb=val; cat <<EO\\\nF\\G\n$hb\nEOFG\n", "$hb\n"),
        ("hb=END; cat <<END\n$hb\nEND", "END\n"),
    ],
)
async def test_heredoc_delimiter_expansion(
    ws: Workspace, line: str, expected: str
):
    assert await _stdout(ws, line) == expected


@pytest.mark.parametrize("body", ["\\first\nsecond\n", "  spaced\nsecond\n"])
async def test_heredoc_body_after_a_case_pattern(ws: Workspace, body: str):
    line = f"cat <<EOF $(case x in\nx)\n  :\n  ;;\nesac\n)\n{body}EOF\n"
    assert await _stdout(ws, line) == body


@pytest.mark.parametrize(
    ("line", "read", "expected"),
    [
        (
            "cat > /data/HB <<'END'\n\\first\nsecond\nEND",
            "cat /data/HB",
            "\\first\nsecond\n",
        ),
        (
            "cat > /data/HB7 <<'END'\n\nfirst\nEND",
            "cat /data/HB7",
            "\nfirst\n",
        ),
        # A nested quote in the substitution does not end the operator line.
        (
            'cat <<EOF >"$( : "a\n  b"; echo /data/HB8)"\n\\first\nsecond\nEOF\n',
            "cat /data/HB8",
            "\\first\nsecond\n",
        ),
        (
            'cat <<EOF >"`  : "a\n  b"; echo /data/HB9 `"\n\\first\nsecond\nEOF\n',
            "cat /data/HB9",
            "\\first\nsecond\n",
        ),
    ],
)
async def test_heredoc_round_trip_through_file(
    ws: Workspace, line: str, read: str, expected: str
):
    await ws.shell(line)
    assert await _stdout(ws, read) == expected


HEREDOC_CASES = json.loads(
    (
        Path(__file__).resolve().parents[4] / "integ/bash/heredoc/reader.json"
    ).read_text()
)["cases"]


@pytest.mark.parametrize("case", HEREDOC_CASES, ids=lambda case: case["id"])
async def test_heredoc_reader_integration(case):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(case["command"])
        assert {
            "exit": io.exit_code,
            "stdout": await io.stdout_str(),
            "stderr": (await io.materialize_stderr()).decode(),
        } == case["expect"]
    finally:
        await ws.close()


NESTED_HEREDOC_CASES = json.loads(
    (
        Path(__file__).resolve().parents[4]
        / "integ/crossmount/nested/heredoc.json"
    ).read_text()
)["cases"]


@pytest.mark.parametrize(
    "case", NESTED_HEREDOC_CASES, ids=lambda case: case["id"]
)
async def test_heredoc_nested_mount_integration(case):
    parent, child, ghost = RAMVFS(), RAMVFS(), RAMVFS()
    ws = Workspace(
        {"/data": parent, "/data/inner": child, "/ghost/deep": ghost},
        mode=MountMode.WRITE,
    )
    try:
        io = await ws.shell(case["command"])
        assert {
            "exit": io.exit_code,
            "stdout": await io.stdout_str(),
            "stderr": (await io.materialize_stderr()).decode(),
        } == case["expect"]
        # A longest-prefix routing bug can read back its own misplaced write;
        # inspect ownership too, so a false round trip cannot pass.
        assert not any(
            key.startswith("/inner/") for key in parent._store.files
        )
        assert child._store.files or ghost._store.files
    finally:
        await ws.close()
