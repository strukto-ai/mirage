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

import type { DifyAccessor } from '../../../accessor/dify.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import { sliceStream } from '../../../io/stream.ts'
import { materialize } from '../../../io/types.ts'
import { fileEntry } from '../../hierarchy/probe.ts'
import { joinLines } from '../../slug_tree/fs/read.ts'
import { scalarString } from '../../slug_tree/rows.ts'
import { iterSegmentPages } from '../client.ts'

export function segmentText(segment: Record<string, unknown>): string {
  return scalarString(segment.content) ?? ''
}

/**
 * Read a document, optionally only a byte range of it.
 *
 * Offsets count rendered UTF-8 bytes, including segment separators.
 * Pull pages only through the end of the requested window.
 *
 * Args:
 *   accessor: Dify accessor.
 *   path: the path to read.
 *   entry: what is at the path.
 *   options: `{offset, size}`, the byte window, or absent for the whole file.
 */
export async function read(
  accessor: DifyAccessor,
  path: PathSpec,
  entry: FileStat | null = null,
  options?: { offset?: number; size?: number },
): Promise<Uint8Array> {
  if (options?.size === 0) {
    fileEntry(path, entry)
    return new Uint8Array()
  }
  return materialize(sliceStream(readStream(accessor, path, entry), options?.offset, options?.size))
}

export async function* readStream(
  accessor: DifyAccessor,
  path: PathSpec,
  entry: FileStat | null = null,
): AsyncIterable<Uint8Array> {
  const found = fileEntry(path, entry)
  yield* joinLines(segmentTexts(accessor, String(found.extra.document_id)))
}

async function* segmentTexts(accessor: DifyAccessor, documentId: string): AsyncIterable<string> {
  for await (const page of iterSegmentPages(accessor, documentId)) {
    for (const segment of page) yield segmentText(segment)
  }
}
