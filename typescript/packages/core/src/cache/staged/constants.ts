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

// The bytes every unit of a workspace may hold at once, past which a write
// to a staged mount fails with EDQUOT: `staged_limit` in the `cache:` block
// overrides it.
export const STAGED_LIMIT = '64MB'

// Where a landing keeps a file's bytes in a cache that outlives the process,
// so a restart after a crash can finish writing it; the landing's id and the
// file's place in it follow.
export const KEPT_KEY = 'staged:'

// How long, in seconds, kept bytes outlive a landing that no restart
// finished.
export const KEPT_TTL = 7 * 24 * 3600
