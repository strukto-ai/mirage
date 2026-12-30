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

export const NAME_LIMIT = 200

export const TRACER_NAME = 'mirage.observe'

/**
 * Set to `false` or `0` to keep what calls touched out of spans: no output on
 * `shell`, no `vfs.<call>` spans. Named after OpenTelemetry's
 * `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`.
 */
export const TRACE_CONTENT_ENV = 'MIRAGE_TRACE_CAPTURE_CONTENT'

/**
 * How many bytes of each of a line's stdout and stderr its `shell` span
 * keeps: TRACE_CONTENT_MAX_BYTES unless this sets a positive whole number.
 * Named after Langfuse's `LANGFUSE_MAX_EVENT_SIZE_BYTES`.
 */
export const TRACE_CONTENT_MAX_BYTES_ENV = 'MIRAGE_TRACE_CONTENT_MAX_BYTES'

/**
 * 16 KiB a stream: both stay within half of the 64 KB a Cloudflare
 * Workers span holds for all its attributes, and any backend's field.
 */
export const TRACE_CONTENT_MAX_BYTES = 16 * 1024

// The most a workspace's RAM recorder holds. Past it the oldest lines go
// first, down to three quarters of it, so trimming stays rare however fast
// lines arrive: 8 MiB keeps thousands of lines with their calls.
export const RAM_LOG_BYTES = 8 * 1024 * 1024

// The most records a workspace's op log holds of those no snapshot
// reads. Past it the oldest go first, down to three quarters of it: a few
// megabytes, however many files a long-lived workspace reads.
export const OP_LOG_RECORDS = 16 * 1024

// What a log entry records: a file op, a line, a line's result, and a session's
// history cleared or deleted. A result keeps this much stdout.
export const EVENT_VFS = 'vfs'
export const EVENT_COMMAND = 'command'
export const EVENT_RESULT = 'result'
export const EVENT_CLEAR = 'clear'
export const EVENT_DELETE = 'delete'
export const STDOUT_TRUNCATE = 4096

// Ops whose record carries a token describing the bytes it moved, split
// by direction: the file cache stores bytes from either `IOResult.reads`
// or `IOResult.writes` and must ask about the side it took, since one
// line can carry both for a path.
//
// `create` and `truncate` stamp a token on their own record too, but
// neither ever hands bytes to the cache: no command builder can ask for
// a create (`Operation` has no member for it) and truncate's command
// returns an empty IOResult, so no created or truncated path is ever
// listed in `IOResult.cache`. A script runtime can still issue either
// through `RuntimeFiles`, and those ops bubble into the enclosing line's
// records, which is exactly why admitting them here could only pair one
// op's token with another op's bytes.
// 'append' is absent because no object store implements it and the
// backends that record one stamp no token.
// `truncate` would also need its record's `bytes` corrected before it
// could join: it reports 0 while its token describes `length` bytes, so
// the size check in the dispatcher's `keepWritten` would refuse every one.
export const READ_FINGERPRINT_OPS: ReadonlySet<string> = new Set(['read'])
export const WRITE_FINGERPRINT_OPS: ReadonlySet<string> = new Set(['write'])

// What snapshot drift capture asks instead, and it is a different question
// from the cache's, so these are deliberately not the two sets above.
// `STAMP_FINGERPRINT_OPS` is a superset: capture reads the record, not the
// bytes, so it has none of the pairing problem that narrowed
// `WRITE_FINGERPRINT_OPS` to one member. The three overlap on purpose -- a
// write both describes and changes, and whether it carries a token is what
// tells capture which.
//
// All three hold the op names a `record()` call spells, not the op-table
// slots: the recursive delete is the `rm_recursive` slot but records as
// 'rm_r', the rename op records as 'rename' or 'rename_prefix'
// depending on which of its two paths ran, and a copy of a whole folder in
// one request as 'copy_prefix'.
export const STAMP_FINGERPRINT_OPS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'create',
  'truncate',
])
export const CONTENT_CHANGING_OPS: ReadonlySet<string> = new Set([
  'write',
  'create',
  'truncate',
  'append',
  'pwrite',
])
export const RETRACT_FINGERPRINT_OPS: ReadonlySet<string> = new Set([
  'unlink',
  'rm_r',
  'rmdir',
  'rename',
  'rename_prefix',
  'copy',
  'copy_prefix',
])
// The subset that leaves no file at the path: the session saw it gone.
export const REMOVAL_OPS: ReadonlySet<string> = new Set(['unlink', 'rm_r', 'rmdir'])

// The subset that moved a whole prefix, and so takes every pin beneath
// it. Membership is what the op *did*, never what it could have done:
// rename has two code paths and only one of them is a prefix walk, so it
// spells them with two names. A point op must not take a subtree: it
// touched one key, and on a keyed store the keys beneath its path are
// objects of their own.
export const SUBTREE_RETRACT_OPS: ReadonlySet<string> = new Set([
  'rm_r',
  'rename_prefix',
  'copy_prefix',
])
