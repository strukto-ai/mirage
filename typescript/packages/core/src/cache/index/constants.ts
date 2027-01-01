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

// One payload layout, shared by both languages and never versioned: a row
// is the JSON a FileStat writes, a listing the hash and sets the index
// scripts keep under its path, and a row that does not parse is an error,
// not a miss. Earlier layouts are not read; flush the key prefix when
// upgrading workers that share an index.
export const ENTRY_PREFIX = 'mirage:idx:entry:'
export const CHILDREN_PREFIX = 'mirage:idx:directory:'
export const TOMBSTONE_PREFIX = 'mirage:idx:tombstone:'
export const LISTED_PREFIX = 'mirage:idx:listed:'
export const FOLDERS_PREFIX = 'mirage:idx:folders:'
export const FRESH_PREFIX = 'mirage:idx:fresh:'

export const PATHS_KEY = 'mirage:idx:paths'

export const GENERATION_KEY = 'mirage:idx:generation'

export const DEFAULT_KEY_PREFIX = 'mirage:index:'

// How long, in seconds, a read that belongs to no shell command trusts a
// listing under `read: fresh`. One FUSE `ls -l` is a burst of such reads.
export const LISTING_TRUST_WINDOW = 1

// How many remembered probe answers a mount keeps, the newest. Only the probing
// command is ever served an answer, so a dropped entry costs at most one
// backend stat.
export const PROBED_LIMIT = 4096

// How many drops by the host an index tells apart. A command that began
// before the oldest is served as if it had begun just after it, which costs it
// at most a listing.
export const DROPS_KEPT = 1024

// How many remembered listing version checks a mount keeps before it drops
// those no caller can trust any more. A dropped entry costs at most one more
// check, never a stale listing.
export const CHECKED_LIMIT = 4096

// Path-registry members one Redis script reads before handing back a cursor,
// in the scripts that page their walk under a path: the subtree probe and the
// prefix delete. Members are every row, listing, tombstone and generation
// path still registered, so a folder with a long history is walked in bounded
// steps rather than in one atomic call that blocks the shared server.
export const REGISTRY_PAGE = 128

// Bound sibling read-ahead when only one row of a large directory is used.
export const ROW_READ_BATCH = 256

// How much of a tree one read of its listings brings: children and folders
// together. A Redis script reads that many rows in under a millisecond, and a
// folder with more sends its listing alone.
export const TREE_READ_PAGE = 256

// How much of a tree one write of its listings takes: its children, and its
// folders, each of which sends the script that writes it. A folder with more
// children is a page of its own.
export const TREE_WRITE_ROWS = 1024
export const TREE_WRITE_FOLDERS = 256

// What one RAM index row costs its host at most, the host's row and the key
// and name the index holds: measured near 0.8 KB in Python and 0.5 KB on Node.
export const ROW_BYTES = 1024

// A RAM index holds rows worth a quarter of the workspace's max_memory before
// it sheds the folders used longest ago.
export const MEMORY_SHARE = 4
