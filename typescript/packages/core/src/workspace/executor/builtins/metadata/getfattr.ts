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

import { readdirOp } from '../../../../commands/builtin/generic/crossmount/utils.ts'
import { dispatchedReadTree, treeWalk, WalkBudget } from '../../../planner/walk.ts'
import { depthFirst } from '../../../../commands/builtin/utils/tree.ts'
import { specOf } from '../../../../commands/spec/builtins.ts'
import { FlagView } from '../../../../commands/spec/flag_view.ts'
import { parseCommand, parseToKwargs } from '../../../../commands/spec/parser.ts'
import type { RedirectResult } from '../../../../context/types.ts'
import { callerSignal } from '../../../../context/session_context.ts'
import { classify } from '../../../../errors/index.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { FileStat, FileType, PathSpec, wordText } from '../../../../types.ts'
import { encodeBase64 } from '../../../../stdlib/base64.ts'
import { rstripSlash } from '../../../../stdlib/str.ts'
import type { NamespaceLinks } from '../../../../view/types.ts'
import type { Namespace } from '../../../mount/namespace/namespace.ts'
import type { SessionState } from '../../../session/session.ts'
import { result } from '../shared.ts'
import { attrError, attrOperands, attrUsageRefusal, GETFATTR_USAGE } from './xattr.ts'
import type { WalkCall } from '../../../planner/types.ts'
import type { Nested } from '../../../../commands/builtin/utils/types.ts'
import { toHex } from '../../../../stdlib/bytes.ts'

const ENCODINGS = new Set(['text', 'hex', 'base64'])
const DEFAULT_MATCH = '^user\\.'

/**
 * One value the way getfattr prints it after `name=`. With no `-e` the
 * value is text when at most one byte in eight is unprintable (a
 * trailing NUL not counted) and base64 otherwise. Text escapes NUL,
 * newline and carriage return as octal and `"` and `\` with a backslash,
 * and passes every other byte through raw; a trailing NUL is dropped.
 * Mirrors Python's `encode_value`.
 */
export function encodeValue(value: Uint8Array, encoding: string | null): Uint8Array {
  const body = value.at(-1) === 0 ? value.subarray(0, -1) : value
  let chosen = encoding
  if (chosen === null) {
    const unprintable = body.filter((b) => b < 0x20 || b > 0x7e).length
    chosen = body.length >= unprintable * 8 ? 'text' : 'base64'
  }
  if (chosen === 'hex') {
    return encodeText('0x' + toHex(value))
  }
  if (chosen === 'base64') return encodeText('0s' + encodeBase64(value))
  const out: number[] = [0x22]
  for (const b of body) {
    if (b === 0 || b === 0x0a || b === 0x0d)
      for (const item of encodeText('\\' + b.toString(8).padStart(3, '0'))) out.push(item)
    else if (b === 0x22 || b === 0x5c) out.push(0x5c, b)
    else out.push(b)
  }
  out.push(0x22)
  return Uint8Array.from(out)
}

/**
 * A subtree in pre-order, the way nftw hands it to getfattr -R. Every
 * entry is reported, links included. A link to a directory is descended
 * only when `deref` says so: for every entry under `-L`, and for an
 * operand itself unless `-P`, but never one the walk is `inside`, the loop it
 * would repeat. Under `--one-file-system` a mount nested below is neither
 * reported nor descended, as nftw skips another device: `home` is the
 * operand's mount root, or null to cross into any mount. `calls` are the
 * walk's readdir and lstat, answered from a mount's `readTree` where one
 * answers; `dispatch` follows a link. Mirrors Python's `_walk`.
 */
// A `# file:` name as attr writes it, for `setfattr --restore` to read back: a
// backslash, a newline and a carriage return as `\ooo`, every other byte as
// it is. Mirrors Python's _escaped.
function escaped(name: string): number[] {
  const out: number[] = []
  for (const byte of encodeText(name)) {
    if (byte === 0x5c || byte === 0x0a || byte === 0x0d) {
      out.push(...encodeText(`\\${byte.toString(8).padStart(3, '0')}`))
    } else out.push(byte)
  }
  return out
}

