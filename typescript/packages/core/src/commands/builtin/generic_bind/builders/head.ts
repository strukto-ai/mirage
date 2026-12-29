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

import { headerAggregate } from '../../aggregators.ts'
import { headGeneric, parseFlags } from '../../generic/head.ts'
import { mountsOf } from '../../utils/links.ts'
import { IOResult } from '../../../../io/types.ts'
import { revisionFor } from '../../../../observe/context.ts'
import { FileStat, FileType, type PathSpec } from '../../../../types.ts'
import type { CommandFn } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, dirAwareStat, resolveOrEmpty } from '../files.ts'

const head: CommandFn = async (_client, paths, _texts, ctx) => {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [null, parsed]
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  if (parsed.bytesMode === null && !parsed.zeroTerminated && parsed.lines > 0) {
    await files.readMany(resolved, { firstLines: parsed.lines })
  }
  const count = parsed.bytesMode
  const opening = dirAwareStat(files, ctx)
  // A renderer-only mount has no stored byte stream to seek in.
  const ranged = count !== null && count > 0 && files.answers('read') && files.answers('read_range')
  const versioned = ranged && files.answers('read_versioned_range')
  const mounts = versioned ? mountsOf(ctx) : undefined
  const snapshot = async (path: PathSpec, info: FileStat): Promise<FileStat> => {
    if (ctx.vfs === undefined) return info
    // A bounded cache may hold a different version than the listing.
    // Let one read serve that copy without pinning it to the listed ETag.
    if (mounts?.keepsBodies?.(path.virtual) && (await files.isWarm(path))) {
      return info.with({ size: null, fingerprint: null })
    }
    const [live] = await ctx.vfs.dispatch('stat', path, [], {
      fresh: true,
      reuse_probe: true,
      reuse_listing: true,
    })
    if (!(live instanceof FileStat)) return info.with({ size: null, fingerprint: null })
    if (live.fingerprint) files.versions.set(path.virtual, live.fingerprint)
    return live
  }
  // Each spelling must open successfully. Concurrent opens of the same
  // file then share the size and ETag used for all its range reads.
  const counts = new Map<string, number>()
  if (versioned && resolved.length > 1) {
    for (const { virtual } of resolved) counts.set(virtual, (counts.get(virtual) ?? 0) + 1)
  }
  const snapshots = new Map<string, Promise<FileStat>>()
  const stat = async (path: PathSpec): Promise<FileStat> => {
    const info = await opening(path)
    if (!versioned || info.type !== FileType.FILE || revisionFor(path.virtual) !== null) return info
    if ((counts.get(path.virtual) ?? 0) < 2) return snapshot(path, info)
    let pending = snapshots.get(path.virtual)
    if (pending === undefined) {
      pending = snapshot(path, info)
      snapshots.set(path.virtual, pending)
    }
    return pending
  }
  return headGeneric(
    parsed,
    resolved,
    ctx,
    stat,
    files.read,
    files.answers('first_lines') ? files.firstLines : undefined,
    ranged ? files.read : undefined,
  )
}

export const BUILDER: GenericCommand = {
  name: 'head',
  read: true,
  passThrough: true,
  givesBack: true,
  aggregate: headerAggregate,
  fn: head,
}
