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

from mirage import MountMode, Workspace
from mirage.errors.fs import (
    dot_walk_error,
    ebadf,
    edquot,
    efbig,
    eisdir,
    enoent,
    enotdir,
    enotempty,
    enotsup,
    exdev,
)
from mirage.errors.render import (
    format_fs_error,
    fs_error_line,
    revoice_fs_error_line,
)
from mirage.errors.types import FsCondition
from mirage.types import PathSpec
from mirage.utils.path import CycleError
from tests.fixtures.fault_ram import FaultRAM

_ENOENT = "No such file or directory"
_NOPE = "/data/nope.txt"
_SUB = "/data/sub"
_FILE = "/data/a.txt/x"
_QUOTED = PathSpec(
    virtual="/data/it's.txt",
    directory="/data/",
    vfs_path="it's.txt",
    raw_path="it's.txt",
)
_EMPTY = PathSpec(virtual="/data", directory="/", vfs_path="data", raw_path="")


@pytest.mark.parametrize(
    ("cmd", "operand", "make", "step"),
    [
        ("head", _NOPE, enoent, f"cannot open '{_NOPE}' for reading"),
        ("tail", _NOPE, enoent, f"cannot open '{_NOPE}' for reading"),
        ("fmt", _NOPE, enoent, f"cannot open '{_NOPE}' for reading"),
        ("split", _NOPE, enoent, f"cannot open '{_NOPE}' for reading"),
        ("csplit", _NOPE, enoent, f"cannot open '{_NOPE}' for reading"),
        ("tac", _NOPE, enoent, f"failed to open '{_NOPE}' for reading"),
        ("truncate", _NOPE, enoent, f"cannot open '{_NOPE}' for writing"),
        ("stat", _NOPE, enoent, f"cannot statx '{_NOPE}'"),
        ("sed", _NOPE, enoent, f"can't read {_NOPE}"),
        ("uniq", _NOPE, enoent, _NOPE),
        ("head", _QUOTED, enoent, 'cannot open "it\'s.txt" for reading'),
        ("stat", _QUOTED, enoent, 'cannot statx "it\'s.txt"'),
        ("sed", _QUOTED, enoent, "can't read it's.txt"),
        ("stat", "/data/a\tb", enoent, "cannot statx '/data/a'$'\\t''b'"),
        ("tail", "", enoent, "cannot open '' for reading"),
        ("tac", _EMPTY, enoent, "failed to open '' for reading"),
        ("cat", _EMPTY, enoent, "''"),
        ("head", _SUB, eisdir, f"error reading '{_SUB}'"),
        ("tail", _SUB, eisdir, f"error reading '{_SUB}'"),
        ("uniq", _SUB, eisdir, f"error reading '{_SUB}'"),
        ("tac", _SUB, eisdir, f"{_SUB}: read error"),
        ("tac", "/data/a b", eisdir, "'/data/a b': read error"),
        ("tac", "/data/c:d", eisdir, "'/data/c:d': read error"),
        ("tsort", _SUB, eisdir, f"{_SUB}: read error"),
        ("sed", _SUB, eisdir, f"read error on {_SUB}"),
        ("truncate", _SUB, eisdir, f"cannot open '{_SUB}' for writing"),
        ("stat", _SUB, eisdir, f"cannot statx '{_SUB}'"),
        ("fmt", _FILE, efbig, _FILE),
        ("base64", _SUB, eisdir, _SUB),
        ("tac", _FILE, enotdir, f"failed to open '{_FILE}' for reading"),
        ("stat", _FILE, enotdir, f"cannot statx '{_FILE}'"),
        ("truncate", _FILE, enotdir, f"cannot open '{_FILE}' for writing"),
        ("tail", "-", ebadf, "error reading 'standard input'"),
        ("tac", "-", ebadf, "'standard input': read error"),
    ],
)
def test_each_command_names_its_own_failed_step(cmd, operand, make, step):
    # The errno is the backend's; the step and the quoting are the
    # command's. An empty raw_path is the operand as typed.
    exc = make(operand)
    line = fs_error_line(cmd, operand, exc)
    assert line == f"{cmd}: {step}: {exc.strerror}\n"


