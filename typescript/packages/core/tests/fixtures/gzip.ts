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

import { materialize } from '../../src/io/types.ts'
import { yieldBytes } from '../../src/io/stream.ts'
import { gzipCompressStream, gunzipStream } from '../../src/utils/compress.ts'

/** Encode one member through the shared codec. */
export async function gzip(
  bytes: Uint8Array,
  name = '',
  level: number | null = null,
): Promise<Uint8Array> {
  return materialize(gzipCompressStream(yieldBytes(bytes), level, name))
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return materialize(gunzipStream(yieldBytes(bytes)))
}
