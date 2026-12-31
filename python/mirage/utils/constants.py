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

# The longest session id, profile name or workspace id a caller may give:
# each is a store key and a URL segment, and room for a UUID with a prefix.

import re
from stat import S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFREG

MAX_NAME_LENGTH = 128

TIMESTAMP_BITS = 48
TIMESTAMP_MASK = (1 << TIMESTAMP_BITS) - 1
# rand_a carries the intra-millisecond counter (RFC 9562 section 6.2,
# "fixed-length dedicated counter"). Seeded well below its maximum so a
# burst has room to climb without rolling over, which is what the RFC
# asks for, while still starting unpredictably.
COUNTER_MAX = (1 << 12) - 1
COUNTER_SEED_BITS = 8
RANDOM_BITS = 62
# Written into the layout by hand: uuid.UUID's own `version` argument
# refuses anything above 5 until Python 3.14.
UUID_VERSION = 7
UUID_VARIANT = 0b10

MAX_SEED = (1 << 53) - 1
WORD_BITS = 32
WORD_MASK = (1 << WORD_BITS) - 1
WORDS_AHEAD = 1024
SPLITMIX_GAMMA = 0x9E3779B97F4A7C15
SPLITMIX_MUL1 = 0xBF58476D1CE4E5B9
SPLITMIX_MUL2 = 0x94D049BB133111EB
UINT64_MASK = (1 << 64) - 1

# An entry changed this recently has no fingerprint: a clock's time is
# coarser than the changes it would have to tell apart (git's racy-clean
# rule).
RACY_WINDOW_NS = 2_000_000_000
# The same for a time another host's clock gave, judged by this one's: the
# racy window plus the drift two clocks kept by NTP stay well within.
REMOTE_RACY_WINDOW_NS = 60_000_000_000

# How long a cancelled line's epilogue gets before it is cancelled too;
# the twin of TypeScript's ABORT_JOIN_MS.
ABORT_JOIN_SECONDS = 0.25

# What a quoted glob character is carried as until the pattern is matched, the
# last three special only inside a bracket expression, and what opens an
# extended glob.
QUOTED_CHARS = {chr(0xFDD0 + i): ch for i, ch in enumerate("*?[@+!()|]-^")}
EXTGLOB_RE = re.compile(r"[@?*+!]\(")

GLOB_CHARS = ("*", "?", "[")

# What a folder and a file are created with before the umask takes its bits.
DEFAULT_DIR_MODE = 0o755
DEFAULT_FILE_MODE = 0o644

# The links Linux follows in one path before it answers ELOOP.
MAX_SYMLINK_HOPS = 40

# POSIX NAME_MAX on ext4 and APFS alike, and it counts BYTES. Truncating by
# characters is the same number only for ASCII: a 100-character CJK title is
# 300 bytes.
NAME_MAX_BYTES = 255

# The one spelling of "a directory looks like drwxr-xr-x and a file
# like -rw-r--r--" for every stat translator (FUSE attrs, guest
# st_mode). The type bits of a mode, as a mask: python's stat.S_IFMT is a function
# of a mode, TypeScript's the mask itself.
S_IFMT = 0o170000
CHAR_MODE = S_IFCHR | 0o666
DIR_MODE = S_IFDIR | 0o755
FILE_MODE = S_IFREG | 0o644
# A pipe is created rw------- (GNU: `stat -L -c %A <(true)`).
FIFO_MODE = S_IFIFO | 0o600
# A link is always lrwxrwxrwx: the bits on a symlink are not consulted
# by any POSIX system, so this is the one mode every translator reports
# for one (FUSE's link_stat, find's -type l row, a guest's lstat).
LINK_MODE = S_IFLNK | 0o777

# A directory is one ext4 block, the st_size GNU tools show for one,
# whatever aggregate a backend reports; ls, stat, find and FUSE all
# report this, so find -size agrees with what the listing shows.
DIR_SIZE = 4096

# The block size every stat translator reports: a backend has none of
# its own, and 4 KiB is what the kernel adapters answer. st_blocks counts
# in BLOCK_UNIT whatever the block size, as POSIX has it.
BLKSIZE = 4096
BLOCK_UNIT = 512

# The bits chmod sets: permissions plus setuid, setgid and sticky,
# everything but the file type.
ALL_MODE_BITS = 0o7777

# The largest id a uid_t or gid_t holds. chown and chgrp refuse it, which
# the kernel reads as "leave it unchanged".
ID_MAX = 0xFFFFFFFF

TZ_VAR = "TZ"