@pytest.mark.parametrize("make", [eisdir, ebadf])
def test_fmt_reports_unreadable_stdin_without_naming_it(make):
    assert fs_error_line("fmt", "-", make("-")) == "fmt: read error\n"


@pytest.mark.parametrize("cmd", ["wc", "du"])
def test_wc_and_du_vet_the_empty_name(cmd):
    assert fs_error_line(cmd, "", enoent("")) == (
        f"{cmd}: invalid zero-length file name\n"
    )


@pytest.mark.parametrize(
    ("cmd", "exc", "words"),
    [
        ("cat", enoent("/b/x"), f"/b/x: {_ENOENT}"),
        ("ls", enoent("/b/x"), f"cannot access '/b/x': {_ENOENT}"),
        ("head", enoent("/b/x"), f"cannot open '/b/x' for reading: {_ENOENT}"),
        ("stat", enoent("/b/x"), f"cannot statx '/b/x': {_ENOENT}"),
        ("cat", dot_walk_error("", FsCondition.ENOENT), f"'': {_ENOENT}"),
        (
            "mv",
            enotsup("email", "unlink", "/m"),
            "/m: Operation not supported",
        ),
        ("cat", efbig("/r"), "/r: File too large"),
        ("tee", edquot("/q"), "/q: Disk quota exceeded"),
        (
            "rmdir",
            enotempty("/d"),
            "failed to remove '/d': Directory not empty",
        ),
        ("mv", exdev("/d"), "/d: Invalid cross-device link"),
        ("cat", CycleError("/l"), "/l: Too many levels of symbolic links"),
        ("slack", RuntimeError("API error"), "API error"),
        (
            "slack",
            ValueError("--channel_id is required"),
            "--channel_id is required",
        ),
        ("uniq", ValueError("uniq: invalid count: '2'"), "invalid count: '2'"),
    ],
)
def test_format_fs_error_says_the_line_the_command_would(cmd, exc, words):
    # A filesystem error is the operand's line; anything else is the
    # command's prefix and the error's own words, never doubled.
    assert format_fs_error(cmd, exc) == f"{cmd}: {words}\n".encode()


def test_format_fs_error_spells_the_operand_the_caller_passes():
    typed = PathSpec(
        virtual="/a/x.txt", directory="/a/", vfs_path="x.txt", raw_path="x.txt"
    )
    assert format_fs_error("diff", enoent("/a/x.txt"), [typed]) == (
        f"diff: x.txt: {_ENOENT}\n".encode()
    )
    records = PathSpec.from_str_path("/r")
    for cmd in ("head", "tail"):
        assert format_fs_error(cmd, efbig(records), [records]) == (
            f"{cmd}: error reading '/r': File too large\n".encode()
        )


@pytest.mark.parametrize(
    "line,said",
    [
        (
            "cat: /b/nope: No such file or directory",
            "sed: can't read /b/nope: No such file or directory",
        ),
        (
            "cat: '/b/a b': Is a directory",
            "sed: read error on /b/a b: Is a directory",
        ),
        (
            "cat: /b/other: No such file or directory",
            "sed: /b/other: No such file or directory",
        ),
        ("unrelated", "unrelated"),
    ],
)
def test_revoice_says_a_fetch_line_in_the_real_command_voice(line, said):
    # A line that is cat's own for the operand is said again from its
    # strerror; one about another path only has its prefix swapped.
    operand = "/b/a b" if "a b" in line else "/b/nope"
    assert revoice_fs_error_line(line, "cat", "sed", operand) == said


