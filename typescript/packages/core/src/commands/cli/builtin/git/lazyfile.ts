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

import type { Files } from '../../../../workspace/files.ts'
import type { PathSpec } from '../../../../types.ts'
import { PACK_BLOCK, PACK_BLOCKS } from './constants.ts'
import { readRange } from './io.ts'

/** A file read a block at a time, the last few blocks kept. */
export interface Blocks {
  readonly vfs: Files
  readonly path: PathSpec
  readonly kept: Map<number, Uint8Array>
}

/** Read `path` in blocks from here on. */
export function openBlocks(vfs: Files, path: PathSpec): Blocks {
  return { vfs, path, kept: new Map() }
}

/**
 * `length` bytes from `start`, out of whole blocks: the objects of a pack sit
 * side by side, so one read serves the many small ones a walk reaches in turn,
 * as git's mmap windows do. A read longer than a few blocks goes straight to
 * the file and keeps nothing; fewer bytes come back past the end.
 */
export async function readBlocks(
  blocks: Blocks,
  start: number,
  length: number,
): Promise<Uint8Array> {
  if (length > PACK_BLOCK * 4) return readRange(blocks.vfs, blocks.path, start, length)
  const out = new Uint8Array(length)
  let wrote = 0
  while (wrote < length) {
    const at = start + wrote
    const index = Math.floor(at / PACK_BLOCK)
    let block = blocks.kept.get(index)
    if (block === undefined) {
      block = await readRange(blocks.vfs, blocks.path, index * PACK_BLOCK, PACK_BLOCK)
      if (blocks.kept.size >= PACK_BLOCKS) {
        const oldest = blocks.kept.keys().next().value
        if (oldest !== undefined) blocks.kept.delete(oldest)
      }
    } else blocks.kept.delete(index)
    blocks.kept.set(index, block)
    const inside = at - index * PACK_BLOCK
    const piece = block.subarray(inside, inside + length - wrote)
    if (!piece.byteLength) break
    out.set(piece, wrote)
    wrote += piece.byteLength
  }
  return wrote === length ? out : out.subarray(0, wrote)
}
