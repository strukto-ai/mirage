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

import { FlagView } from '../../../spec/flag_view.ts'
import { specOf } from '../../../spec/builtins.ts'
import { folderTest, TreeCursor, walkFind } from '../../../../core/generic/find.ts'
import { treeHas, treeMetadataFields } from '../../../../core/generic/find_eval.ts'
import { facts, findGeneric, streams } from '../../generic/find.ts'
import { landingRoot, linksOf, mountsOf } from '../../utils/links.ts'
import {
  FirstRead,
  listsLocally,
  SiblingReads,
  treeWalk,
  WalkBudget,
} from '../../../../workspace/planner/walk.ts'
import { WALK_ROWS } from '../../../../workspace/planner/constants.ts'
import { FileType, MetadataFields, type FileStat, type PathSpec } from '../../../../types.ts'
import type { CommandFn, CommandFnResult, Context } from '../../../types.ts'
import { type GenericCommand } from '../adapter.ts'
import { type CommandFiles, commandFiles, resolveOrEmpty } from '../files.ts'
import { isEacces, isEnoent, isEnotdir } from '../../../../errors/fs.ts'
import { getLogger } from '../../../../utils/log.ts'
import { norm, resolvePath } from '../../../../utils/path.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.builders.find')

function metadataFields(ctx: Context, texts: string[]): MetadataFields {
  const expr = ctx.find
  if (expr === undefined) {
    return texts.length || Object.keys(ctx.flags).length ? MetadataFields.ALL : MetadataFields.BASIC
  }
  if (expr.actions.length) return MetadataFields.ALL
  let fields = treeMetadataFields(expr.tree)
  // Flat bounds can be applied outside the predicate tree.
  if (expr.usesEmpty || expr.minSize !== null || expr.maxSize !== null)
    fields |= MetadataFields.SIZE
  if (expr.mtimeMin !== null || expr.mtimeMax !== null || expr.newer.length)
    fields |= MetadataFields.MODIFIED
  return fields
}

const find: CommandFn = async (_client, paths, texts, ctx) => {
  const files = commandFiles(ctx, paths, { metadataFields: metadataFields(ctx, texts) })
  return findWalk(files, await resolveOrEmpty(files, paths), texts, ctx)
}

export const BUILDER: GenericCommand = {
  name: 'find',
  facts: facts,
  fn: find,
}

/**
 * Walk readdir/stat for find. An unbounded walk can use a whole `readTree`
 * answer. A depth-bounded walk reads only the levels it enters. A walk whose
 * expression a listing's rows answer (`streams`) takes the mount's `walkTree`
 * where no link stands below the start point. A capped walk with room for
 * more than one subtree buffer can use the stream to build each folder's
 * listing before charging the walk budget.
 */
