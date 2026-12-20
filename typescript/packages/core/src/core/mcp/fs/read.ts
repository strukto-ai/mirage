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

import type { ReadResourceResult } from '@modelcontextprotocol/client'
import { answered, type MCPAccessor } from '../../../accessor/mcp.ts'
import { eisdir, enoent } from '../../../errors/fs.ts'
import type { PathSpec } from '../../../types.ts'
import { decodeBase64 } from '../../../utils/base64.ts'
import { getLogger } from '../../../utils/log.ts'
import { uriOf } from '../names.ts'
import { partsOf } from './readdir.ts'

const logger = getLogger('mirage.core.mcp.fs.read')

function bytesOf(contents: ReadResourceResult['contents'][number]): Uint8Array {
  if ('text' in contents) return new TextEncoder().encode(contents.text)
  try {
    return decodeBase64(contents.blob)
  } catch (error) {
    logger.debug?.(`a resource blob is not base64; read as its text: ${String(error)}`)
    return new TextEncoder().encode(contents.blob)
  }
}

/**
 * A resource's bytes, read by the URI its path names: a text as UTF-8, a
 * blob decoded, several contents one after another. Throws EISDIR for the
 * root or a top directory, ENOENT when the path names no URI or the server
 * answers that it has no such resource.
 */
export async function read(
  accessor: MCPAccessor,
  path: PathSpec,
  base: readonly string[] = [],
): Promise<Uint8Array> {
  const parts = partsOf(path, base)
  if (parts.length < 2) throw eisdir(path)
  const uri = uriOf(parts)
  if (uri === null) throw enoent(path)
  let result: ReadResourceResult
  try {
    result = await accessor.readResource(uri)
  } catch (error) {
    if (!(await answered(error))) throw error
    logger.debug?.(`the server has no resource ${uri}: ${String(error)}`)
    throw enoent(path)
  }
  const chunks = result.contents.map(bytesOf)
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}
