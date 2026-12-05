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

from mirage import RAMVFS, MountMode, Workspace


# Pinned on gzip 1.13.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "printf 'a\\nb\\n' > /d/p; printf 'a\\nc\\n' > /d/q; gzip -k /d/p /d/q; "
            "zcmp /d/p.gz /d/q.gz",
            "/dev/fd/5 - differ: char 3, line 2\n",
            "",
            1,
        ),
        (
            "printf 'a\\nb\\n' > /d/p; printf 'a\\nc\\n' > /d/q; gzip -k /d/p /d/q; "
            "zdiff -q /d/p.gz /d/q.gz",
            "Files /dev/fd/5 and - differ\n",
            "",
            1,
        ),
        ("printf 'a\\nb\\n' > /d/p; gzip -k /d/p; zdiff /d/p.gz", "", "", 0),
        (
            "echo a > /d/p; zdiff /d/p",
            "",
            "/usr/bin/zdiff: /d/p: unknown compressed file extension\n",
            2,
        ),
        ("zdiff", "", "/usr/bin/zdiff: missing operand\n", 2),
        (
            "zdiff /d/nosuch.gz /d/q",
            "",
            "/usr/bin/zdiff: 92: cannot open /d/nosuch.gz: No such file\n",
            2,
        ),
        (
            "echo a > /d/p; zdiff /d/p /d/nosuch",
            "",
            "/usr/bin/zdiff: 96: cannot open /d/nosuch: No such file\n",
            2,
        ),
        (
            "zcmp --bogus",
            "",
            "cmp: unrecognized option '--bogus'\ncmp: Try 'cmp --help' for more "
            "information.\n",
            2,
        ),
    ],
)
async def test_zcmp_zdiff(line, stdout, stderr, code):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


GNU_ZCOMPARE = [
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "gzip -k f g; "
        "zcmp f.gz g.gz; "
        "echo rc=$?",
        "/dev/fd/5 - differ: char 1, line 1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; gzip -k f; zcmp f.gz f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "gzip -k f g; "
        "zdiff f.gz g.gz; "
        "echo rc=$?",
        "1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; gzip -k f; zdiff f.gz f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; gzip -k f; zdiff -u f.gz f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "gzip -k f g; "
        "zdiff f.gz g.gz | head -1; "
        "zcmp -s f.gz g.gz; "
        "echo rc=$?",
        "1c1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; gzip f; zcmp f.gz; echo rc=$?",
        "rc=2\n",
        "cmp: f: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; zdiff f nope.gz; echo rc=$?",
        "rc=2\n",
        "/usr/bin/zdiff: 96: cannot open nope.gz: No such file\n",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "gzip -k f g; "
        "zdiff -X missing --color=bogus f.gz g.gz",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "gzip -k f g; "
        "zdiff --color=bogus -X missing f.gz g.gz",
        "",
        "diff: invalid color 'bogus'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "zdiff --color=bogus",
        "",
        "/usr/bin/zdiff: missing operand\n",
        2,
    ),
    (
        "zdiff -X missing",
        "",
        "/usr/bin/zdiff: missing operand\n",
        2,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_ZCOMPARE)
async def test_zcompare_answers_as_gzip_does(line, stdout, stderr, status):
    # Outputs from gzip 1.13 and diffutils 3.10 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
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
