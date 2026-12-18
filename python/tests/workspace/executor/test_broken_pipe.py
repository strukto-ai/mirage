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

from mirage.shell.constants import SIGPIPE
from mirage.workspace.executor.broken_pipe import broken_pipe
from mirage.workspace.session import SessionState

ARCHIVE = (
    b"tar: -: Cannot write: Broken pipe\n"
    b"tar: Error is not recoverable: exiting now\n"
)
LISTING = b"tar: stdout: write error\n"
SORT = (
    b"sort: write failed: 'standard output': Broken pipe\nsort: write error\n",
    2,
)


@pytest.mark.parametrize(
    ("words", "answer"),
    [
        (["/usr/bin/grep", "x"], (b"grep: write error: Broken pipe\n", 2)),
        (["zgrep", "x", "a.gz"], (b"grep: write error: Broken pipe\n", 2)),
        (["frobnicate"], (b"frobnicate: write error: Broken pipe\n", 1)),
        (["rg", "x"], (b"", 1)),
        (
            ["env", "-i", "-u", "X", "A=1", "seq", "9"],
            (b"seq: write error: Broken pipe\n", 1),
        ),
        (
            ["env", "--", "env", "yes"],
            (b"yes: standard output: Broken pipe\n", 1),
        ),
        (["env", "-iu", "FOO", "sort", "/big"], SORT),
        (["command", "sort", "/big"], SORT),
        (["command", "-p", "--", "sort", "/big"], SORT),
        (["exec", "-a", "x", "sort", "/big"], SORT),
        (["timeout", "-s", "KILL", "5", "nice", "-n", "3", "sort"], SORT),
        (["nohup", "stdbuf", "-o0", "setsid", "sort"], SORT),
        (["constructor"], (b"constructor: write error: Broken pipe\n", 1)),
        (["tool{input}"], (b"tool{input}: write error: Broken pipe\n", 1)),
        (["tar", "-cf", "-", "--", "-foo"], (ARCHIVE, 2)),
        (["tar", "cfv", "-", "d"], (ARCHIVE, 2)),
        (["tar", "cbf", "20", "-", "d"], (ARCHIVE, 2)),
        (["tar", "cbf", "20", "a.tar", "d"], (LISTING, 2)),
        (["tar", "-cf", "-", "d"], (ARCHIVE, 2)),
        (["tar", "cf", "-", "d"], (ARCHIVE, 2)),
        (["tar", "--create", "--file=-", "d"], (ARCHIVE, 2)),
        (["tar", "-cz", "d"], (ARCHIVE, 2)),
        (["tar", "-czvf", "a.tgz", "d"], (LISTING, 2)),
        (["tar", "-tvf", "a.tar"], (LISTING, 2)),
        (
            ["bzip2", "-c", "big"],
            (
                b"\nbzip2: I/O or other error, bailing out.  Possible reason"
                b" follows.\nbzip2: Broken pipe\n"
                b"\tInput file = big, output file = (stdout)\n",
                1,
            ),
        ),
        (
            ["bzip2", "-c", "--", "-payload"],
            (
                b"\nbzip2: I/O or other error, bailing out.  Possible reason"
                b" follows.\nbzip2: Broken pipe\n"
                b"\tInput file = -payload, output file = (stdout)\n",
                1,
            ),
        ),
        (
            ["bzip2", "-c", "cash$&"],
            (
                b"\nbzip2: I/O or other error, bailing out.  Possible reason"
                b" follows.\nbzip2: Broken pipe\n"
                b"\tInput file = cash$&, output file = (stdout)\n",
                1,
            ),
        ),
        (
            ["bunzip2", "-c"],
            (
                b"\nbunzip2: I/O or other error, bailing out.  Possible reason"
                b" follows.\nbunzip2: Broken pipe\n"
                b"\tInput file = (stdin), output file = (stdout)\n",
                1,
            ),
        ),
    ],
)
def test_a_program_names_its_failed_write_in_its_own_words(words, answer):
    # The programs on debian:stable-slim under `trap '' PIPE`; behind a
    # prefix or wrapper, the program it runs is the one that writes.
    session = SessionState(session_id="test")
    session.signal_traps[SIGPIPE] = ""
    assert broken_pipe(words, session) == answer
