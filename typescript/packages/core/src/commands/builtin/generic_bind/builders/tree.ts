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
  opensName,
  parseFlags,
  readsTypesOnly,
  treeGeneric,
  type TreeFlags,
} from '../../generic/tree.ts'
import { IOResult } from '../../../../io/types.ts'
import { listsLocally, pagedSubtrees, treeWalk } from '../../../../workspace/planner/walk.ts'
import { MetadataFields, type FileStat, type PathSpec } from '../../../../types.ts'
import type { CommandFn } from '../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, resolveOrEmpty } from '../files.ts'
import { linksOf, mountsOf } from '../../utils/links.ts'

function metadataFields(flags: TreeFlags): MetadataFields {
  // Even a plain tree prints symlink targets from the entry's extra data.
  let fields = MetadataFields.BASIC | MetadataFields.EXTRA
  if (flags.perms || flags.classify) fields |= MetadataFields.MODE
  if (flags.owner) fields |= MetadataFields.UID
  if (flags.group) fields |= MetadataFields.GID
  if (flags.sizes || flags.du || flags.si || flags.human || flags.sort === 'size')
    fields |= MetadataFields.SIZE
  if (flags.dates || flags.sort === 'mtime' || flags.sort === 'ctime')
    fields |= MetadataFields.MODIFIED
  if ((flags.dates && flags.changeTime) || flags.sort === 'ctime') fields |= MetadataFields.CTIME
  return fields
}

const tree: CommandFn = async (_client, paths, _texts, ctx) => {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [parsed.stdout, parsed]
  const files = commandFiles(ctx, paths, { metadataFields: metadataFields(parsed) })
  const resolved = await resolveOrEmpty(files, paths)
  const mounts = mountsOf(ctx)
  const whole = files.answers('read_tree') && parsed.maxDepth === null && !parsed.follow
  const local = resolved.some((path) => listsLocally(mounts, path))
  let readTree = files.readTree
  if (whole && !local && files.answers('walk_tree') && readsTypesOnly(parsed)) {
    readTree = pagedSubtrees(
      readTree,
      files.walkTree,
      (folder) => !opensName(parsed, folder.slice(folder.lastIndexOf('/') + 1)),
      linksOf(ctx),
      new Set(parsed.gitignore ? ['.gitignore'] : []),
    )
  }
  const reads = local ? null : listingReads(parsed, mounts, whole, readTree, files.signal)
  const [readdir, stat] = treeWalk<string[], FileStat>(
    readTree,
    files.readdir,
    (p: PathSpec): Promise<FileStat> => files.stat(p),
    whole,
    files.signal,
    undefined,
    undefined,
    reads ?? undefined,
  )
  return treeGeneric(parsed, resolved, ctx, readdir, stat, files.read, reads, files.statPath)
}

export const BUILDER: GenericCommand = {
  name: 'tree',
  facts: facts,
  fn: tree,
}
