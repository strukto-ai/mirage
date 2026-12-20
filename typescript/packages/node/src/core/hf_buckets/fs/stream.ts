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

import { recordStream } from '@struktoai/mirage-core/observe/context'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { eisdir, enoent } from '@struktoai/mirage-core/errors/fs'
import { stripSlash } from '@struktoai/mirage-core/utils/slash'
import type { HfBucketsAccessor } from '../../../accessor/hf_buckets.ts'
import { hubStream } from '@struktoai/mirage-core/core/hf_hub/client'
import { REFUSED_STATUSES } from '@struktoai/mirage-core/core/hf_hub/constants'
import { asRefusal } from '@struktoai/mirage-core/core/hf_hub/lookup'
import { readToken, resolveUrl } from '../hub.ts'
import { isMissing } from './read.ts'

/** Stream a bucket file from the Hub, stamped with its ETag. */
export async function* readStream(
  accessor: HfBucketsAccessor,
  path: PathSpec,
): AsyncIterable<Uint8Array> {
  const rel = path.mountPath
  if (stripSlash(rel) === '') throw eisdir(path)
  const rec = recordStream('read', path.virtual, accessor.vfsName)
  const stamp = (headers: Record<string, string>): void => {
    if (rec !== null) rec.fingerprint = readToken(headers.etag ?? '')
  }
  try {
    const url = resolveUrl(accessor, rel)
    for await (const chunk of hubStream(accessor.account, url, stamp)) {
      if (rec !== null) rec.bytes += chunk.byteLength
      yield chunk
    }
  } catch (err) {
    if (isMissing(err)) throw enoent(path)
    throw asRefusal(path, err, REFUSED_STATUSES)
  }

  if (rec !== null) rec.complete = true
}
