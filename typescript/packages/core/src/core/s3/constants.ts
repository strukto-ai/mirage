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

import type { ConditionSupport } from '../../cache/types.ts'

export const SCOPE_ERROR = 5000
export const CONDITION_LOST_CODES: ReadonlySet<string> = new Set([
  '412',
  'PreconditionFailed',
  '409',
  'ConditionalRequestConflict',
])
export const DENIED_CODES: ReadonlySet<string> = new Set(['403', 'AccessDenied'])

// How many objects a read-ahead fetches at once (`concurrentReads`), and so
// how many connections a mount's client keeps open: a bucket serves thousands
// of reads a second, and a walk over small objects waits on each one's round
// trip.
export const CONCURRENT_READS = 64

// A streamed read asks for its object a window at a time (`readStream`): the
// first is small, so a reader that stops early (`head`, `grep -q`) costs about
// what it read, and so is the second, which is all a pipe's writer opens once
// its reader left (it runs on through the pipe's room, about one window, and
// one pull past it). Each next one is WINDOW_GROWTH times larger up to
// LAST_WINDOW, so a whole read costs a few more requests and no more bytes.
// From PREFETCH_WINDOW on, the next window is asked for once half of the
// current one is read.
export const FIRST_WINDOW = 64 * 1024
export const WINDOW_GROWTH = 4
export const LAST_WINDOW = 8 * 1024 * 1024
export const PREFETCH_WINDOW = 1024 * 1024

// A streamed upload's parts start at PART_SIZE and double every
// PART_DOUBLING parts, so an upload under 8 GiB sends the parts it always
// did and S3's 10,000 parts reach past its 5 TiB object cap; the last
// doubling (4 GiB) stays under its 5 GiB part cap.
export const PART_SIZE = 8 * 1024 * 1024
export const PART_DOUBLING = 1024
export const MAX_PARTS = 10000

// The stores whose ETag is an object's MD5 for a single-part upload kept
// unencrypted, so md5sum can take it instead of reading the object.
export const MD5_ETAG_STORES: ReadonlySet<string> = new Set([
  's3',
  'r2',
  'gcs',
  'minio',
  'ceph',
  'digitalocean',
  'wasabi',
])

export const CONDITION_SUPPORT: ConditionSupport = {
  put: ['absent', 'match'],
  copy: ['absent', 'match'],
  delete: ['match'],
}
export const CUSTOM_CONDITION_SUPPORT: ConditionSupport = { put: ['absent', 'match'] }

export const AWS_DOMAINS: readonly string[] = ['amazonaws.com', 'amazonaws.com.cn']

// An S3 error code safe to log: a short token, not free text that could hold
// a URL or a credential.
export const ERROR_CODE = /^[A-Za-z0-9][A-Za-z0-9.]{0,63}$/

// Most requests a batch read sends at once: 16 line windows reserve a quarter
// of the batch's byte budget.
export const BATCH_READS = 16
