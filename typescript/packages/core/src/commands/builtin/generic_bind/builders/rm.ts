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

import { FileType, Follow, LineFacts, type FileStat, type PathSpec } from '../../../../types.ts'
import { walk } from '../../generic/cp/walk.ts'
import { goneEntries, removeTree, rmWithoutOperands } from '../../generic/rm_cmd.ts'
import { formatOptionalRecords } from '../../utils/output.ts'
import { mountPoints, operandsIo } from '../../utils/operands.ts'
import { removalLines } from '../../utils/verbose.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { isSlashedLink, rmLinkRefusal } from '../../utils/slash_links.ts'
import {
  innerSuffix,
  isEnoent,
  isEnotdir,
  isFsError,
  strerrorOf,
  withInner,
} from '../../../../errors/fs.ts'
import { operandSpelling } from '../../../../errors/render.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { classify } from '../../../../errors/classify.ts'
import type { WalkDeclinedError } from '../../../../errors/types.ts'
import type { CommandFn } from '../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles } from '../files.ts'
import { dispatchOf, linksOf, mountsOf } from '../../utils/links.ts'
import { beforeFullWalk } from '../../utils/tree.ts'

const rm: CommandFn = async (_client, paths, _texts, ctx) => {
  const files = commandFiles(ctx, paths)
  const fl = new FlagView(ctx.flags, specOf('rm'))
  const recursive = fl.asBool('recursive')
  const dirFlag = fl.asBool('dir')
  const force = fl.asBool('force')
  const verbose = fl.asBool('verbose')
  if (paths.length === 0) return rmWithoutOperands(force)
  const resolved = await files.resolveGlob(paths)
  const lines: string[] = []
  const errors: string[] = []
  const links = linksOf(ctx) ?? null
  for (const p of resolved) {
    if (isSlashedLink(p, links)) {
      const refusal = await rmLinkRefusal(p, links, { recursive, force })
      if (refusal !== null) errors.push(refusal)
      continue
    }
    let isDir = false
    try {
      const st = await files.stat(p)
      isDir = st.type === FileType.DIRECTORY
    } catch (err) {
      if (!isFsError(err)) throw err
      // ENOTDIR is a component that is a plain file: the operand sits
      // under one, or carried a trailing slash that named one (`rm reg/`).
      // -f ignores it and ENOENT alone, as GNU rm 9.7 does; any other
      // failure is reported, -f or not. GNU rm reports the
      // operand and keeps removing the rest.
      if (force && (isEnoent(err) || isEnotdir(err))) continue
      errors.push(`rm: cannot remove '${p.rawPath}': ${strerrorOf(err)}`)
      continue
    }
    let entryLines: string[] = []
    try {
      if (isDir) {
        // rmR/rmdir are resolved lazily so object stores without a real
        // directory-remove op still unlink plain files (mirrors Python).
        if (recursive) {
          // The mount is asked before anything goes, as for cp -r: a removal
          // cut short would leave a tree that looks untouched.
          await beforeFullWalk(dispatchOf(ctx), p, 'rm', { directory: true })
          const listing = (dir: PathSpec): Promise<string[]> => files.readdir(dir)
          const probe = (spec: PathSpec): Promise<FileStat> => files.stat(spec)
          // -v names each entry before the tree goes in one call; a tree it
          // cannot list whole goes entry by entry, as does one on a mount
          // without rm_r, one the dispatcher declines for the caller's view,
          // and one holding a mount, whose covered keys one call would take
          // with it.
          const mounts = mountsOf(ctx)
          const nested = mountPoints(mounts, p.virtual)
          const unlisted: string[] = []
          let listed = verbose
            ? (await walk(listing, probe, p, 'rm', unlisted)).map(({ path, kind }) => ({
                path,
                isDir: kind === FileType.DIRECTORY,
              }))
            : []
          let declined =
            unlisted.length > 0 ||
            (mounts?.descendants(p.virtual).length ?? 0) > 0 ||
            !files.answers('rm_r')
          let partial = false
          if (!declined) {
            try {
              await files.rmR(p)
            } catch (err) {
              if ((err as Partial<WalkDeclinedError>).declined === true) declined = true
              else if (!isFsError(err)) throw err
              // One call that failed part-way took what it could, which -v
              // still names. An entry inside that is refused or busy goes on
              // entry by entry, so each one it could not take is named and the
              // rest still go; a refusal at the operand is that operand's
              // failure.
              else if (
                innerSuffix(p, err) !== '' &&
                ['EACCES', 'EPERM', 'EBUSY'].includes(classify(err) ?? '')
              )
                declined = partial = true
              else {
                for (const item of removalLines(await goneEntries(p, listed, probe), p)) {
                  lines.push(item)
                }
                throw err
              }
            }
          }
          let failures: [PathSpec, unknown][] = []
          if (declined) {
            const done = await removeTree(p, {
              readdir: listing,
              stat: probe,
              unlink: (spec) => files.unlink(spec),
              rmdir: (spec) => files.rmdir(spec),
              mounts,
              force,
            })
            failures = done.failures
            listed = partial ? await goneEntries(p, listed, probe) : done.removed
            for (const [entry, why] of failures) {
              errors.push(`rm: cannot remove '${entry.rawPath}': ${strerrorOf(why)}`)
            }
          }
          entryLines = verbose ? removalLines(listed, p) : []
          // A removal never crosses into a mount below, so it says so as
          // GNU's --one-file-system does.
          for (const root of nested)
            errors.push(
              `rm: skipping '${operandSpelling(root, p)}', since it's on a different device`,
            )
          if (failures.length > 0) {
            if (verbose) for (const item of entryLines) lines.push(item)
            continue
          }
        } else if (dirFlag) {
          if ((await files.readdir(p)).length > 0) {
            errors.push(`rm: cannot remove '${p.rawPath}': ${posixPhrase('ENOTEMPTY')}`)
            continue
          }
          await files.rmdir(p)
          entryLines = [`removed directory '${p.rawPath}'`]
        } else {
          errors.push(`rm: cannot remove '${p.rawPath}': ${posixPhrase('EISDIR')}`)
          continue
        }
      } else {
        await files.unlink(p)
        entryLines = [`removed '${p.rawPath}'`]
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      // GNU rm names the entry below the operand it could not remove
      // (the guard blames a read-only region by its anchor), and the
      // operand as typed for a refusal that names no path below it (a
      // store's refused key), and keeps removing the rest.
      errors.push(
        `rm: cannot remove '${withInner(p.rawPath, innerSuffix(p, err))}': ${strerrorOf(err)}`,
      )
      continue
    }
    if (verbose) for (const item of entryLines) lines.push(item)
  }
  return [formatOptionalRecords(lines), operandsIo(errors.map((line) => `${line}\n`).join(''))]
}

export const BUILDER: GenericCommand = {
  name: 'rm',
  facts: new LineFacts({ follows: Follow.NONE, subtree: true }),
  write: true,
  fn: rm,
}
