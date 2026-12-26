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

import type { BackendClient } from '../../api/base.ts'
import { FileStat, FileType, type PathSpec } from '../../../types.ts'
import { enoent } from '../../../errors/fs.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { perClient } from '../../hierarchy/bind.ts'
import type { ReadFn } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { makeStat as hierarchyStat, type StatHook } from '../../hierarchy/fs/stat.ts'
import { tableOf } from '../scope.ts'
import type { VectorTree } from '../types.ts'

function nameOf(spec: PathSpec): string {
  const last = rstripSlash(spec.virtual).split('/').pop()
  return last === undefined || last === '' ? '/' : last
}

/**
 * Build a store's stat: a group proves its table, a row its bytes.
 *
 * A row a listing names is answered by the mount from that listing, which
 * carries its rendered size; one no listing names is rendered here, so the
 * size is exact either way.
 */
export function makeStat<A extends BackendClient>(
  tree: VectorTree<A>,
  read: ReadFn<A>,
): (client: A, path: PathSpec) => Promise<FileStat> {
  async function tableGuard(client: A, match: ScopeMatch, virtual: string): Promise<void> {
    const table = tableOf(tree.pinned(client), match)
    if (!(await tree.tableExists(client, table))) throw enoent(virtual)
  }
  async function statRow(client: A, match: ScopeMatch, path: PathSpec): Promise<FileStat> {
    await tableGuard(client, match, path.virtual)
    return new FileStat({
      name: nameOf(path),
      size: (await read(client, path)).length,
      type: FileType.FILE,
      content: match.scope?.filetype ?? null,
    })
  }
  const overrides: Record<string, StatHook<A>> = {}
  for (const kind of Object.keys(tree.readers)) overrides[kind] = statRow
  const statFor = perClient((client: A) =>
    hierarchyStat(tree.detect(client), { guards: { group: tableGuard }, overrides }),
  )
  return (client, path) => statFor(client)(client, path)
}
