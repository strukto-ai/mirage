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

import { openStreamSync } from '../../rs/stream.ts'
import { byteView, decodeText } from '../../shell/bytes.ts'

/**
 * What `file` says of a regular file from its first bytes (`header`, as many
 * as FILE_HEADER_BYTES): its description, or under `mime` its MIME type and
 * charset. `size` is the file's length when known and `tail` its last bytes,
 * for a file longer than `header`. Mirrors Python's describe_file.
 */
export function describeFile(
  header: Uint8Array,
  size: number | null,
  tail: Uint8Array | null,
  mime: boolean,
): string {
  const stream = openStreamSync('file', {
    mime,
    size,
    tail: tail === null ? null : byteView(tail),
  })
  try {
    stream.feed(header)
    return decodeText(stream.finish())
  } finally {
    stream.close()
  }
}

export function formatFileResult(
  pathOriginal: string,
  // An answer known without reading the file: a directory, `empty`, or a
  // ready description such as a link's, which passes through as-is.
  result: string,
  brief: boolean,
  mime: boolean,
): string {
  const key = result
  let desc = key
  if (mime) {
    const stream = openStreamSync('file', { kind: byteView(key), mime: true })
    try {
      desc = decodeText(stream.finish())
    } finally {
      stream.close()
    }
  }
  return brief ? desc : `${pathOriginal}: ${desc}`
}