GNU_READ_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf a > f; cat f; echo rc=$?",
        "rc=1\n",
        "cat: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf a > f; printf b > g; cat f g; echo rc=$?",
        "brc=1\n",
        "cat: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; head f; echo rc=$?",
        "rc=1\n",
        "head: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tail f; echo rc=$?",
        "rc=1\n",
        "tail: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; wc f; echo rc=$?",
        "rc=1\n",
        "wc: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sort f; echo rc=$?",
        "rc=2\n",
        "sort: cannot read: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; grep a f; echo rc=$?",
        "rc=2\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; md5sum f; echo rc=$?",
        "rc=1\n",
        "md5sum: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sed p f; echo rc=$?",
        "rc=2\n",
        "sed: can't read f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; od f; echo rc=$?",
        "rc=1\n",
        "od: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tac f; echo rc=$?",
        "rc=1\n",
        "tac: failed to open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; cut -c1 f; echo rc=$?",
        "rc=1\n",
        "cut: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; nl f; echo rc=$?",
        "rc=1\n",
        "nl: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'a\\n' > g; cmp f g; echo rc=$?",
        "rc=2\n",
        "cmp: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'a\\n' > g; diff f g; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; awk 1 f; echo rc=$?",
        "rc=2\n",
        'awk: cannot open "f" (Permission denied)\n',
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; jq . f; echo rc=$?",
        "rc=2\n",
        "jq: error: Could not open file f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; rg a f; echo rc=$?",
        "rc=2\n",
        "rg: f: Permission denied (os error 13)\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; zgrep a f; echo rc=$?",
        "rc=2\n",
        "gzip: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; gzip -d f; echo rc=$?",
        "rc=1\n",
        "gzip: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; gunzip -c f; echo rc=$?",
        "rc=1\n",
        "gzip: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; zcat f; echo rc=$?",
        "rc=1\n",
        "gzip: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; gzip -c f; echo rc=$?",
        "rc=1\n",
        "gzip: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tar -tf f; echo rc=$?",
        "rc=2\n",
        "tar: f: Cannot open: Permission denied\n"
        "tar: Error is not recoverable: exiting now\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tar -cf x.tar f; echo rc=$?",
        "rc=2\n",
        "tar: f: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; base64 f; echo rc=$?",
        "rc=1\n",
        "base64: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; strings f; echo rc=$?",
        "rc=1\n",
        "strings: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; comm f f; echo rc=$?",
        "rc=1\n",
        "comm: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; join f f; echo rc=$?",
        "rc=1\n",
        "join: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; paste f; echo rc=$?",
        "rc=1\n",
        "paste: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; uniq f; echo rc=$?",
        "rc=1\n",
        "uniq: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; fold f; echo rc=$?",
        "rc=1\n",
        "fold: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; fmt f; echo rc=$?",
        "rc=1\n",
        "fmt: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; expand f; echo rc=$?",
        "rc=1\n",
        "expand: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; rev f; echo rc=$?",
        "rc=1\n",
        "rev: cannot open f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; shuf f; echo rc=$?",
        "rc=1\n",
        "shuf: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; split f; echo rc=$?",
        "rc=1\n",
        "split: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; column f; echo rc=$?",
        "rc=1\n",
        "column: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; look a f; echo rc=$?",
        "rc=1\n",
        "look: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; iconv -f utf-8 f; echo rc=$?",
        "rc=1\n",
        "iconv: cannot open input file `f': Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; hexdump f; echo rc=$?",
        "rc=1\n",
        "hexdump: f: Permission denied\n"
        "hexdump: all input file arguments failed\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tsort f; echo rc=$?",
        "rc=1\n",
        "tsort: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; csplit f 1; echo rc=$?",
        "rc=1\n",
        "csplit: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; fgrep a f; echo rc=$?",
        "rc=2\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; egrep a f; echo rc=$?",
        "rc=2\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; grep -c a f; echo rc=$?",
        "rc=2\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; grep -q a f; echo q=$?; echo rc=$?",
        "q=2\nrc=0\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; cmp f -; echo rc=$?",
        "rc=2\n",
        "cmp: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff f -; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sort -c f; echo rc=$?",
        "rc=2\n",
        "sort: open failed: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sort -m f f; echo rc=$?",
        "rc=2\n",
        "sort: cannot read: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; head -c1 f; echo rc=$?",
        "rc=1\n",
        "head: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tail -c1 f; echo rc=$?",
        "rc=1\n",
        "tail: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; cat -n f; echo rc=$?",
        "rc=1\n",
        "cat: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; split -l1 f; echo rc=$?",
        "rc=1\n",
        "split: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; md5sum -c f; echo rc=$?",
        "rc=1\n",
        "md5sum: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; patch -i f; echo rc=$?",
        "rc=2\n",
        "patch: **** Can't open patch file f : Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sed -n 1p f; echo rc=$?",
        "rc=2\n",
        "sed: can't read f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; awk -f f; echo rc=$?",
        "rc=2\n",
        'awk: cannot open "f" (Permission denied)\n',
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sed -f f; echo rc=$?",
        "rc=4\n",
        "sed: couldn't open file f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; grep -f f x; echo rc=$?",
        "rc=2\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; jq -f f; echo rc=$?",
        "rc=2\n",
        "jq: Could not open f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; xargs -a f echo; echo rc=$?",
        "rc=1\n",
        "xargs: Cannot open input file 'f': Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; join f /dev/null; echo rc=$?",
        "rc=1\n",
        "join: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; cmp f f; echo rc=$?",
        "rc=2\n",
        "cmp: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "head -c1 d/f d/g; "
        "echo rc=$?",
        "==> d/g <==\nbrc=1\n",
        "head: cannot open 'd/f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "tail -c1 d/f d/g; "
        "echo rc=$?",
        "==> d/g <==\nbrc=1\n",
        "tail: cannot open 'd/f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; md5sum d/*; echo rc=$?",
        "92eb5ffee6ae2fec3ad71c777531578f  d/g\nrc=1\n",
        "md5sum: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; cat d/f d/g; echo rc=$?",
        "brc=1\n",
        "cat: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; cat d/f; echo rc=$?",
        "rc=1\n",
        "cat: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("stat", "/d/f", "EACCES"),
            ("read", "/d/f", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; wc d/f; echo rc=$?",
        "rc=1\n",
        "wc: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; awk 1 f g; echo rc=$?",
        "rc=2\n",
        'awk: cannot open "f" (Permission denied)\n',
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; grep -H . f g; echo rc=$?",
        "g:b\nrc=2\n",
        "grep: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; paste f g; echo rc=$?",
        "rc=1\n",
        "paste: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; join f g; echo rc=$?",
        "rc=1\n",
        "join: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; comm f g; echo rc=$?",
        "rc=1\n",
        "comm: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; nl f g; echo rc=$?",
        "     1\tb\nrc=1\n",
        "nl: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; tac f g; echo rc=$?",
        "b\nrc=1\n",
        "tac: failed to open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; sha1sum f g; echo rc=$?",
        "89e6c98d92887913cadf06b2adb97f26cde4849b  g\nrc=1\n",
        "sha1sum: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; base64 f; echo rc=$?",
        "rc=1\n",
        "base64: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; csplit f 1; echo rc=$?",
        "rc=1\n",
        "csplit: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; shuf -n1 f; echo rc=$?",
        "rc=1\n",
        "shuf: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; cmp g f; echo rc=$?",
        "rc=2\n",
        "cmp: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; diff g f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_READ_REFUSALS
)
async def test_read_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 and the tools each row names
    # (debian:stable-slim) run as an unprivileged user, each line in a
    # fresh directory after a chmod that makes its refusals; here the
    # mount refuses the same calls instead.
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
