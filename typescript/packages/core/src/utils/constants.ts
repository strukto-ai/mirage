// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

// The longest session id, profile name or workspace id a caller may give:
// each is a store key and a URL segment, and room for a UUID with a prefix.
export const MAX_NAME_LENGTH = 128

export const MAX_SEED = Number.MAX_SAFE_INTEGER
export const WORD_BITS = 32
export const WORD_MASK = 0xffffffff
export const WORDS_AHEAD = 1024
export const TIMESTAMP_BITS = 48n
export const TIMESTAMP_MASK = (1n << TIMESTAMP_BITS) - 1n
// rand_a carries the intra-millisecond counter (RFC 9562 section 6.2), seeded
// well below its maximum so a burst has room to climb, as ids.py does.
export const COUNTER_MAX = 0xfff
export const COUNTER_SEED_BITS = 8
export const RANDOM_BITS = 62
export const UUID_VERSION = 7n
export const UUID_VARIANT = 0b10n
export const SPLITMIX_GAMMA = 0x9e3779b97f4a7c15n
export const SPLITMIX_MUL1 = 0xbf58476d1ce4e5b9n
export const SPLITMIX_MUL2 = 0x94d049bb133111ebn
export const UINT64_MASK = (1n << 64n) - 1n

// An entry changed this recently has no fingerprint: a clock's time is coarser
// than the changes it would have to tell apart (git's racy-clean rule).
export const RACY_WINDOW_NS = 2_000_000_000n
// The same for a time another host's clock gave, judged by this one's: the
// racy window plus the drift two clocks kept by NTP stay well within.
export const REMOTE_RACY_WINDOW_NS = 60_000_000_000n

/** How long a cancelled tree gets to unwind before the caller is released anyway. */
export const ABORT_JOIN_MS = 250

// What a quoted glob character is carried as until the pattern is matched,
// and what opens an extended glob.
export const QUOTED_CHARS: Readonly<Record<string, string>> = Object.fromEntries(
  ['*', '?', '[', '@', '+', '!', '(', ')', '|'].map((ch, i) => [
    String.fromCharCode(0xfdd0 + i),
    ch,
  ]),
)
export const EXTGLOB_RE = /[@?*+!]\(/

export const GLOB_CHARS = ['*', '?', '[']

// What a folder and a file are created with before the umask takes its bits.
export const DEFAULT_DIR_MODE = 0o755
export const DEFAULT_FILE_MODE = 0o644

// The links Linux follows in one path before it answers ELOOP.
export const MAX_SYMLINK_HOPS = 40

// POSIX NAME_MAX on ext4 and APFS alike, and it counts BYTES. Truncating by
// characters is the same number only for ASCII: a 100-character CJK title is
// 300 bytes.
export const NAME_MAX_BYTES = 255

// The one spelling of "a directory looks like drwxr-xr-x and a file
// like -rw-r--r--" for every stat translator (FUSE attrs, guest
// st_mode).
export const S_IFMT = 0o170000
export const S_IFDIR = 0o040000
export const S_IFCHR = 0o020000
export const S_IFREG = 0o100000
export const S_IFLNK = 0o120000
export const CHAR_MODE = S_IFCHR | 0o666
export const DIR_MODE = S_IFDIR | 0o755
export const FILE_MODE = S_IFREG | 0o644
// S_IFIFO; a pipe is created rw------- (GNU: `stat -L -c %A <(true)`).
export const FIFO_MODE = 0o010000 | 0o600
// A link is always lrwxrwxrwx: the bits on a symlink are not consulted
// by any POSIX system, so this is the one mode every translator reports
// for one (the FUSE attr fold, find's -type l row, a guest's lstat).
export const LINK_MODE = S_IFLNK | 0o777

// A directory is one ext4 block, the st_size GNU tools show for one,
// whatever aggregate a backend reports; ls, stat, find and FUSE all
// report this, so find -size agrees with what the listing shows.
export const DIR_SIZE = 4096

// The block size every stat translator reports: a backend has none of its
// own, and 4 KiB is what the kernel adapters answer. st_blocks counts in
// BLOCK_UNIT whatever the block size, as POSIX has it.
export const BLKSIZE = 4096
export const BLOCK_UNIT = 512

// The bits chmod sets: permissions plus setuid, setgid and sticky,
// everything but the file type.
export const ALL_MODE_BITS = 0o7777

// The largest id a uid_t or gid_t holds. chown and chgrp refuse it, which
// the kernel reads as "leave it unchanged".
export const ID_MAX = 0xffffffff

export const TZ_VAR = 'TZ'
