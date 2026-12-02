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

import posixpath
from collections.abc import Sequence

from mirage.shell.bytes import encode_text

WRITE_ERROR = "{name}: write error: Broken pipe\n"
BARE_WRITE_ERROR = "{name}: write error\n"
WRITING_OUTPUT = "{name}: error writing 'standard output': Broken pipe\n"
GZIP = "\ngzip: stdout: Broken pipe\n"
BZIP2 = (
    "\n{name}: I/O or other error, bailing out.  Possible reason follows.\n"
    "{name}: Broken pipe\n"
    "\tInput file = {input}, output file = (stdout)\n"
)
TAR_ARCHIVE = (
    "tar: -: Cannot write: Broken pipe\n"
    "tar: Error is not recoverable: exiting now\n"
)
TAR_LISTING = "tar: stdout: write error\n"
GREP = "grep: write error: Broken pipe\n"
ENV_OPTIONS_WITH_VALUES = frozenset(
    {"-u", "-C", "-S", "--unset", "--chdir", "--split-string"}
)

# What a program says, and the status it ends with, when a write meets a
# pipe its reader has left while SIGPIPE is ignored (`trap '' PIPE`, which
# every program the shell runs inherits): the answers of the programs on
# debian:stable-slim. GNU sed counts the items of the stdio write that
# failed, which its buffer decides; the table holds the count a line
# printed once fails with. A program the table does not hold answers as
# most of coreutils does.
BROKEN_PIPE: dict[str, tuple[str, int]] = {
    **{
        name: (BARE_WRITE_ERROR, 1)
        for name in (
            "b2sum",
            "colrm",
            "column",
            "du",
            "hexdump",
            "md5sum",
            "rev",
            "sha1sum",
            "sha224sum",
            "sha256sum",
            "sha384sum",
            "sha512sum",
        )
    },
    **{name: (WRITE_ERROR, 2) for name in ("dir", "ls", "vdir")},
    **{
        name: (GREP, 2)
        for name in (
            "egrep",
            "fgrep",
            "grep",
            "rgrep",
            "zegrep",
            "zfgrep",
            "zgrep",
        )
    },
    **{name: (GZIP, 2) for name in ("gunzip", "gzip", "uncompress", "zcat")},
    **{name: (BZIP2, 1) for name in ("bunzip2", "bzip2")},
    **{
        name: ("", 0)
        for name in (
            "envsubst",
            "strings",
            "tee",
            "tree",
            "unxz",
            "unzip",
            "xz",
        )
    },
    **{name: ("", 1) for name in ("fd", "rg")},
    "awk": (
        "awk: write failure (Broken pipe)\n"
        'awk: close failed on file "/dev/stdout" (Broken pipe)\n',
        2,
    ),
    "bc": ("dc: could not write output file: Broken pipe\n", 1),
    "cmp": ("cmp: write failed\n", 2),
    "diff": ("diff: standard output: Broken pipe\n", 2),
    "find": (
        "find: 'standard output': Broken pipe\nfind: write error\n",
        1,
    ),
    "head": (WRITING_OUTPUT, 1),
    "iconv": (
        "iconv: conversion stopped due to problem in writing the output:"
        " Broken pipe\n",
        1,
    ),
    "jq": ("jq: error: writing output failed: Broken pipe\n", 2),
    "look": ("look: stdout: Broken pipe\nlook: write error\n", 1),
    "sed": ("sed: couldn't write 1 item to stdout: Broken pipe\n", 4),
    "sort": (
        "sort: write failed: 'standard output': Broken pipe\n"
        "sort: write error\n",
        2,
    ),
    "tail": (WRITING_OUTPUT, 1),
    "tar": (TAR_LISTING, 2),
    "xxd": ("xxd: Broken pipe\n", 3),
    "yes": ("yes: standard output: Broken pipe\n", 1),
    "zip": (
        "zip I/O error: Broken pipe\n"
        "zip error: Output file write failure (write error on zip file)\n",
        14,
    ),
}


def _bzip2_input(args: Sequence[str]) -> str:
    """The file bzip2 names as its input: its first operand, else stdin.

    Args:
        args (Sequence[str]): its words, argv[0] excluded.
    """
    for word in args:
        if word == "-" or not word.startswith("-"):
            return "(stdin)" if word == "-" else word
    return "(stdin)"


def _tar_archive_out(args: Sequence[str]) -> bool:
    """Whether tar is creating an archive it writes to stdout, which it
    reports as a failed archive write rather than a failed listing.

    Args:
        args (Sequence[str]): its words, argv[0] excluded.
    """
    create = False
    archive = "-"
    words = list(args)
    i = 0
    while i < len(words):
        word = words[i]
        if word in ("--create", "-c"):
            create = True
        elif word.startswith("--file="):
            archive = word.removeprefix("--file=")
        elif word == "--file" and i + 1 < len(words):
            archive = words[i + 1]
            i += 1
        elif (i == 0 and not word.startswith("-")) or (
            word.startswith("-") and not word.startswith("--")
        ):
            letters = word.lstrip("-")
            create = create or "c" in letters
            at = letters.find("f")
            if at >= 0:
                rest = letters[at + 1 :]
                if rest:
                    archive = rest
                elif i + 1 < len(words):
                    archive = words[i + 1]
                    i += 1
        i += 1
    return create and archive == "-"


def _run_by_env(words: Sequence[str]) -> Sequence[str]:
    """The words of the program ``env`` execs, which is the one that
    writes; ``words`` as they are for any other program.

    Args:
        words (Sequence[str]): the program's words, argv[0] first.
    """
    if not words or posixpath.basename(words[0]) != "env":
        return words
    i = 1
    while i < len(words) and words[i].startswith("-"):
        if words[i] == "--":
            i += 1
            break
        i += 2 if words[i] in ENV_OPTIONS_WITH_VALUES else 1
    while i < len(words) and "=" in words[i]:
        i += 1
    return _run_by_env(words[i:]) if i < len(words) else words


def broken_pipe(words: Sequence[str]) -> tuple[bytes, int]:
    """What a program a closed pipe refused a write says on its stderr,
    and the status it ends with, when its shell ignores SIGPIPE; behind
    ``env``, the program it runs.

    Args:
        words (Sequence[str]): its words, argv[0] first.
    """
    words = _run_by_env(words)
    name = posixpath.basename(words[0]) if words else ""
    args = words[1:]
    message, status = BROKEN_PIPE.get(name, (WRITE_ERROR, 1))
    if name == "tar" and _tar_archive_out(args):
        message = TAR_ARCHIVE
    return (
        encode_text(message.format(name=name, input=_bzip2_input(args))),
        status,
    )
