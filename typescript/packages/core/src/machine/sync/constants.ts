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

/** The guest's control protocol version, on every request and reply. */
export const CONTROL_VERSION = 1
/** The most one control request or reply line may be, newline included. */
export const CONTROL_LINE_BYTES = 65_536
/**
 * How many times a control request is sent when its channel drops: every
 * guest operation answers a repeat the way it answered the first.
 */
export const CONTROL_ATTEMPTS = 3

/** The size of every transfer part but a transfer's last. */
export const SYNC_PART_BYTES = 4 * 1024 * 1024
/** A transfer's ID, as the guest checks it. */
export const TRANSFER_ID = /^[A-Za-z0-9_-]{1,64}$/u
/** A transfer's archive digest, as the guest checks it. */
export const TRANSFER_DIGEST = /^[0-9a-f]{64}$/u

/**
 * The mark ahead of a supervised run's sync frame on stderr, a record
 * separator first so no program's output starts with it.
 */
export const RUN_SYNC_MARK = new TextEncoder().encode('\x1emirage-sync ')
/** The most digits a frame's length has. */
export const FRAME_DIGITS = 9
/**
 * The most bytes a frame may carry: the guest fits its header line and the
 * archive and carry-back it inlines within 1 MiB.
 */
export const SYNC_FRAME_LIMIT = 1024 * 1024

/** Runs the program after it with its stderr joined to its stdout. */
export const JOINED_CHILD = ['/bin/sh', '-c', 'exec 2>&1; exec "$@"', 'sh']

/** The archive format revision the host's codec speaks. */
export const GUEST_MSYNC = 1

/**
 * Prints the path of the machine's `mirage-fuse` that speaks this host's
 * sync archives, Mirage's folder in its home first and then its PATH, and
 * the guest's home on the next line; prints nothing, and fails, without one.
 */
export const GUEST_FIND =
  'f=; for c in "${HOME:-/root}/.mirage/bin/mirage-fuse" ' +
  '"$(command -v mirage-fuse 2>/dev/null)"; do ' +
  'case "$("$c" sync --version 2>/dev/null)" in ' +
  `(*" msync ${String(GUEST_MSYNC)}") f=$c; break;; esac; done; ` +
  '[ -n "$f" ] && printf "%s\\n%s\\n" "$f" "${HOME:-/root}/.mirage/sync"'

/**
 * Writes its input as Mirage's `mirage-fuse` in the machine's home, whole
 * or not at all.
 */
export const GUEST_INSTALL =
  'd="${HOME:-/root}/.mirage/bin"; mkdir -p "$d" && cat >"$d/.mirage-fuse.$$" && ' +
  'chmod 755 "$d/.mirage-fuse.$$" && mv -f "$d/.mirage-fuse.$$" "$d/mirage-fuse"'
