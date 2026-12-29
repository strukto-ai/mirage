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

import {
  checksumGeneric,
  parseCksum,
  parseFlags,
  parseSum,
  type ChecksumFlags,
} from '../../generic/checksum.ts'
import { IOResult } from '../../../../io/types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStat, dirAwareStream, resolveOrEmpty } from '../files.ts'

import type { FlagValue } from '../../../spec/types.ts'

const NAMES = [
  'b2sum',
  'cksum',
  'md5sum',
  'sha1sum',
  'sha224sum',
  'sha256sum',
  'sha384sum',
  'sha512sum',
  'sum',
]

function parser(command: string): (bag: Record<string, FlagValue>) => ChecksumFlags | IOResult {
  if (command === 'cksum') return parseCksum
  if (command === 'sum') return parseSum
  return (bag) => parseFlags(bag, command)
}

function checksum(command: string): CommandFn {
  return async (_client, paths, _texts, ctx) => {
    const parsed = parser(command)(ctx.flags)
    if (parsed instanceof IOResult) return [null, parsed]
    const files = commandFiles(ctx, paths, { consumeAll: !parsed.check })
    const resolved = await resolveOrEmpty(files, paths)
    if (!files.answers('checksum')) await files.readMany(resolved)
    return checksumGeneric(
      parsed,
      resolved,
      ctx,
      dirAwareStat(files, ctx),
      dirAwareStream(files, ctx),
      files.answers('checksum') ? files.checksum : undefined,
      files.read,
      files.readsWindow,
    )
  }
}

export const BUILDERS: readonly GenericCommand[] = NAMES.map((name) => ({
  name,
  read: true,
  fn: checksum(name),
}))
