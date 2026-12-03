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


# Pinned on bzip2 1.0.8.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "echo hi > /d/a; bzip2 /d/a; ls /d; bunzip2 /d/a.bz2; cat /d/a",
            "a.bz2\nhi\n",
            "",
            0,
        ),
        ("echo hi > /d/a; bzip2 -k /d/a; ls /d", "a\na.bz2\n", "", 0),
        ("echo hi | bzip2 | bzip2 -d", "hi\n", "", 0),
        (
            "echo hi > /d/a.bz2; bzip2 /d/a.bz2",
            "",
            "bzip2: Input file /d/a.bz2 already has .bz2 suffix.\n",
            1,
        ),
        (
            "echo hi > /d/a; touch /d/a.bz2; bzip2 /d/a",
            "",
            "bzip2: Output file /d/a.bz2 already exists.\n",
            1,
        ),
        (
            "bzip2 /d/nosuch",
            "",
            "bzip2: Can't open input file /d/nosuch: No such file or directory.\n",
            1,
        ),
        (
            "mkdir /d/s; bzip2 /d/s",
            "",
            "bzip2: Input file /d/s is a directory.\n",
            1,
        ),
        (
            "echo hi > /d/g.bz2; bzip2 -d /d/g.bz2",
            "",
            "bzip2: /d/g.bz2 is not a bzip2 file.\n",
            2,
        ),
        (
            "echo hi | bzip2 > /d/n; bunzip2 /d/n; ls /d",
            "n.out\n",
            "bunzip2: Can't guess original name for /d/n -- using /d/n.out\n",
            0,
        ),
        (
            "printf x > /d/a; bzip2 -kv /d/a",
            "",
            "  /d/a:     0.027:1, 296.000 bits/byte, -3600.00% saved, 1 in, 37 out.\n",
            0,
        ),
        (
            "echo hi | bzip2 > /d/a.bz2; bzip2 -tv /d/a.bz2",
            "",
            "  /d/a.bz2: ok\n",
            0,
        ),
        (
            "echo hi | bzip2 -v | wc -c",
            "40\n",
            "  (stdin):  0.075:1, 106.667 bits/byte, -1233.33% saved, 3 in, 40 out.\n",
            0,
        ),
    ],
)
async def test_bzip2_bunzip2(line, stdout, stderr, code):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "cd /d; printf 'hello\\n' | bzip2 -ct; echo rc=$?",
            "rc=1\n",
            "bzip2: -c and -t cannot be used together.\n",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -tc; echo rc=$?",
            "rc=1\n",
            "bzip2: -c and -t cannot be used together.\n",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 | bzcat -t; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 | bzcat",
            "hello\n",
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 | bzcat -v 2>&1",
            ("  (stdin): hello\ndone\n"),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; bzip2 f; bzcat f.bz2; ls",
            ("hello\nf.bz2\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' > f; bzip2 f; bzcat -t f.bz2; "
                "echo rc=$?; ls"
            ),
            ("rc=1\nf.bz2\n"),
            "bzcat: -c and -t cannot be used together.\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' > f; bzip2 f; bzcat -t - < "
                "f.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' > f; bzcat f; echo rc=$?",
            "rc=2\n",
            "bzcat: f is not a bzip2 file.\n",
            0,
        ),
        (
            (
                "cd /d; bzip2 --bogus --help 2>&1 | head -1; echo "
                "rc=${PIPESTATUS[0]}"
            ),
            ("bzip2: Bad flag `--bogus'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; bzip2 --help --bogus >/dev/null 2>&1; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -x -V 2>&1 | head -1; echo rc=${PIPESTATUS[0]}",
            ("bzip2: Bad flag `-x'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; bzip2 --bogus -V >/dev/null 2>&1; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -- -V; echo rc=$?",
            "rc=1\n",
            "bzip2: Can't open input file -V: No such file or directory.\n",
            0,
        ),
        (
            "cd /d; bzip2 -V -- >/dev/null 2>&1; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 --vers 2>&1 | head -1; echo rc=${PIPESTATUS[0]}",
            ("bzip2: Bad flag `--vers'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; bzip2 -V 2>/dev/null | head -c1 | wc -c",
            "0\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -V 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -L 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -h 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 --help 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 --license 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 --version 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzcat -h 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bunzip2 -V 2>&1 >/dev/null | head -c1 | wc -c",
            "1\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -h >/dev/null 2>&1; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -V >/dev/null 2>&1; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            "cd /d; bzip2 -L >/dev/null 2>&1; echo rc=$?",
            "rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; printf x > f; bzip2 -V f >/dev/null 2>&1; echo "
                "rc=$?; ls"
            ),
            ("rc=0\nf\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf x > f; bzip2 f -h >/dev/null 2>&1; echo "
                "rc=$?; ls"
            ),
            ("rc=0\nf\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf x > f; bzip2 f -V >/dev/null 2>&1; echo "
                "rc=$?; ls"
            ),
            ("rc=0\nf\n"),
            "",
            0,
        ),
        (
            "cd /d; printf x > f; bzip2 -k f -- -k; echo rc=$?; ls",
            ("rc=1\nf\nf.bz2\n"),
            "bzip2: Can't open input file -k: No such file or directory.\n",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -1 | wc -c",
            "42\n",
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -9v 2>&1 >/dev/null",
            (
                "  (stdin):  0.143:1, 56.000 bits/byte, -600.00% "
                "saved, 6 in, 42 out.\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -dc 2>&1; echo rc=$?",
            ("bzip2: (stdin) is not a bzip2 file.\nrc=2\n"),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -zd | bzip2 -d; echo rc=$?",
            "rc=2\n",
            (
                "bzip2: (stdin) is not a bzip2 file.\n"
                "\n"
                "bzip2: Compressed file ends unexpectedly;\n"
                "\tperhaps it is corrupted?  *Possible* reason follows.\n"
                "bzip2: Inappropriate ioctl for device\n"
                "\tInput file = (stdin), output file = (stdout)\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -dz | bzip2 -d; echo rc=$?",
            ("hello\nrc=0\n"),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -zt; echo rc=$?",
            "rc=2\n",
            (
                "bzip2: (stdin): bad magic number (file not created by bzip2)\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 -v 2>&1 | od -c | head -2",
            (
                "0000000           (   s   t   d   i   n   )   :       "
                "B   Z   h   9   1\n"
                "0000020   A   Y   &   S   Y 301 300 200 342  \\0  \\0 "
                "001   A  \\0  \\0 020\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 | bzip2 -dcv 2>&1",
            ("  (stdin): hello\ndone\n"),
            "",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 | bzip2 -tv 2>&1",
            "  (stdin): ok\n",
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' > f; bzip2 f; printf x > g; "
                "bzip2 -dcv f.bz2 g f.bz2 2>&1; echo rc=$?"
            ),
            (
                "  f.bz2:   hello\n"
                "done\n"
                "  g:       not a bzip2 file.\n"
                "  f.bz2:   hello\n"
                "done\n"
                "rc=2\n"
            ),
            "",
            0,
        ),
    ],
)
async def test_bzip2_reads_flags_names_and_inputs_as_bzip2_does(
    line, stdout, stderr, code
):
    """bzip2 1.0.8 reads every flag before it acts, so a bad flag anywhere
    stops it before any file and ``-h``/``-V`` win over a file; a typed
    ``-c`` with ``-t`` is refused, bzcat's own is not; ``-h`` and ``-L``
    answer on stderr, ``-V`` on stdout and stderr; ``-v`` names an input
    before its output, so a ``2>&1`` reader sees the name first."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -t j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "bzip2: j.bz2: trailing garbage after EOF ignored\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tq j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "bzip2: j.bz2: ",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tvq j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "  j.bz2:   ok\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -d j.bz2; echo rc=$?; ls"
            ),
            ("rc=0\nh.bz2\nj\n"),
            ("\nbzip2: j.bz2: trailing garbage after EOF ignored\n"),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dq j.bz2; echo rc=$?; ls"
            ),
            ("rc=0\nh.bz2\nj\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dv j.bz2; echo rc=$?; ls"
            ),
            ("rc=0\nh.bz2\nj\n"),
            (
                "  j.bz2:   \n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dvq j.bz2; echo rc=$?; ls"
            ),
            ("rc=0\nh.bz2\nj\n"),
            "  j.bz2:   done\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dc j.bz2 2>&1; echo rc=$?"
            ),
            (
                "\n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzcat j.bz2 2>&1; echo rc=$?"
            ),
            (
                "\n"
                "bzcat: j.bz2: trailing garbage after EOF ignored\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dcv j.bz2 2>&1; echo rc=$?"
            ),
            (
                "  j.bz2:   \n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dc < j.bz2 2>&1; echo rc=$?"
            ),
            (
                "\n"
                "bzip2: (stdin): trailing garbage after EOF ignored\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tv j.bz2 h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            (
                "  j.bz2:   trailing garbage after EOF ignored\n"
                "ok\n"
                "  h.bz2:   ok\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dcv j.bz2 h.bz2 "
                "2>&1; echo rc=$?"
            ),
            (
                "  j.bz2:   \n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
                "  h.bz2:   hello\n"
                "hello\n"
                "done\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dc j.bz2 h.bz2 2>&1; "
                "echo rc=$?"
            ),
            (
                "\n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "hello\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'BZh9'; } > j.bz2; bzip2 -tv j.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  j.bz2:   file ends unexpectedly\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "cat h.bz2; printf 'junk'; } > j.bz2; bzip2 -dc j.bz2 "
                "2>&1 | od -c | head -3; echo rc=$?"
            ),
            (
                "0000000  \\n   b   z   i   p   2   :       j   .   b   "
                "z   2   :       t\n"
                "0000020   r   a   i   l   i   n   g       g   a   r   "
                "b   a   g   e    \n"
                "0000040   a   f   t   e   r       E   O   F       i   "
                "g   n   o   r   e\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tvv j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld]trailing garbage after EOF ignored\n"
                "ok\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tvvv j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld {0xc1c080e2, 0xc1c080e2}]\n"
                "    combined CRCs: stored = 0xc1c080e2, computed = "
                "0xc1c080e2trailing garbage after EOF ignored\n"
                "ok\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dvvq j.bz2; echo rc=$?; ls"
            ),
            ("rc=0\nh.bz2\nj\n"),
            ("  j.bz2:   \n    [1: huff+mtf rt+rld]done\n"),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tq j.bz2 h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "bzip2: j.bz2: ",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tq j.bz2 "
                "missing.bz2; echo rc=$?"
            ),
            "rc=1\n",
            (
                "bzip2: j.bz2: bzip2: Can't open input missing.bz2: No "
                "such file or directory.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -t j.bz2 missing.bz2; "
                "echo rc=$?"
            ),
            "rc=1\n",
            (
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "bzip2: Can't open input missing.bz2: No such file or "
                "directory.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dcvv j.bz2 h.bz2 "
                "2>&1; echo rc=$?"
            ),
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
                "  h.bz2:   \n"
                "    [1: huff+mtf rt+rld]hello\n"
                "hello\n"
                "\n"
                "    done\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzcat -vv j.bz2 2>&1; echo rc=$?"
            ),
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzcat: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dcq j.bz2 h.bz2 "
                "2>&1; echo rc=$?"
            ),
            ("hello\nhello\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > longername.bz2; bzip2 -tvv "
                "longername.bz2 h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            (
                "  longername.bz2: \n"
                "    [1: huff+mtf rt+rld]trailing garbage after EOF ignored\n"
                "ok\n"
                "  h.bz2:          \n"
                "    [1: huff+mtf rt+rld]\n"
                "    ok\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tq j.bz2 j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "bzip2: j.bz2: bzip2: j.bz2: ",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -kdq j.bz2 2>&1; "
                "bzip2 -t j; echo rc=$?"
            ),
            "rc=2\n",
            (
                "bzip2: j: bad magic number (file not created by bzip2)\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -kdvvq j.bz2 2>&1; echo rc=$?"
            ),
            ("  j.bz2:   \n    [1: huff+mtf rt+rld]done\nrc=0\n"),
            "",
            0,
        ),
    ],
)
async def test_bzip2_ignores_trailing_garbage_as_bzip2_does(
    line, stdout, stderr, code
):
    """Bytes after a whole stream that start no stream are ignored with exit 0
    and the output kept: -t names the input, under -q leaving the name for
    what it says next, -d warns on a line of its own, and the -v word
    follows the warning while the output waits in the buffer. Pinned
    against bzip2 1.0.8."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -tvv "
                "h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            ("  h.bz2:   \n    [1: huff+mtf rt+rld]\n    ok\n"),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' > h; bzip2 -cvv h 2>&1 "
                ">/dev/null; echo rc=$?"
            ),
            (
                "  h:       \n"
                "    block 1: crc = 0xc1c080e2, combined CRC = "
                "0xc1c080e2, size = 6\n"
                "    final combined CRC = 0xc1c080e2\n"
                "    0.143:1, 56.000 bits/byte, -600.00% saved, 6 in, 42 out.\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 "
                "-dcvvvv h.bz2 2>&1; echo rc=$?"
            ),
            (
                "  h.bz2:   \n"
                "    [1: huff+mtf rt+rld {0xc1c080e2, 0xc1c080e2}]\n"
                "    combined CRCs: stored = 0xc1c080e2, computed = "
                "0xc1c080e2hello\n"
                "\n"
                "    done\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; : > e; bzip2 -zvv e; echo rc=$?; ls",
            ("rc=0\ne.bz2\n"),
            (
                "  e:       \n"
                "    final combined CRC = 0x00000000\n"
                "    no data compressed.\n"
            ),
            0,
        ),
        (
            "cd /d; seq 3000 | bzip2 -vvv 2>&1 >/dev/null; echo rc=$?",
            (
                "  (stdin): \n"
                "    block 1: crc = 0x56dae338, combined CRC = "
                "0x56dae338, size = 13895\n"
                "      0 work, 13895 block, ratio  0.00\n"
                "      13895 in block, 12605 after MTF & 1-2 coding, "
                "12+2 syms in use\n"
                "      initial group 6, [0 .. 3], has 3821 syms (30.3%)\n"
                "      initial group 5, [4 .. 8], has 1679 syms (13.3%)\n"
                "      initial group 4, [9 .. 10], has 6093 syms (48.3%)\n"
                "      initial group 3, [11 .. 11], has 1008 syms ( 8.0%)\n"
                "      initial group 2, [12 .. 12], has 3 syms ( 0.0%)\n"
                "      initial group 1, [13 .. 13], has 1 syms ( 0.0%)\n"
                "      pass 1: size is 7955, grp uses are 0 0 0 128 0 125 \n"
                "      pass 2: size is 3651, grp uses are 0 0 0 137 0 116 \n"
                "      pass 3: size is 3620, grp uses are 9 0 0 137 0 107 \n"
                "      pass 4: size is 3527, grp uses are 25 0 0 137 0 91 \n"
                "      bytes: mapping 9, selectors 37, code lengths "
                "39, codes 3450\n"
                "    final combined CRC = 0x56dae338\n"
                "    3.901:1,  2.051 bits/byte, 74.37% saved, 13893 "
                "in, 3561 out.\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'a\\n' > a; printf 'bb\\n' > bb; bzip2 "
                "-vv a bb 2>&1; echo rc=$?; ls"
            ),
            (
                "  a:       \n"
                "    block 1: crc = 0x633ed6e2, combined CRC = "
                "0x633ed6e2, size = 2\n"
                "    final combined CRC = 0x633ed6e2\n"
                "    0.051:1, 156.000 bits/byte, -1850.00% saved, 2 "
                "in, 39 out.\n"
                "  bb:      \n"
                "    block 1: crc = 0xe8897862, combined CRC = "
                "0xe8897862, size = 3\n"
                "    final combined CRC = 0xe8897862\n"
                "    0.077:1, 104.000 bits/byte, -1200.00% saved, 3 "
                "in, 39 out.\n"
                "rc=0\n"
                "a.bz2\n"
                "bb.bz2\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -tvv c.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld]data integrity (CRC) error in data\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -tvvv c.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld {0xc1c080e2, 0xe226bfe6}]data "
                "integrity (CRC) error in data\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -dvv c.bz2; echo rc=$?; ls"
            ),
            ("rc=2\nc.bz2\nh.bz2\n"),
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: Data integrity error when decompressing.\n"
                "\tInput file = c.bz2, output file = c\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
                "bzip2: Deleting output file c, if it exists.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -dcvv c.bz2 2>&1 >/dev/null; echo rc=$?"
            ),
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: Data integrity error when decompressing.\n"
                "\tInput file = c.bz2, output file = (stdout)\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
                "rc=2\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -dcvvq c.bz2 2>&1 >/dev/null; echo rc=$?"
            ),
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: Data integrity error when decompressing.\n"
                "rc=2\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -tvvq c.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld]data integrity (CRC) error in data\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 20 "
                "h.bz2 > t.bz2; bzip2 -dvv t.bz2; echo rc=$?; ls"
            ),
            ("rc=2\nh.bz2\nt.bz2\n"),
            (
                "  t.bz2:   \n"
                "    [1: huff+mtf \n"
                "bzip2: Compressed file ends unexpectedly;\n"
                "\tperhaps it is corrupted?  *Possible* reason follows.\n"
                "bzip2: No such file or directory\n"
                "\tInput file = t.bz2, output file = t\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
                "bzip2: Deleting output file t, if it exists.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 20 "
                "h.bz2 > t.bz2; bzip2 -dcvv t.bz2 2>&1 >/dev/null; echo rc=$?"
            ),
            (
                "  t.bz2:   \n"
                "    [1: huff+mtf \n"
                "bzip2: Compressed file ends unexpectedly;\n"
                "\tperhaps it is corrupted?  *Possible* reason follows.\n"
                "bzip2: Success\n"
                "\tInput file = t.bz2, output file = (stdout)\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
                "rc=2\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 20 "
                "h.bz2 > t.bz2; bzip2 -dcvv < t.bz2 2>&1 >/dev/null; echo rc=$?"
            ),
            (
                "  (stdin): \n"
                "    [1: huff+mtf \n"
                "bzip2: Compressed file ends unexpectedly;\n"
                "\tperhaps it is corrupted?  *Possible* reason follows.\n"
                "bzip2: Inappropriate ioctl for device\n"
                "\tInput file = (stdin), output file = (stdout)\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
                "rc=2\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 20 "
                "h.bz2 > t.bz2; bzip2 -tvvq t.bz2; echo rc=$?"
            ),
            "rc=2\n",
            ("  t.bz2:   \n    [1: huff+mtf file ends unexpectedly\n"),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 8 "
                "h.bz2 > t.bz2; bzip2 -tvv t.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  t.bz2:   file ends unexpectedly\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tv j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            ("  j.bz2:   trailing garbage after EOF ignored\nok\n"),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dvv j.bz2; echo rc=$?; ls"
            ),
            ("rc=0\nh.bz2\nj\n"),
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dcvv j.bz2 2>&1; echo rc=$?"
            ),
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -dcvvv j.bz2 2>&1; echo rc=$?"
            ),
            (
                "  j.bz2:   \n"
                "    [1: huff+mtf rt+rld {0xc1c080e2, 0xc1c080e2}]\n"
                "    combined CRCs: stored = 0xc1c080e2, computed = "
                "0xc1c080e2\n"
                "bzip2: j.bz2: trailing garbage after EOF ignored\n"
                "done\n"
                "hello\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; { cat h.bz2; "
                "printf 'junk'; } > j.bz2; bzip2 -tvvq j.bz2; echo rc=$?"
            ),
            "rc=0\n",
            ("  j.bz2:   \n    [1: huff+mtf rt+rld]ok\n"),
            0,
        ),
        (
            "cd /d; printf 'plain\\n' > p.bz2; bzip2 -tvv p.bz2; echo rc=$?",
            "rc=2\n",
            (
                "  p.bz2:   bad magic number (file not created by bzip2)\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            "cd /d; printf 'plain\\n' > p.bz2; bzip2 -dvv p.bz2; echo rc=$?",
            "rc=2\n",
            "  p.bz2:   not a bzip2 file.\n",
            0,
        ),
        (
            (
                "cd /d; printf 'plain\\n' > p.bz2; bzip2 -dcvv p.bz2; "
                "echo rc=$?"
            ),
            "rc=2\n",
            "  p.bz2:   not a bzip2 file.\n",
            0,
        ),
        (
            (
                "cd /d; printf "
                "'BZh9\\x31\\x41\\x59\\x26\\x53\\x59junkjunkjunkjunk' > "
                "g.bz2; bzip2 -tvv g.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  g.bz2:   \n"
                "    [1: huff+mtf data integrity (CRC) error in data\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -dcvv "
                "h.bz2 h.bz2 2>&1; echo rc=$?"
            ),
            (
                "  h.bz2:   \n"
                "    [1: huff+mtf rt+rld]hello\n"
                "\n"
                "    done\n"
                "  h.bz2:   \n"
                "    [1: huff+mtf rt+rld]hello\n"
                "\n"
                "    done\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 -vv | bzip2 -dvv "
                "2>&1; echo rc=$?"
            ),
            ("  (stdin): \n    [1: huff+mtf rt+rld]hello\n\n    done\nrc=0\n"),
            (
                "  (stdin): \n"
                "    block 1: crc = 0xc1c080e2, combined CRC = "
                "0xc1c080e2, size = 6\n"
                "    final combined CRC = 0xc1c080e2\n"
                "    0.143:1, 56.000 bits/byte, -600.00% saved, 6 in, 42 out.\n"
            ),
            0,
        ),
        (
            "cd /d; seq 3000 | bzip2 -vv -c 2>&1 >/dev/null | head -3",
            (
                "  (stdin): \n"
                "    block 1: crc = 0x56dae338, combined CRC = "
                "0x56dae338, size = 13895\n"
                "    final combined CRC = 0x56dae338\n"
            ),
            "",
            0,
        ),
    ],
)
async def test_bzip2_vv_gives_libbzip2s_account_of_each_block(
    line, stdout, stderr, code
):
    """From -vv bzip2 gives its account of each block it compresses, decodes
    or tests, after the lead and before the -v word, and a failure's lines
    go on from what it said so far. Pinned against bzip2 1.0.8."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -dc c.bz2 2>&1 | od -c | head "
                "-3; echo rc=$?"
            ),
            (
                "0000000  \\n   b   z   i   p   2   :       D   a   t   "
                "a       i   n   t\n"
                "0000020   e   g   r   i   t   y       e   r   r   o   "
                "r       w   h   e\n"
                "0000040   n       d   e   c   o   m   p   r   e   s   "
                "s   i   n   g   .\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; { cat h.bz2; cat c.bz2; } > hc.bz2; "
                "bzip2 -dc hc.bz2 2>&1 | head -4; echo rc=$?"
            ),
            (
                "\n"
                "bzip2: Data integrity error when decompressing.\n"
                "\tInput file = hc.bz2, output file = (stdout)\n"
                "\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; { cat h.bz2; cat c.bz2; } > hc.bz2; "
                "bzip2 -dcv hc.bz2 2>&1 | head -4; echo rc=$?"
            ),
            (
                "  hc.bz2:  \n"
                "bzip2: Data integrity error when decompressing.\n"
                "\tInput file = hc.bz2, output file = (stdout)\n"
                "\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 20 "
                "h.bz2 > t.bz2; { cat h.bz2; cat t.bz2; } > ht.bz2; "
                "bzip2 -dc ht.bz2 2>&1 | head -4; echo rc=$?"
            ),
            (
                "\n"
                "bzip2: Compressed file ends unexpectedly;\n"
                "\tperhaps it is corrupted?  *Possible* reason follows.\n"
                "bzip2: Success\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; for n in 600 700 1000 1100 2000 3000; do seq "
                "$n | bzip2 > s.bz2; { cat s.bz2; printf junk; } > "
                "sj.bz2; seq $n | wc -c; bzip2 -dc sj.bz2 2>&1 | grep "
                "-bn trailing; done"
            ),
            (
                "2292\n"
                "2:1:bzip2: sj.bz2: trailing garbage after EOF ignored\n"
                "2692\n"
                "2:1:bzip2: sj.bz2: trailing garbage after EOF ignored\n"
                "3893\n"
                "2:1:bzip2: sj.bz2: trailing garbage after EOF ignored\n"
                "4393\n"
                "1042:4097:bzip2: sj.bz2: trailing garbage after EOF ignored\n"
                "8893\n"
                "1861:8193:bzip2: sj.bz2: trailing garbage after EOF ignored\n"
                "13893\n"
                "2681:12289:bzip2: sj.bz2: trailing garbage after EOF ignored\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; for n in 600 700 1000 1100 2000 3000; do seq "
                "$n | bzip2 > s.bz2; bzip2 -dcv s.bz2 2>&1 | grep -bn "
                "done; done"
            ),
            (
                "601:2303:done\n"
                "701:2703:done\n"
                "1001:3904:done\n"
                "1101:4404:done\n"
                "2001:8904:done\n"
                "3001:13904:done\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; for n in 600 700 1000 1100 2000 3000; do seq "
                "$n | bzip2 > s.bz2; bzip2 -dcvv s.bz2 2>&1 | grep -bn "
                "'huff\\|done'; done"
            ),
            (
                "2:12:    [1: huff+mtf rt+rld]1\n"
                "603:2329:    done\n"
                "2:12:    [1: huff+mtf rt+rld]1\n"
                "703:2729:    done\n"
                "2:12:    [1: huff+mtf rt+rld]1\n"
                "1003:3930:    done\n"
                "2:12:    [1: huff+mtf rt+rld]1\n"
                "1103:4430:    done\n"
                "2:12:    [1: huff+mtf rt+rld1\n"
                "2003:8930:    done\n"
                "2:12:    [1: huff+mtf rt+rld1\n"
                "3003:13930:    done\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 200000 | bzip2 -1 > s.bz2; bzip2 -dcvv "
                "s.bz2 2>&1 | grep -abn 'huff\\|done' | head -20"
            ),
            (
                "2:12:    [1: huff+mtf rt+rld1\n"
                "17555:94245:    [2: huff+mtf rt+rld553\n"
                "33940:192574:    [3: huff+mtf rt+rld937\n"
                "51008:294999:    [4: huff+mtf rt+rld51004\n"
                "67393:393328:    [5: huff+mtf rt+rld67388\n"
                "83778:491657:    [6: huff+mtf rt+rld83772\n"
                "100725:594082:    [7: huff+mtf rt+rld\n"
                "114770:692411:    [8: huff+mtf rt+rld4762\n"
                "129399:794836:    [9: huff+mtf rt+rld\n"
                "143444:893165:    [10: huff+mtf rt+rld3434\n"
                "157488:991495:    [11: huff+mtf rt+rld7\n"
                "172118:1093921:    [12: huff+mtf rt+rld2106\n"
                "186162:1192251:    [13: huff+mtf rt+rld9\n"
                "200015:1289236:    done\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 200000 | bzip2 -1 > s.bz2; { cat s.bz2; "
                "printf junk; } > sj.bz2; bzip2 -dc sj.bz2 2>&1 | grep "
                "-abn 'trailing'"
            ),
            (
                "199609:1286145:bzip2: sj.bz2: trailing garbage after "
                "EOF ignored\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 200000 | bzip2 -1 > s.bz2; head -c 100000 "
                "s.bz2 > st.bz2; bzip2 -dc st.bz2 2>&1 | grep -abn "
                "'Compressed\\|^bzip2' | head"
            ),
            (
                "83773:491521:bzip2: Compressed file ends unexpectedly;\n"
                "83775:491617:bzip2: Success\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 200000 | bzip2 -1 > s.bz2; head -c 100000 "
                "s.bz2 > st.bz2; bzip2 -dc st.bz2 2>/dev/null | wc -c"
            ),
            "495000\n",
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; head -c 30 "
                "h.bz2 > c.bz2; printf '\\0' >> c.bz2; tail -c +32 "
                "h.bz2 >> c.bz2; bzip2 -dc c.bz2 2>/dev/null | od -c; "
                "echo rc=$?"
            ),
            ("0000000\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; for n in 4095 4096 4097 8191 8192 8193 9096 "
                "10000 12288 15000 20480; do seq 100000 | head -c $n | "
                "bzip2 > s.bz2; { cat s.bz2; printf junk; } > sj.bz2; "
                'printf "$n "; bzip2 -dc sj.bz2 2>&1 | grep -abo '
                "'bzip2: sj' ; done"
            ),
            (
                "4095 1:bzip2: sj\n"
                "4096 4097:bzip2: sj\n"
                "4097 4097:bzip2: sj\n"
                "8191 4097:bzip2: sj\n"
                "8192 4097:bzip2: sj\n"
                "8193 8193:bzip2: sj\n"
                "9096 8193:bzip2: sj\n"
                "10000 8193:bzip2: sj\n"
                "12288 8193:bzip2: sj\n"
                "15000 12289:bzip2: sj\n"
                "20480 16385:bzip2: sj\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; for n in 4095 4096 4097 8192 10000 12288 "
                "20480; do seq 100000 | head -c $n | bzip2 > s.bz2; "
                'printf "$n "; bzip2 -dcv s.bz2 2>&1 | grep -abo '
                "'done' ; done"
            ),
            (
                "4095 4106:done\n"
                "4096 4107:done\n"
                "4097 4108:done\n"
                "8192 8203:done\n"
                "10000 10011:done\n"
                "12288 12299:done\n"
                "20480 20491:done\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; for n in 4096 8192 12288; do seq 100000 | head "
                "-c $n | bzip2 > s.bz2; { cat s.bz2; cat s.bz2; printf "
                'junk; } > sj.bz2; printf "$n "; bzip2 -dc sj.bz2 2>&1 '
                "| grep -abo 'bzip2: sj' ; done"
            ),
            (
                "4096 4097:bzip2: sj\n"
                "8192 12289:bzip2: sj\n"
                "12288 20481:bzip2: sj\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; seq "
                "100000 | head -c 3000 | bzip2 > b.bz2; { cat a.bz2; "
                "printf junk; } > aj.bz2; bzip2 -dcv aj.bz2 b.bz2 2>&1 "
                "| grep -abo 'bzip2: aj\\|done\\|b.bz2:'"
            ),
            ("4108:bzip2: aj\n4158:done\n4165:b.bz2:\n10078:done\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; "
                "head -c 30 a.bz2 > c.bz2; printf '\\0' >> c.bz2; tail "
                "-c +32 a.bz2 >> c.bz2; bzip2 -dc a.bz2 c.bz2 2>&1 | "
                "grep -abo 'Data integrity'; bzip2 -dc a.bz2 c.bz2 "
                "2>/dev/null | wc -c"
            ),
            "14000\n",
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; { "
                "cat a.bz2; head -c 30 a.bz2; printf '\\0'; tail -c +32 "
                "a.bz2; } > ac.bz2; bzip2 -dc ac.bz2 2>&1 | grep -abo "
                "'Data integrity'; bzip2 -dc ac.bz2 2>/dev/null | wc -c"
            ),
            "14000\n",
            "",
            0,
        ),
        (
            (
                "cd /d; seq 300000 | bzip2 -1 > s.bz2; bzip2 -cvv -1 < "
                "/dev/null > /dev/null; seq 300000 | bzip2 -1 -cvv "
                "2>&1 >/dev/null | head -3; seq 300000 | bzip2 -1 -cvv "
                "2>&1 | grep -abo 'block [0-9]*\\|final\\|bits/byte'"
            ),
            (
                "  (stdin): \n"
                "    block 1: crc = 0xe9c1b4bd, combined CRC = "
                "0xe9c1b4bd, size = 99981\n"
                "    block 2: crc = 0xda4cae21, combined CRC = "
                "0x09cfc75a, size = 99981\n"
                "16:block 1\n"
                "20567:block 2\n"
                "41118:block 3\n"
                "57573:block 4\n"
                "74028:block 5\n"
                "94579:block 6\n"
                "111034:block 7\n"
                "123393:block 8\n"
                "139848:block 9\n"
                "156303:block 10\n"
                "168663:block 11\n"
                "185119:block 12\n"
                "201575:block 13\n"
                "218031:block 14\n"
                "230391:block 15\n"
                "246847:block 16\n"
                "259207:block 17\n"
                "275663:block 18\n"
                "288023:block 19\n"
                "304479:block 20\n"
                "304551:final\n"
                "318959:bits/byte\n"
            ),
            (
                "  (stdin): \n"
                "    final combined CRC = 0x00000000\n"
                "    no data compressed.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; seq 2000 | bzip2 -cv 2>&1 | grep -abo "
                "'stdin\\|bits/byte'"
            ),
            ("3:stdin\n2168:bits/byte\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; "
                "head -c 10 a.bz2 > c.bz2; printf '\\377\\377\\377\\377' "
                ">> c.bz2; tail -c +15 a.bz2 >> c.bz2; bzip2 -dc c.bz2 "
                "2>/dev/null | wc -c; bzip2 -dc c.bz2 2>&1 | grep -abo "
                "'Data integrity'"
            ),
            ("5000\n4104:Data integrity\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; "
                "head -c 10 a.bz2 > c.bz2; printf '\\377\\377\\377\\377' "
                ">> c.bz2; tail -c +15 a.bz2 >> c.bz2; bzip2 -dc a.bz2 "
                "c.bz2 2>/dev/null | wc -c; bzip2 -dc a.bz2 c.bz2 2>&1 "
                "| grep -abo 'Data integrity'"
            ),
            ("12000\n11104:Data integrity\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; "
                "head -c 10 a.bz2 > c.bz2; printf '\\377\\377\\377\\377' "
                ">> c.bz2; tail -c +15 a.bz2 >> c.bz2; cat a.bz2 c.bz2 "
                "> ac.bz2; bzip2 -dc ac.bz2 2>/dev/null | wc -c; bzip2 "
                "-dc ac.bz2 2>&1 | grep -abo 'Data integrity'"
            ),
            ("12000\n8200:Data integrity\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; "
                "head -c 10 a.bz2 > c.bz2; printf '\\377\\377\\377\\377' "
                ">> c.bz2; tail -c +15 a.bz2 >> c.bz2; bzip2 -dcvv "
                "c.bz2 2>&1 | head -c 120 | od -c | head -8"
            ),
            (
                "0000000           c   .   b   z   2   :              "
                "\\n                \n"
                "0000020   [   1   :       h   u   f   f   +   m   t   "
                "f       r   t   +\n"
                "0000040   r   l   d   1  \\n   2  \\n   3  \\n   4  \\n   "
                "5  \\n   6  \\n   7\n"
                "0000060  \\n   8  \\n   9  \\n   1   0  \\n   1   1  \\n   "
                "1   2  \\n   1   3\n"
                "0000100  \\n   1   4  \\n   1   5  \\n   1   6  \\n   1   "
                "7  \\n   1   8  \\n\n"
                "0000120   1   9  \\n   2   0  \\n   2   1  \\n   2   2  "
                "\\n   2   3  \\n   2\n"
                "0000140   4  \\n   2   5  \\n   2   6  \\n   2   7  \\n   "
                "2   8  \\n   2   9\n"
                "0000160  \\n   3   0  \\n   3   1  \\n   3\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 7000 | bzip2 > a.bz2; "
                "head -c 10 a.bz2 > c.bz2; printf '\\377\\377\\377\\377' "
                ">> c.bz2; tail -c +15 a.bz2 >> c.bz2; bzip2 -tvvv "
                "c.bz2; echo rc=$?"
            ),
            "rc=2\n",
            (
                "  c.bz2:   \n"
                "    [1: huff+mtf rt+rld {0xffffffff, 0x44df437c}]data "
                "integrity (CRC) error in data\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            (
                "cd /d; seq 100000 | head -c 12000 | bzip2 > a.bz2; "
                "head -c 10 a.bz2 > c.bz2; printf '\\377\\377\\377\\377' "
                ">> c.bz2; tail -c +15 a.bz2 >> c.bz2; bzip2 -dc c.bz2 "
                "2>/dev/null | wc -c; bzip2 -dc c.bz2 2>&1 | grep -abo "
                "'Data integrity'"
            ),
            ("10000\n8200:Data integrity\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; seq 300000 | bzip2 -1 > s.bz2; bzip2 -dc s.bz2 "
                "| tail -c 20 | od -c | head -3"
            ),
            (
                "0000000   9   9   9   9   8  \\n   2   9   9   9   9   "
                "9  \\n   3   0   0\n"
                "0000020   0   0   0  \\n\n"
                "0000024\n"
            ),
            "",
            0,
        ),
    ],
)
async def test_bzip2_output_and_lines_interleave_as_bzip2_writes_them(
    line, stdout, stderr, code
):
    """bzip2 writes its output 5000 bytes at a time through a 4096-byte
    standard output buffer, flushed when an input closes and at exit, never
    writes a chunk that breaks, and says each block's account once the
    writes before it are made, so both streams to one place land in bzip2's
    order. Pinned against bzip2 1.0.8."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            "cd /d; bzip2 -t missing.bz2; echo rc=$?",
            "rc=1\n",
            (
                "bzip2: Can't open input missing.bz2: No such file or "
                "directory.\n"
            ),
            0,
        ),
        (
            "cd /d; bzip2 -tq missing.bz2; echo rc=$?",
            "rc=1\n",
            (
                "bzip2: Can't open input missing.bz2: No such file or "
                "directory.\n"
            ),
            0,
        ),
        (
            "cd /d; bzip2 -tv missing.bz2; echo rc=$?",
            "rc=1\n",
            (
                "bzip2: Can't open input missing.bz2: No such file or "
                "directory.\n"
            ),
            0,
        ),
        (
            "cd /d; mkdir d; bzip2 -t d; echo rc=$?",
            "rc=1\n",
            "bzip2: Input file d is a directory.\n",
            0,
        ),
        (
            "cd /d; mkdir d; bzip2 -tv d; echo rc=$?",
            "rc=1\n",
            "bzip2: Input file d is a directory.\n",
            0,
        ),
        (
            "cd /d; mkdir d.bz2; bzip2 -d d.bz2; echo rc=$?",
            "rc=1\n",
            "bzip2: Input file d.bz2 is a directory.\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; ln -s h.bz2 "
                "l.bz2; bzip2 -tv l.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "  l.bz2:   ok\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; ln -s h.bz2 "
                "l.bz2; bzip2 -d l.bz2; echo rc=$?; ls"
            ),
            ("rc=1\nh.bz2\nl.bz2\n"),
            "bzip2: Input file l.bz2 is not a normal file.\n",
            0,
        ),
        (
            "cd /d; printf 'hello\\n' | bzip2 > h; bzip2 -tv h; echo rc=$?",
            "rc=0\n",
            "  h:       ok\n",
            0,
        ),
        (
            "cd /d; bzip2 -dc missing.bz2; echo rc=$?",
            "rc=1\n",
            (
                "bzip2: Can't open input file missing.bz2: No such "
                "file or directory.\n"
            ),
            0,
        ),
        (
            "cd /d; bzip2 -d missing.bz2; echo rc=$?",
            "rc=1\n",
            (
                "bzip2: Can't open input file missing.bz2: No such "
                "file or directory.\n"
            ),
            0,
        ),
        (
            "cd /d; bzip2 -z missing; echo rc=$?",
            "rc=1\n",
            (
                "bzip2: Can't open input file missing: No such file or "
                "directory.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -tv "
                "missing.bz2 h.bz2; echo rc=$?"
            ),
            "rc=1\n",
            (
                "bzip2: Can't open input missing.bz2: No such file or "
                "directory.\n"
                "  h.bz2:       ok\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -t - < "
                "h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -tv < "
                "h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            "  (stdin): ok\n",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -tvv < "
                "h.bz2; echo rc=$?"
            ),
            "rc=0\n",
            ("  (stdin): \n    [1: huff+mtf rt+rld]\n    ok\n"),
            0,
        ),
        (
            "cd /d; bzip2 < . 2>&1 | od -c | head -5; echo rc=$?",
            (
                "0000000   B   Z   h   9 027   r   E   8   P 220  \\0  "
                "\\0  \\0  \\0  \\n   b\n"
                "0000020   z   i   p   2   :       I   /   O       o   "
                "r       o   t   h\n"
                "0000040   e   r       e   r   r   o   r   ,       b   "
                "a   i   l   i   n\n"
                "0000060   g       o   u   t   .           P   o   s   "
                "s   i   b   l   e\n"
                "0000100       r   e   a   s   o   n       f   o   l   "
                "l   o   w   s   .\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; bzip2 -d < . 2>&1 | od -c | head -5; echo rc=$?",
            (
                "0000000  \\n   b   z   i   p   2   :       C   o   m   "
                "p   r   e   s   s\n"
                "0000020   e   d       f   i   l   e       e   n   d   "
                "s       u   n   e\n"
                "0000040   x   p   e   c   t   e   d   l   y   ;  \\n  "
                "\\t   p   e   r   h\n"
                "0000060   a   p   s       i   t       i   s       c   "
                "o   r   r   u   p\n"
                "0000100   t   e   d   ?           *   P   o   s   s   "
                "i   b   l   e   *\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; bzip2 -t < .; echo rc=$?",
            "rc=2\n",
            (
                "bzip2: (stdin): file ends unexpectedly\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
            ),
            0,
        ),
        (
            "cd /d; bzip2 -v < . 2>&1 | od -c | head -8; echo rc=$?",
            (
                "0000000           (   s   t   d   i   n   )   :       "
                "B   Z   h   9 027\n"
                "0000020   r   E   8   P 220  \\0  \\0  \\0  \\0  \\n   b   "
                "z   i   p   2   :\n"
                "0000040       I   /   O       o   r       o   t   h   "
                "e   r       e   r\n"
                "0000060   r   o   r   ,       b   a   i   l   i   n   "
                "g       o   u   t\n"
                "0000100   .           P   o   s   s   i   b   l   e   "
                "    r   e   a   s\n"
                "0000120   o   n       f   o   l   l   o   w   s   .  "
                "\\n   b   z   i   p\n"
                "0000140   2   :       I   s       a       d   i   r   "
                "e   c   t   o   r\n"
                "0000160   y  \\n  \\t   I   n   p   u   t       f   i   "
                "l   e       =    \n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; bzip2 -vv < . 2>&1 | od -c | head -8; echo rc=$?",
            (
                "0000000           (   s   t   d   i   n   )   :      "
                "\\n                \n"
                "0000020   f   i   n   a   l       c   o   m   b   i   "
                "n   e   d       C\n"
                "0000040   R   C       =       0   x   0   0   0   0   "
                "0   0   0   0  \\n\n"
                "0000060               B   Z   h   9 027   r   E   8   "
                "P 220  \\0  \\0  \\0\n"
                "0000100  \\0  \\n   b   z   i   p   2   :       I   /   "
                "O       o   r    \n"
                "0000120   o   t   h   e   r       e   r   r   o   r   "
                ",       b   a   i\n"
                "0000140   l   i   n   g       o   u   t   .           "
                "P   o   s   s   i\n"
                "0000160   b   l   e       r   e   a   s   o   n       "
                "f   o   l   l   o\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; bzip2 -vvq < . 2>&1 | od -c | head -8; echo rc=$?",
            (
                "0000000           (   s   t   d   i   n   )   :      "
                "\\n                \n"
                "0000020   f   i   n   a   l       c   o   m   b   i   "
                "n   e   d       C\n"
                "0000040   R   C       =       0   x   0   0   0   0   "
                "0   0   0   0  \\n\n"
                "0000060               B   Z   h   9 027   r   E   8   "
                "P 220  \\0  \\0  \\0\n"
                "0000100  \\0  \\n   b   z   i   p   2   :       I   /   "
                "O       o   r    \n"
                "0000120   o   t   h   e   r       e   r   r   o   r   "
                ",       b   a   i\n"
                "0000140   l   i   n   g       o   u   t   .           "
                "P   o   s   s   i\n"
                "0000160   b   l   e       r   e   a   s   o   n       "
                "f   o   l   l   o\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            "cd /d; bzip2 -q < . 2>&1 | od -c | head -8; echo rc=$?",
            (
                "0000000   B   Z   h   9 027   r   E   8   P 220  \\0  "
                "\\0  \\0  \\0  \\n   b\n"
                "0000020   z   i   p   2   :       I   /   O       o   "
                "r       o   t   h\n"
                "0000040   e   r       e   r   r   o   r   ,       b   "
                "a   i   l   i   n\n"
                "0000060   g       o   u   t   .           P   o   s   "
                "s   i   b   l   e\n"
                "0000100       r   e   a   s   o   n       f   o   l   "
                "l   o   w   s   .\n"
                "0000120  \\n   b   z   i   p   2   :       I   s       "
                "a       d   i   r\n"
                "0000140   e   c   t   o   r   y  \\n\n"
                "0000147\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' > h; bzip2 -c h - < . 2>&1 | "
                "od -c | head -8; echo rc=$?"
            ),
            (
                "0000000   B   Z   h   9   1   A   Y   &   S   Y 301 "
                "300 200 342  \\0  \\0\n"
                "0000020 001   A  \\0  \\0 020 002   D 240  \\0   0 315  "
                "\\0 303   F   ) 227\n"
                "0000040 027   r   E   8   P 220 301 300 200 342\n"
                "0000052\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf 'hello\\n' | bzip2 > h.bz2; bzip2 -dc "
                "h.bz2 - < . 2>&1 | od -c | head -8; echo rc=$?"
            ),
            ("0000000   h   e   l   l   o  \\n\n0000006\nrc=0\n"),
            "",
            0,
        ),
    ],
)
async def test_bzip2_refuses_inputs_it_cannot_read_as_bzip2_does(
    line, stdout, stderr, code
):
    """An input to test that will not open is worded without 'file'; a
    standard input that fails to read writes and flushes its empty stream
    before the error, after the -v lead and the -vv account. Pinned against
    bzip2 1.0.8."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; wc -c < z.bz2; head -c 23941 z.bz2 > "
                "t.bz2; bzip2 -dc t.bz2 2>/dev/null | wc -c; head -c "
                "23940 z.bz2 > u.bz2; bzip2 -dc u.bz2 2>/dev/null | wc -c"
            ),
            ("109594\n100000\n0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; bzip2 -dcvv z.bz2 2>&1 | grep -abo "
                "'huff+mtf\\|rt+rld\\|]\\|done' | head -8"
            ),
            (
                "20:huff+mtf\n"
                "29:rt+rld\n"
                "94243:]\n"
                "94253:huff+mtf\n"
                "98358:rt+rld\n"
                "192572:]\n"
                "192582:huff+mtf\n"
                "192591:rt+rld\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; bzip2 -dcvv < z.bz2 2>&1 | grep -abo "
                "'huff+mtf\\|rt+rld\\|]\\|done' | head -8"
            ),
            (
                "20:huff+mtf\n"
                "29:rt+rld\n"
                "94243:]\n"
                "94253:huff+mtf\n"
                "98358:rt+rld\n"
                "192572:]\n"
                "192582:huff+mtf\n"
                "192591:rt+rld\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; head -c 23941 z.bz2 > t.bz2; bzip2 "
                "-dcvv t.bz2 2>&1 | grep -abo "
                "'huff+mtf\\|rt+rld\\|]\\|Compressed' | head -8"
            ),
            ("20:huff+mtf\n29:rt+rld\n94243:]\n98348:Compressed\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; head -c 23941 z.bz2 > t.bz2; bzip2 "
                "-dvv t.bz2; echo rc=$?; ls"
            ),
            ("rc=2\nt.bz2\nz\nz.bz2\n"),
            (
                "  t.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "bzip2: Compressed file ends unexpectedly;\n"
                "\tperhaps it is corrupted?  *Possible* reason follows.\n"
                "bzip2: No such file or directory\n"
                "\tInput file = t.bz2, output file = t\n"
                "\n"
                "It is possible that the compressed file(s) have "
                "become corrupted.\n"
                "You can use the -tvv option to test integrity of such files.\n"
                "\n"
                "You can use the `bzip2recover' program to attempt to recover\n"
                "data from undamaged sections of corrupted files.\n"
                "\n"
                "bzip2: Deleting output file t, if it exists.\n"
            ),
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; { printf x | bzip2; cat z.bz2; } > "
                "p.bz2; bzip2 -dcvv p.bz2 2>&1 | grep -abo "
                "'huff+mtf\\|rt+rld\\|]\\|done' | head -10"
            ),
            (
                "20:huff+mtf\n"
                "29:rt+rld\n"
                "35:]\n"
                "45:huff+mtf\n"
                "54:rt+rld\n"
                "94268:]\n"
                "94278:huff+mtf\n"
                "98383:rt+rld\n"
                "192597:]\n"
                "192607:huff+mtf\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; { printf 'hello world, a longer "
                "prefix stream\\n' | bzip2; cat z.bz2; } > p.bz2; bzip2 "
                "-dcvv p.bz2 2>&1 | grep -abo "
                "'huff+mtf\\|rt+rld\\|]\\|done' | head -10"
            ),
            (
                "20:huff+mtf\n"
                "29:rt+rld\n"
                "35:]\n"
                "45:huff+mtf\n"
                "54:rt+rld\n"
                "94268:]\n"
                "94278:huff+mtf\n"
                "98383:rt+rld\n"
                "192597:]\n"
                "192607:huff+mtf\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; bzip2 -tvv z.bz2 2>&1 | head -c 200; "
                "echo; echo rc=$?"
            ),
            (
                "  z.bz2:   \n"
                "    [1: huff+mtf rt+rld]\n"
                "    [2: huff+mtf rt+rld]\n"
                "    [3: huff+mtf rt+rld]\n"
                "    [4: huff+mtf rt+rld]\n"
                "    [5: huff+mtf rt+rld]\n"
                "    [6: huff+mtf rt+rld]\n"
                "    ok\n"
                "\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; printf '%049d' 0 > z; seq 100000 >> z; bzip2 "
                "-1 < z > z.bz2; bzip2 -dc z.bz2 | cmp - z && echo same"
            ),
            "same\n",
            "",
            0,
        ),
    ],
)
async def test_bzip2_writes_a_chunk_that_ends_a_block_before_reading_on(
    line, stdout, stderr, code
):
    """A block whose output ends a 5000-byte chunk has that chunk written
    before bzip2 reads on: a cut after the block still gives the chunk, and
    -vv says the next block's start before the write only as far as the
    input bzip2 holds reaches. Pinned against bzip2 1.0.8."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code