async function* walk(
  dispatch: DispatchFn,
  calls: [WalkCall<string[]>, WalkCall<FileStat>],
  links: NamespaceLinks,
  path: PathSpec,
  shown: string,
  logical: boolean,
  deref: boolean,
  budget: WalkBudget,
  home: string | null = null,
  inside: readonly string[] = [],
): Nested<[PathSpec, string]> {
  const [readdir, lstat] = calls
  yield [path, shown]
  let stat: unknown
  try {
    stat = await lstat(path)
    if (stat instanceof FileStat && stat.type === FileType.SYMLINK && deref) {
      ;[stat] = await dispatch('stat', path)
    }
  } catch (err) {
    const code = classify(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    throw err
  }
  if (!(stat instanceof FileStat) || stat.type !== FileType.DIRECTORY) return
  const here = links.follow(path.virtual)
  if (inside.includes(here)) return
  // A directory a link leads onto another mount is reported, not listed, as
  // nftw stays on the operand's device.
  if (home !== null && budget.mounts?.rootOf(here) !== home) return
  if (!budget.opens(here)) return
  const limit = budget.listingLimit(here)
  const children = await (limit === null ? readdir(path) : readdir(path, false, limit))
  for (const child of children) {
    if (!budget.spend(here)) break
    const bare = rstripSlash(child)
    const name = bare.slice(bare.lastIndexOf('/') + 1)
    if (home !== null && budget.mounts?.rootOf(`${rstripSlash(here)}/${name}`) !== home) continue
    const below = `${rstripSlash(shown)}/${name}`
    yield walk(
      dispatch,
      calls,
      links,
      PathSpec.fromStrPath(bare),
      below,
      logical,
      logical,
      budget,
      home,
      [...inside, here],
    )
  }
}

interface Wanted {
  name: string | null
  matcher: RegExp | null
  dump: boolean
  onlyValues: boolean
  encoding: string | null
  nofollow: boolean
}

/**
 * One path's output (its `# file:` block, or its bare values), and
 * whether an attribute it was asked for is not set. An attribute that is
 * not set is reported per name and skipped; any other failure (the path
 * is missing) is the caller's to report. Mirrors Python's `_file_block`.
 */
async function fileBlock(
  dispatch: DispatchFn,
  path: PathSpec,
  label: string,
  header: string,
  want: Wanted,
  errors: string[],
): Promise<[Uint8Array, boolean]> {
  let names: string[]
  if (want.name !== null) {
    names = [want.name]
  } else {
    const [listed] = (await dispatch('listxattr', path, [], { nofollow: want.nofollow })) as [
      string[],
      unknown,
    ]
    names = listed.filter((n) => want.matcher === null || want.matcher.test(n))
  }
  const out: number[] = []
  const block: number[] = []
  let missing = false
  for (const attr of names) {
    if (!want.dump && !want.onlyValues) {
      for (const item of encodeText(`${attr}\n`)) block.push(item)
      continue
    }
    let value: Uint8Array
    try {
      ;[value] = (await dispatch('getxattr', path, [], {
        name: attr,
        nofollow: want.nofollow,
      })) as [Uint8Array, unknown]
    } catch (err) {
      if (classify(err) !== 'NO_XATTR') throw err
      errors.push(`${label}: ${attr}: ${attrError(err)}\n`)
      missing = true
      continue
    }
    if (want.onlyValues) for (const item of value) out.push(item)
    else block.push(...encodeText(`${attr}=`), ...encodeValue(value, want.encoding), 0x0a)
  }
  if (block.length > 0)
    out.push(...encodeText('# file: '), ...escaped(header), 0x0a, ...block, 0x0a)
  return [Uint8Array.from(out), missing]
}

/**
 * getfattr: print the extended attributes of each path.
 *
 * Debian's attr 2.5.2, pinned in docker: a `# file:` block per path that
 * has a matching attribute, names sorted, a blank line after each block,
 * `-d`/`-n` adding `="value"`, and the default match `^user\.` (`-m -`
 * matches every name). The attributes are the dispatcher's: what was set on
 * the path. `-h` reads a link's own attributes. `-R` stops after
 * `walkLimit` entries of a mount, as `ls -R` does, and exits 1.
 * Mirrors Python's `handle_getfattr`.
 */
export async function handleGetfattr(
  namespace: Namespace,
  dispatch: DispatchFn,
  session: SessionState,
  args: (string | PathSpec)[],
): Promise<RedirectResult> {
  const spec = specOf('getfattr')
  const parsed = parseCommand(
    spec,
    args.map((a) => wordText(a)),
    session.cwd,
    'getfattr',
  )
  const refused = attrUsageRefusal('getfattr', parsed, GETFATTR_USAGE)
  if (refused !== null) return refused
  const fl = new FlagView(parseToKwargs(parsed), spec)
  const encoding = fl.asStr('encoding') ?? null
  const targets = attrOperands(parsed, session.cwd)
  if ((encoding !== null && !ENCODINGS.has(encoding)) || targets.length === 0) {
    return result('getfattr', { exitCode: 2, stderr: GETFATTR_USAGE })
  }
  const pattern = fl.asStr('match') ?? DEFAULT_MATCH
  let matcher: RegExp | null = null
  if (pattern !== '-') {
    try {
      matcher = new RegExp(pattern)
    } catch {
      return result('getfattr', {
        exitCode: 1,
        stderr: `getfattr: invalid regular expression "${pattern}"\n`,
      })
    }
  }
  const name = fl.asStr('name') ?? null
  const want: Wanted = {
    name,
    matcher,
    dump: fl.asBool('dump') || name !== null,
    onlyValues: fl.asBool('only_values'),
    encoding,
    nofollow: fl.asBool('no_dereference'),
  }
  const absolute = fl.asBool('absolute_names')
  const out: number[] = []
  const errors: string[] = []
  let failed = false
  let warned = false
  const links = namespace.sessionLinks(session)
  const mounts = links.mounts(true)
  const calls = treeWalk<string[], FileStat>(
    dispatchedReadTree(
      dispatch,
      links.mounts(false),
      (virtual) => links.followParent(virtual),
      true,
    ),
    readdirOp(dispatch),
    async (path) => (await dispatch('stat', path, [], { nofollow: true }))[0] as FileStat,
    true,
    callerSignal(),
  )
  for (const target of targets) {
    const typed = target.rawPath
    const budget = new WalkBudget(target, mounts)
    let entries: [PathSpec, string][] = [[target, typed]]
    if (fl.asBool('recursive')) {
      const home = fl.asBool('one_file_system') ? mounts.rootOf(links.follow(target.virtual)) : null
      const below = walk(
        dispatch,
        calls,
        links,
        target,
        typed,
        fl.asBool('logical'),
        !fl.asBool('physical'),
        budget,
        home,
      )
      entries = []
      for await (const entry of depthFirst(below)) entries.push(entry)
    }
    for (const [path, label] of entries) {
      const header = !absolute && label.startsWith('/') ? label.replace(/^\/+/, '') || '.' : label
      let block: Uint8Array
      let missing: boolean
      try {
        ;[block, missing] = await fileBlock(dispatch, path, label, header, want, errors)
      } catch (err) {
        errors.push(`getfattr: ${label}: ${attrError(err)}\n`)
        failed = true
        continue
      }
      if (block.length > 0 && header !== label && !warned) {
        errors.push("getfattr: Removing leading '/' from absolute path names\n")
        warned = true
      }
      for (const item of block) out.push(item)
      failed = failed || missing
    }
    for (const line of budget.stopped) errors.push(`getfattr: ${line}\n`)
    failed = failed || budget.stopped.length > 0
  }
  return result('getfattr', {
    out: out.length > 0 ? Uint8Array.from(out) : null,
    exitCode: failed ? 1 : 0,
    stderr: errors.join(''),
  })
}
