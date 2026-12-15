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
import pytest_asyncio

from tests.commands.builtin.conftest import ram_workspace, split_source

pytestmark = pytest.mark.asyncio(loop_scope="module")


@pytest_asyncio.fixture(loop_scope="module")
async def ws():
    workspace, _ = ram_workspace()
    try:
        yield workspace
    finally:
        await workspace.close()


CASES = [
    ("cat", b"from stdin\n", "from stdin\n"),
    ("cat", None, ""),
    ("cat -n", b"hello\nworld\n", "     1\thello\n     2\tworld\n"),
    ("head -n 1", b"line1\nline2\nline3\n", "line1\n"),
    ("head -c 5", b"hello world", "hello"),
    ("tail -n 1", b"line1\nline2\nline3\n", "line3\n"),
    ("tail -c 5", b"hello world", "world"),
    ("wc -l", b"a\nb\nc\n", "3\n"),
    ("wc", b"one two\nthree\n", "      2       3      14\n"),
    ("wc -m", b"hello", "5\n"),
    ("wc -m", "café".encode(), "4\n"),
    ("wc -c", "café".encode(), "5\n"),
    ("sort", b"c\na\nb\n", "a\nb\nc\n"),
    ("sort -r", b"a\nb\nc\n", "c\nb\na\n"),
    ("sort -n", b"10\n2\n1\n20\n", "1\n2\n10\n20\n"),
    ("sort -u", b"a\nb\na\n", "a\nb\n"),
    ("uniq", b"a\na\nb\n", "a\nb\n"),
    ("uniq -c", b"a\na\nb\n", "      2 a\n      1 b\n"),
    (
        "grep hello",
        b"hello world\nfoo bar\nhello again\n",
        "hello world\nhello again\n",
    ),
    (
        "grep -i HELLO",
        b"Hello world\nfoo\nhello again\n",
        "Hello world\nhello again\n",
    ),
    ("grep -c foo", b"foo\nbar\nfoo\n", "2\n"),
    ("grep -n foo", b"foo\nbar\nfoo\n", "1:foo\n3:foo\n"),
    ("grep -v foo", b"foo\nbar\nbaz\n", "bar\nbaz\n"),
    ("grep -F a.b", b"a.b\naXb\n", "a.b\n"),
    ("grep -o hello", b"hello world\n", "hello\n"),
    ("grep -m 2 a", b"a\na\na\na\n", "a\na\n"),
    (
        "rg hello",
        b"hello world\nfoo bar\nhello again\n",
        "hello world\nhello again\n",
    ),
    ("cut -f 1 -d ,", b"a,b,c\nd,e,f\n", "a\nd\n"),
    ("cut -c 1-5", b"hello world\n", "hello\n"),
    ("cut -f 1-3 -d ,", b"a,b,c,d,e\n", "a,b,c\n"),
    ("cut -f 1-2,4 -d ,", b"a,b,c,d,e\n", "a,b,d\n"),
    ("nl", b"hello\nworld\n", "     1\thello\n     2\tworld\n"),
    (
        "nl -b pfoo",
        b"foo line\nbar line\nfoo again\n",
        "     1\tfoo line\n       bar line\n     2\tfoo again\n",
    ),
    ("tr h H", b"hello", "Hello"),
    ("tr -d aeiou", b"hello world", "hll wrld"),
    ("tr -s a", b"baanaanaa", "banana"),
    ("tr a-z A-Z", b"hello", "HELLO"),
    ("tr -cd a-z", b"Hello World 123", "elloorld"),
    ("tr -c a-z '*'", b"Hello", "*ello"),
    ("sed s/hello/bye/", b"hello world\n", "bye world\n"),
    ("sed s/o/0/g", b"foo boo\n", "f00 b00\n"),
    ("sed s/o/0/", b"foo boo\n", "f0o boo\n"),
    ("sed s/hello/bye/gi", b"Hello HELLO hello\n", "bye bye bye\n"),
    ("sed 2d", b"a\nb\nc\n", "a\nc\n"),
    ("sed /foo/d", b"foo\nbar\nfoo2\n", "bar\n"),
    ("sed 2,3d", b"a\nb\nc\nd\n", "a\nd\n"),
    ("sed 2s/b/B/", b"a\nb\nc\n", "a\nB\nc\n"),
    ("sed /foo/s/o/0/g", b"foo\nbar\nfool\n", "f00\nbar\nf00l\n"),
    ("sed '1aadded'", b"line1\nline2\n", "line1\nadded\nline2\n"),
    ("sed 'aADDED'", b"a\nb\n", "a\nADDED\nb\nADDED\n"),
    ("sed 1p", b"a\nb\n", "a\na\nb\n"),
    ("sed p", b"x\ny\n", "x\nx\ny\ny\n"),
    ("sed '2iINSERTED'", b"a\nb\nc\n", "a\nINSERTED\nb\nc\n"),
    ("sed 'N;s/\\n/ /'", b"a\nb\n", "a b\n"),
    ("sed '1{h;d};2{x}'", b"first\nsecond\n", "first\n"),
    ("sed '1h;2g'", b"AAA\nBBB\n", "AAA\nAAA\n"),
    ("sed 'H;${x;p}'", b"a\nb\nc\n", "a\nb\n\na\nb\nc\n\na\nb\nc\n"),
    ("sed 'N;P;D'", b"1\n2\n3\n", "1\n2\n3\n"),
]


@pytest.mark.parametrize(
    "line,stdin,expected", CASES, ids=[line for line, _, _ in CASES]
)
async def test_stdin(ws, line, stdin, expected):
    io = await ws.shell(line, stdin=stdin)
    assert (await io.stdout_str(), await io.stderr_str(), io.exit_code) == (
        expected,
        "",
        0,
    )


@pytest.mark.parametrize(
    "command,expected",
    [
        ("cat", "hello\nworld\nfoo\n"),
        ("head -n 1", "hello\n"),
        ("grep hello", "hello\n"),
        ("sort", "foo\nhello\nworld\n"),
    ],
)
async def test_file_arg_takes_priority_over_stdin(ws, command, expected):
    await ws.vfs.write("/data/hello.txt", b"hello\nworld\nfoo\n")
    io = await ws.shell(f"{command} /data/hello.txt", stdin=b"hello stdin\n")
    assert await io.stdout_str() == expected
    assert io.exit_code == 0


async def test_tee_stdin(ws):
    io = await ws.shell("tee /data/out.txt", stdin=b"piped content")
    assert await io.stdout_str() == "piped content"
    assert io.exit_code == 0
    copied = await ws.shell("cat /data/out.txt")
    assert await copied.stdout_str() == "piped content"
    assert copied.exit_code == 0


async def test_stdin_as_iterator(ws):
    data = b"chunk1\nchunk2\n"
    io = await ws.shell("cat", stdin=split_source(data, 7))
    assert await io.materialize_stdout() == data
    assert io.exit_code == 0
