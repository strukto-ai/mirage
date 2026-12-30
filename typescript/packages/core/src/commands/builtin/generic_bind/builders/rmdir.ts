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

import { missingOperandError } from '../../../spec/usage.ts'
import type { LinkView } from '../../../../view/types.ts'
import { FileType, Follow, LineFacts, PathSpec } from '../../../../types.ts'
import { fsStrerror, isFsError } from '../../../../errors/fs.ts'
import { respelled } from '../../../../utils/key_prefix.ts'
import { resolvePath } from '../../../../utils/path.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { formatOptionalRecords } from '../../utils/output.ts'
import { operandsIo } from '../../utils/operands.ts'
import { linkLocation, linksOf, mountRoot, mountsOf } from '../../utils/links.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { CommandFn } from '../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles } from '../files.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { getLogger } from '../../../../utils/log.ts'
import { CycleError } from '../../../../utils/errors.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.builders.rmdir')

// `virtual` with its parent resolved through the namespace's links: rmdir(2)
// follows every component but the last, which stays as named, so a link
// there is refused rather than followed. Mirrors Python's followed_parent.
function followedParent(virtual: string, links: LinkView | null): string {
  if (links === null) return virtual
  try {
    return linkLocation(links, virtual)
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    logger.debug?.(`rmdir: following ${virtual} failed: ${String(err)}`)
    return virtual
  }
}

// The directories -p removes after `path`, as GNU cuts them from the
// operand as typed, each with its spelling. null stands for the mount root,
// which is a mount point and is never removed: `root` is the prefix of the
// mount the command runs on, without its trailing slash (`mountRoot`). Each
// is reached through the links in its parent, as GNU's rmdir(2) is: `rmdir
// -p link/nested/leaf` removes the directory `link/nested` names. Mirrors
// Python's ancestors.
export function ancestors(
  path: PathSpec,
  cwd: string,
  root: string,
  links: LinkView | null = null,
): [PathSpec | null, string][] {
  let typed = rstripSlash(path.rawPath) || '/'
  const chain: [PathSpec | null, string][] = []
  while (typed.includes('/')) {
    let cut = typed.lastIndexOf('/')
    while (cut > 0 && typed[cut] === '/') cut -= 1
    typed = typed.slice(0, cut + 1)
    const literal = rstripSlash(resolvePath(typed, cwd))
    if (!literal.startsWith(`${root}/`)) {
      chain.push([null, typed])
      break
    }
    // A parent linked onto another mount is out of this mount's reach, so
    // the name is tried here as typed.
    const followed = followedParent(literal, links)
    const virtual = followed.startsWith(`${root}/`) ? followed : literal
    chain.push([respelled(PathSpec.fromStrPath(virtual), typed), typed])
  }
  return chain
}

const rmdir: CommandFn = async (_client, paths, _texts, ctx) => {
  const files = commandFiles(ctx, paths)
  if (paths.length === 0) throw missingOperandError('rmdir', null)
  const resolved = await files.resolveGlob(paths)
  const fl = new FlagView(ctx.flags, specOf('rmdir'))
  const verbose = fl.asBool('verbose')
  const ignore = fl.asBool('ignore_fail_on_non_empty')
  const lines: string[] = []
  const errors: string[] = []
  const links = linksOf(ctx) ?? null
  const mounts = mountsOf(ctx) ?? null
  const remove = async (p: PathSpec): Promise<string | null> => {
    // rmdir(2) refuses a final `.` with EINVAL, where the simplified path
    // would remove the directory itself, and a final `..` as not empty, once
    // what is in front of the dot resolved.
    const last = p.rawPath.replace(/\/+$/, '').split('/').pop()
    if (last === '.' || last === '..') {
      try {
        await files.stat(p)
      } catch (exc) {
        if (!isFsError(exc)) throw exc
        return fsStrerror(exc) ?? String(exc)
      }
      return posixPhrase(last === '.' ? 'EINVAL' : 'ENOTEMPTY')
    }
    // rmdir(2) never follows, so a link operand never reaches the
    // directory it points at. GNU words the two spellings apart: a bare
    // link is the plain ENOTDIR, while one typed with a trailing slash
    // gets rmdir's own "Symbolic link not followed", since the slash
    // asked for a directory the call refuses to resolve. No backend can
    // see a link, so the name plane answers.
    if (links !== null && links.statAt(p.virtual) !== null) {
      return p.rawPath.endsWith('/') ? 'Symbolic link not followed' : posixPhrase('ENOTDIR')
    }
    let isDir = false
    try {
      const st = await files.stat(p)
      isDir = st.type === FileType.DIRECTORY
    } catch (exc) {
      if (!isFsError(exc)) throw exc
      return fsStrerror(exc) ?? String(exc)
    }
    if (!isDir) return posixPhrase('ENOTDIR')
    // A mount point is busy whatever it holds, as rmdir(2) says it.
    if (mounts?.isRoot(p.virtual) === true) return posixPhrase('EBUSY')
    if ((await files.readdir(p)).length > 0) return posixPhrase('ENOTEMPTY')
    try {
      await files.rmdir(p)
    } catch (exc) {
      // The listing above showed the session an empty directory, but
      // the dispatcher may still refuse not-empty: the hidden-remnant guard
      // re-raises the backend's refusal when its cascade cannot
      // finish (a mode-protected remnant, a visible entry appearing
      // mid-walk). A read-only region refuses here too. GNU's voice, not
      // the raw error.
      const code = (exc as { code?: string }).code
      const detail =
        code === 'ENOTEMPTY' || code === 'EEXIST' ? posixPhrase('ENOTEMPTY') : fsStrerror(exc)
      if (detail === null) throw exc
      return detail
    }
    return null
  }
  for (const p of resolved) {
    if (verbose) lines.push(`rmdir: removing directory, '${p.rawPath}'`)
    const reason = await remove(p)
    if (reason !== null) {
      if (!(ignore && reason === posixPhrase('ENOTEMPTY'))) {
        errors.push(`rmdir: failed to remove '${p.rawPath}': ${reason}`)
      }
      continue
    }
    if (!fl.asBool('parents')) continue
    for (const [ancestor, typed] of ancestors(p, ctx.cwd.virtual, mountRoot(ctx), links)) {
      if (verbose) lines.push(`rmdir: removing directory, '${typed}'`)
      // The walk up meets the mount root, which rmdir(2) answers with EBUSY.
      // An ancestor already gone held the entry just removed, so it was a
      // keyed store's implicit prefix that vanished with its last key: it
      // counts as removed.
      const failed = ancestor === null ? posixPhrase('EBUSY') : await remove(ancestor)
      if (failed === null || failed === posixPhrase('ENOENT')) continue
      if (!(ignore && failed === posixPhrase('ENOTEMPTY'))) {
        const what = failed === posixPhrase('ENOTDIR') ? '' : 'directory '
        errors.push(`rmdir: failed to remove ${what}'${typed}': ${failed}`)
      }
      break
    }
  }
  return [formatOptionalRecords(lines), operandsIo(errors.map((line) => `${line}\n`).join(''))]
}

export const BUILDER: GenericCommand = {
  name: 'rmdir',
  facts: new LineFacts({ follows: Follow.NONE, subtree: true }),
  write: true,
  fn: rmdir,
}
