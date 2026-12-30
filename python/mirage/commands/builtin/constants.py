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

# GNU `file -i` reports a symlink by its inode type, never by whatever
# the target would have sniffed as; a broken one carries no charset.

from mirage.errors.types import FsCondition

MIME_SYMLINK = "inode/symlink; charset=binary"
MIME_BROKEN_SYMLINK = "inode/symlink"

# How much of a file `file` reads: its format and JSON checks look this
# far, its encoding checks at the first 64 KiB of it.
FILE_HEADER_BYTES = 7 * 1024 * 1024

# The last bytes of a longer file `file` reads too: a gzip member keeps
# its uncompressed length there, and a zip its end record.
FILE_TAIL_BYTES = 22

# The bytes C `isspace` accepts, which every gnulib scanner skips before
# the sign. Spelled out rather than written `\s`: python's `\s` also
# matches 0x1c-0x1f and JavaScript's matches every Unicode space, and GNU
# refuses both, so a shorthand would accept more than the C library does.
C_SPACE = r"[ \t\n\v\f\r]*"


# gzip 1.13's file naming. The suffix gzip writes and looks for unless -S
# names another; the suffixes it always recognizes on a name it
# decompresses, compared without regard to ASCII case; the ones it tries in
# turn on a name that does not exist, the -S suffix first; and the longest
# -S suffix it accepts, in bytes.
GZIP_SUFFIX = ".gz"
GZIP_KNOWN_SUFFIXES = (".gz", ".z", ".taz", ".tgz", "-gz", "-z", "_z")
GZIP_RETRY_SUFFIXES = (".gz", ".z", "-z", ".Z")
# The suffixes gzip -d turns into .tar rather than dropping.
GZIP_TAR_SUFFIXES = (".tgz", ".taz")
GZIP_MAX_SUFFIX = 30
# The heads of gzip -l's table, plain and under -v, and the width of the
# method, CRC and date columns -v puts before the totals row's numbers.
GZIP_LIST_HEAD = (
    "         compressed        uncompressed  ratio uncompressed_name"
)
GZIP_LIST_VERBOSE_HEAD = (
    "method  crc     date  time           compressed        uncompressed"
    "  ratio uncompressed_name"
)
GZIP_LIST_VERBOSE_INDENT = 28

AWK_USAGE = "awk: usage: awk [-F fs] [-v var=val] 'program' [file ...]"

# The word an `-exec` argument that stands for the match is spelled as.
EXEC_PLACEHOLDER = "{}"

# How many of one command's operands are in flight at once: the per-mount
# runs of a cross-mount line, the stats a command takes before it reads,
# or the stats and listings ls and stat report.
OPERAND_CONCURRENCY = 4

# Where mktemp creates a name when neither -p nor TMPDIR says.
FALLBACK_TMPDIR = "/tmp"

# The one name every host answers with; hostname and uname -n print it.
HOSTNAME = "mirage"
# The processors the workspace itself has: a session runs its lines one
# at a time, and no host detail leaks.
CPUS = 1
MACHINE = "x86_64"

# A mount boundary is a filesystem boundary, so both archivers stop at
# one and say so in GNU tar's --one-file-system wording. Descending would
# archive by accident exactly what the mount-root refusal forbids on
# purpose.
OTHER_FILESYSTEM = "file is on a different filesystem; not dumped"

# The commands whose program files the executor reads before routing and
# lowers to their inline form. jq reads its -f file itself, after its
# option loop (OWN_OPTION_LOOP), so an option it refuses is reported
# first; PROGRAM_PROGRAM_FILE_KEYS still names its dest, so routing leaves the file out.
PROGRAM_FILE_COMMANDS = frozenset({"grep", "rg", "zgrep", "sed", "awk"})
# The dest each command's spec gives its program file.
PROGRAM_FILE_KEYS = {
    "grep": "file",
    "rg": "file",
    "zgrep": "file",
    "sed": "file",
    "awk": "f",
    "jq": "from_file",
}

# What ripgrep says when a line that named no path searched nothing,
# exit 2 (14.1.1).
NOTHING_SEARCHED = (
    "rg: No files were searched, which means ripgrep probably applied a "
    "filter you didn't expect.\nRunning with --debug will show why files "
    "are being skipped."
)

# GNU grep's INITIAL_BUFSIZE: the window it examines before printing from it.
PROBE_BLOCK_BYTES = 96 * 1024

# The destination verdicts met at the destination's own stat, before any
# create or rename: a plain file in its chain, a link loop in it, or a
# refused stat, a store's or a policy's. cp and mv both word them
# ``cannot stat 'DST'``.
STAT_REFUSALS = frozenset(
    {FsCondition.ENOTDIR, FsCondition.ELOOP, FsCondition.EACCES}
)