export function findWalk(
  files: CommandFiles,
  resolved: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const flags = new FlagView(ctx.flags, specOf('find'))
  const bounded = flags.asBool('xdev') || flags.asBool('mount')
  // The last of -H, -L and -P decides, as in GNU; only -L follows the links
  // the walk meets, and -follow is -L wherever it is.
  const followMode = flags.typedOrder('H', 'L', 'P').at(-1)
  const follow = followMode === 'L' || flags.asBool('follow')
  const loops: [string, string][] = []
  const mounts = mountsOf(ctx)
  const links = linksOf(ctx) ?? null
  // The walk classifies entries through stat (see walkFind). A directory the guarded readdir
  // refuses, and an entry whose stat fails, are collected here and
  // reported by the generic per start point.
  const closed: string[] = []
  const unstatted = new Map<string, unknown>()
  const stopped: string[] = []
  // The entry a -quit was reached on, which ends the line.
  const quit: string[] = []
  // The actions each row reached, taken as the generic records the row.
  const reached = new Map<string, readonly number[]>()
  return findGeneric(
    resolved,
    texts,
    ctx,
    async function* (root, options, start, reads) {
      // A walk that prunes reads a level at a time, listing each folder it
      // enters: a whole or streamed subtree read would list the folders it
      // prunes, which it never opens (a `-prune` under `-depth` prunes nothing).
      const prunes = treeHas(options.tree, ['prune']) && options.depthFirst !== true
      const whole = files.answers('read_tree') && options.maxDepth == null && !prunes
      const depthBound = options.maxDepth ?? 0
      const advisesDepth =
        reads?.width !== undefined &&
        !prunes &&
        followMode !== 'H' &&
        Number.isSafeInteger(depthBound) &&
        depthBound > 1 &&
        resolvePath(root.rawPath, ctx.cwd.virtual) === norm(root.virtual)
      const home = bounded && mounts !== undefined ? landingRoot(mounts, links, root.virtual) : null
      const budget = new WalkBudget(root, mounts ?? null)
      const bound = budget.listingLimit(root.virtual)
      let batches: Awaited<ReturnType<CommandFiles['walkTree']>> = null
      if (
        !prunes &&
        streams(options, follow, bounded) &&
        files.answers('walk_tree') &&
        start?.type === FileType.DIRECTORY &&
        (links === null || links.subtree(root.virtual).length === 0) &&
        (bound === null || (bound > WALK_ROWS + 1 && !treeHas(options.tree, ['quit'])))
      ) {
        try {
          if (((await reads?.ahead(files.readTree, root, bound ?? undefined)) ?? null) === null)
            batches = await files.walkTree(root, bound ?? undefined)
        } catch (err) {
          if (!isEnoent(err) && !isEnotdir(err) && !isEacces(err)) throw err
          // Listed folder by folder instead, where the failure is named for
          // the directory it meets.
          logger.debug?.(`find: no streamed walk of ${root.virtual}: ${String(err)}`)
        }
      }
      const cursor = batches === null ? null : new TreeCursor(root.virtual, batches, files.signal)
      const capped = cursor !== null && bound !== null
      const [readdir, stat] = treeWalk<string[], FileStat>(
        files.readTree,
        files.readdir,
        files.stat,
        whole && !capped,
        files.signal,
        undefined,
        undefined,
        capped ? undefined : reads,
      )
      try {
        yield* walkFind(
          root,
          {
            unreadable: closed,
            unstatted,
            readdir: capped ? cursor.levels(readdir, WALK_ROWS) : readdir,
            ...(home !== null && mounts !== undefined
              ? { enters: (virtual: string) => landingRoot(mounts, links, virtual) === home }
              : {}),
            stat: cursor === null ? stat : cursor.stat(stat),
            follow: follow ? links : null,
            links,
            stopped: quit,
            reached,
            loops,
            listing: (read, p, depth) =>
              budget.listing(read, p, advisesDepth ? depthBound - depth : undefined),
            root: start,
            ...(cursor === null || bound !== null
              ? {}
              : { walked: (directory: string) => cursor.children(directory) }),
          },
          options,
        )
      } finally {
        await cursor?.close()
      }
      for (const item of budget.stopped) stopped.push(item)
    },
    () => closed.splice(0),
    () => {
      const failed = [...unstatted]
      unstatted.clear()
      return failed
    },
    files.stat,
    () => loops.splice(0),
    () => stopped.splice(0),
    () => quit.length > 0,
    (key) => {
      const places = reached.get(key)
      reached.delete(key)
      return places
    },
    (options, targets) => {
      const prunes = treeHas(options.tree, ['prune']) && options.depthFirst !== true
      const subtrees = files.answers('read_tree') && options.maxDepth == null && !prunes
      const opens = prunes ? folderTest(targets, options) : null
      // A walk that knows which folders it opens as it lists them can list
      // several at once. Every action waits for the walk to end but -quit,
      // which ends it.
      const listsAhead =
        !treeHas(options.tree, ['quit']) &&
        (subtrees ||
          !(
            bounded ||
            follow ||
            (prunes && opens === null) ||
            (options.maxDepth != null && treeHas(options.tree, ['empty']))
          ))
      const local = targets.some((root) => listsLocally(mounts, root))
      // A streamed walk, which a reader can end early, is not read ahead of.
      const streamed = !prunes && streams(options, follow, bounded) && files.answers('walk_tree')
      return new SiblingReads(
        listsAhead && (options.maxDepth != null || !local) ? mounts?.concurrentReads : undefined,
        {
          maxDepth: options.maxDepth ?? null,
          enters: opens,
          whole: subtrees,
          first:
            local || streamed
              ? null
              : new FirstRead(files.readTree, mounts, {
                  whole: subtrees,
                  depth: prunes ? undefined : (options.maxDepth ?? undefined),
                  budgeted: true,
                  signal: files.signal,
                }),
          signal: files.signal,
        },
      )
    },
    files.statPath,
  )
}
