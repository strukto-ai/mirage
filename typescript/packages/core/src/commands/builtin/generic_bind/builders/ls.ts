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
  facts,
  listingReads,
  listsName,
  lsGeneric,
  parseProgramFlags,
  readsTypesOnly,
  statNeeded,
} from '../../generic/ls.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { OutputStream } from '../../../../io/stream.ts'
import { getLogger } from '../../../../utils/log.ts'
import {
  listsLocally,
  pagedSubtrees,
  SiblingReads,
  treeWalk,
} from '../../../../workspace/planner/walk.ts'
import { MetadataFields, type FileStat, type PathSpec } from '../../../../types.ts'
import type { CommandFn, CommandFnResult } from '../../../config.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'
import { linksOf, mountsOf } from '../../utils/links.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.builders.ls')

const listing =
  (program: string): CommandFn =>
  async (_accessor, paths, _texts, ctx) => {
    const fl = new FlagView(ctx.flags, specOf('ls'))
    const flags = parseProgramFlags(fl, ctx.env ?? {}, program)
    const typesOnly = readsTypesOnly(flags)
    const files = commandFiles(ctx, paths, {
      metadataFields: typesOnly ? MetadataFields.BASIC : MetadataFields.ALL,
    })
    const resolved = await resolveOrEmpty(files, paths)
    const metadata = statNeeded(flags)
    // -d already stats each operand. Directory filters favor listing first.
    // Keep true stat batches and the fast path for plain file operands.
    const preferListing = flags.listDir || (!metadata && (flags.all || flags.ignore.length > 0))
    if (resolved.length > 1 && !(preferListing && files.answers('individual_stat_requests'))) {
      await files.readMany(resolved, { firstLines: 0 })
    }
    const whole = flags.recursive && files.answers('read_tree')
    const mounts = mountsOf(ctx)
    const local = resolved.some((path) => listsLocally(mounts, path))
    let reads: SiblingReads | null = null
    if (whole && mounts !== undefined && !local) {
      // An operand the batch above answered is no directory to list, and one
      // it failed is the listing's to report.
      const operands: PathSpec[] = []
      for (const path of resolved) {
        try {
          if ((await files.batchStat(path)) === null) operands.push(path)
        } catch (err) {
          if (!isFsError(err)) throw err
          logger.debug?.(`${path.virtual} is not listed: ${String(err)}`)
        }
      }
      reads = new SiblingReads(mounts.concurrentReads, {
        operands,
        whole: true,
        signal: files.signal,
      })
    } else if (!local) {
      reads = listingReads(flags, mounts, files.signal)
    }
    let readTree = metadata ? files.readTree : undefined
    if (
      readTree !== undefined &&
      whole &&
      !local &&
      files.answers('walk_tree') &&
      !(flags.all && flags.ignore.length === 0) &&
      typesOnly
    ) {
      readTree = pagedSubtrees(
        readTree,
        files.walkTree,
        (folder) => !listsName(flags, folder.slice(folder.lastIndexOf('/') + 1)),
        linksOf(ctx),
      )
    }
    const [readdir, stat] = treeWalk<string[], FileStat>(
      readTree,
      files.readdir,
      files.stat,
      whole,
      files.signal,
      undefined,
      undefined,
      reads ?? undefined,
    )
    let result: CommandFnResult
    try {
      result = await lsGeneric(
        resolved,
        ctx,
        readdir,
        stat,
        undefined,
        flags,
        program,
        files.batchStat,
      )
    } catch (error) {
      await reads?.close()
      throw error
    }
    const held = reads
    if (held === null || result === null) return result
    const [output, io] = result
    if (output === null || output instanceof Uint8Array) {
      await held.close()
      return result
    }
    return [new OutputStream(output[Symbol.asyncIterator](), () => held.close()), io]
  }

export const BUILDER: GenericCommand = {
  name: 'ls',
  facts: facts,
  fn: listing('ls'),
}

export const DIR_BUILDER: GenericCommand = {
  name: 'dir',
  facts: (fl, operands) => facts(fl, operands, 'dir'),
  fn: listing('dir'),
}

export const VDIR_BUILDER: GenericCommand = {
  name: 'vdir',
  facts: (fl, operands) => facts(fl, operands, 'vdir'),
  fn: listing('vdir'),
}
