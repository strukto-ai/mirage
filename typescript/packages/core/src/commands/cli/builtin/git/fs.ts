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

import { GitConfigManager } from 'isomorphic-git/managers'
import { FileSystem } from 'isomorphic-git/models'

import { isMissingPath } from '../../../../errors/fs.ts'
import { FileType, PathSpec, type FileStat } from '../../../../types.ts'
import { IDX_SUFFIX, PACK_DIR } from './constants.ts'
import { ensureDir, exists, readNames, removeFile, writeFile as writePath } from './io.ts'
import { isoTimestamp } from '../../../../utils/dates.ts'
import { entryName } from '../../../../utils/remnants.ts'
import { posixNormpath } from '../../../../utils/path.ts'
import type { RepoLocation } from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { getLogger } from '../../../../utils/log.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import {
  type Packed,
  type Packs,
  openPacks,
  storedZlib,
  wrapped,
  packedObject,
  holdsPacked,
} from './objects.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.fs')

const LOOSE = /\/objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/
/** What a packed object that cannot be read is served as: nothing inflates from it. */
const UNREADABLE = new Uint8Array([0x78, 0x00])

/** The fields of one line of isomorphic-git's parsed config that a raw read needs. */
export interface ConfigLine {
  readonly path: string
  readonly name: string | null
  readonly value: string | null
}

/** A parsed line as isomorphic-git leaves it, its subsection still escaped. */
interface ParsedLine extends ConfigLine {
  readonly section: string | null
  readonly subsection?: string | null
}

/**
 * The lines that hold a variable, each keyed the way git reads it.
 *
 * isomorphic-git keeps a quoted subsection's escapes, so `[branch "q\"x"]`
 * came back as `branch.q\"x.remote` and a lookup for the branch `q"x` found
 * nothing; git drops the backslash before any character.
 */
function variables(parsed: readonly ParsedLine[]): ConfigLine[] {
  return parsed
    .filter((line) => line.name !== null)
    .map((line) => {
      const { section, subsection, name } = line
      if (typeof subsection !== 'string' || section === null || name === null) return line
      const unescaped = subsection.replace(/\\(.)/g, '$1')
      return { ...line, path: `${section.toLowerCase()}.${unescaped}.${name.toLowerCase()}` }
    })
}

/**
 * The variables of one config file's text, in file order, as isomorphic-git
 * parses them: `path` is the dotted key, section and name folded, and `value`
 * the raw string git prints. Read from text rather than a git directory
 * because `--global` names files that are not called `config`.
 *
 * @param text the file's contents
 */
export async function configLines(text: string): Promise<readonly ConfigLine[]> {
  const config = await GitConfigManager.get({
    fs: { read: () => Promise.resolve(text) } as never,
    gitdir: '',
  })
  return variables(config.parsedConfig as readonly ParsedLine[])
}

/**
 * The stat shape isomorphic-git reads. It consults `type`, `mode`, `size` and
 * the mtime, and calls `isDirectory()`/`isFile()`/`isSymbolicLink()`; the
 * numeric device fields feed its index stat cache, which mirage zeroes on
 * purpose so nothing downstream trusts it (see IndexEntry in types.ts).
 */
class GitStat {
  readonly type: 'file' | 'dir'
  readonly mode: number
  readonly size: number
  readonly ino = 0
  readonly dev = 0
  readonly uid = 0
  readonly gid = 0
  readonly ctimeMs: number
  readonly mtimeMs: number
  readonly ctimeSeconds: number
  readonly mtimeSeconds: number
  readonly ctimeNanoseconds = 0
  readonly mtimeNanoseconds = 0

  constructor(stat: FileStat) {
    const dir = stat.type === FileType.DIRECTORY
    this.type = dir ? 'dir' : 'file'
    this.mode = stat.mode ?? (dir ? 0o040755 : 0o100644)
    this.size = stat.size ?? 0
    const ms = Math.round((isoTimestamp(stat.modified) ?? 0) * 1000)
    this.ctimeMs = ms
    this.mtimeMs = ms
    this.ctimeSeconds = Math.floor(ms / 1000)
    this.mtimeSeconds = Math.floor(ms / 1000)
  }

  isDirectory(): boolean {
    return this.type === 'dir'
  }

  isFile(): boolean {
    return this.type === 'file'
  }

  isSymbolicLink(): boolean {
    return false
  }
}

/**
 * A `PromiseFsClient` whose bytes come from a mirage mount.
 *
 * isomorphic-git reaches a repository through nothing but this object, so a
 * repository on S3, in RAM or on a disk is the same repository to it. That is
 * the whole bridge: isomorphic-git is async and reads loose objects and the
 * index itself, where dulwich's object store is synchronous, so Python builds a
 * lazy store of its own (`objects.py`) and marshals every read onto the
 * workspace loop.
 *
 * Packs are the exception. isomorphic-git reads a whole packfile into memory,
 * and hashes all of it, to pull one object out, so the bridge keeps the pack
 * indexes from it and answers for a packed object as for the loose file it
 * would be: its index bucket, its offset and its own entry are read, its
 * deltas applied (`objects.ts`), and the bytes handed over as stored zlib
 * blocks. Those packs go out with it (`packs`), for a verb to read an object
 * from them first as git does, sharing what either learns of them.
 *
 * Symlinks are refused rather than faked. mirage keeps links in the namespace
 * rather than in any backend, so a `readlink` here would have to consult a
 * different layer than every other call, and no verb mirrored so far writes or
 * follows one inside a `.git` directory.
 */
export function gitFs(
  source: Files,
  location?: RepoLocation,
): {
  promises: Record<string, (...args: never[]) => Promise<unknown>>
  packs: Packs | null
} {
  // isomorphic-git accepts one gitdir and does not follow commondir itself.
  // Route shared storage here so every library operation keeps the selected
  // checkout's HEAD/index while using the common objects, refs and config.
  const roots =
    location === undefined
      ? []
      : [location.gitdir, location.commondir, location.worktree].sort(
          (a, b) => b.virtual.length - a.virtual.length,
        )
  const route = (path: string): PathSpec => {
    const spec = PathSpec.fromStrPath(path)
    if (location === undefined) return spec
    const virtual = posixNormpath(spec.virtual)
    for (const root of roots) {
      const prefix = `${root.virtual.replace(/\/$/, '')}/`
      if (virtual !== root.virtual && !virtual.startsWith(prefix)) continue
      const relative = virtual === root.virtual ? '' : virtual.slice(prefix.length)
      const shared = ['objects', 'refs', 'packed-refs', 'config', 'shallow'].some(
        (name) => relative === name || relative.startsWith(`${name}/`),
      )
      const local = ['refs/bisect', 'refs/worktree', 'refs/rewritten'].some(
        (name) => relative === name || relative.startsWith(`${name}/`),
      )
      const base = root === location.gitdir && shared && !local ? location.commondir : root
      return relative ? base.join(relative) : base
    }
    return spec
  }

  const packs = location === undefined ? null : openPacks(source, location.commondir)
  const packDir = location?.commondir.join(PACK_DIR).virtual ?? null

  const readFile = async (path: string, options?: string | { encoding?: string }) => {
    const encoding = typeof options === 'string' ? options : options?.encoding
    const target = route(path)
    let bytes: Uint8Array
    try {
      bytes = await source.read(target)
    } catch (err) {
      const loose = packs === null || !isMissingPath(err) ? null : LOOSE.exec(target.virtual)
      if (loose === null || packs === null) throw err
      let packed: Packed | null
      try {
        packed = await packedObject(packs, `${loose[1] ?? ''}${loose[2] ?? ''}`)
      } catch (failure) {
        // isomorphic-git drops a readFile error and then looks in the packs it
        // cannot see, so an unreadable packed object would come out as a
        // missing one. Bytes that do not inflate fail it as a corrupt loose
        // object does.
        logger.debug?.(`packed object unreadable: ${String(failure)}`)
        return encoding === undefined ? UNREADABLE : ''
      }
      if (packed === null) throw err
      bytes = storedZlib(wrapped(packed.type, packed.content))
    }
    return encoding === undefined ? bytes : decodeText(bytes)
  }

  const writeFile = async (path: string, data: Uint8Array | string) => {
    await writePath(source, route(path), typeof data === 'string' ? encodeText(data) : data)
  }

  const stat = async (path: string) => new GitStat(await source.stat(route(path)))

  return {
    promises: {
      readFile,
      writeFile,
      unlink: async (path: string) => {
        await removeFile(source, route(path))
      },
      // isomorphic-git wants bare names; backends may report either those or
      // whole paths, with or without a trailing slash.
      // The pack indexes stay out of isomorphic-git's sight, so it never
      // loads a pack; readFile and exists answer for what they hold.
      readdir: async (path: string) => {
        const target = route(path)
        const names = (await readNames(source, target)).map(entryName)
        return target.virtual === packDir
          ? names.filter((name) => !name.endsWith(IDX_SUFFIX))
          : names
      },
      mkdir: async (path: string) => {
        await ensureDir(source, route(path))
      },
      rmdir: async (path: string) => {
        await source.rmdir(route(path))
      },
      stat,
      // A mount has no links below it, so lstat is stat.
      lstat: stat,
      readlink: () => Promise.reject(new Error('mirage git: symlinks are not read here')),
      symlink: () => Promise.reject(new Error('mirage git: symlinks are not written here')),
      // git chmods a loose object to 0444; the mount decides its own modes and
      // writeOnce never rewrites one, so there is nothing to enforce.
      chmod: () => Promise.resolve(),
      exists: async (path: string) => {
        const target = route(path)
        if (await exists(source, target)) return true
        const loose = packs === null ? null : LOOSE.exec(target.virtual)
        return (
          loose !== null &&
          packs !== null &&
          (await holdsPacked(packs, `${loose[1] ?? ''}${loose[2] ?? ''}`))
        )
      },
    } as unknown as Record<string, (...args: never[]) => Promise<unknown>>,
    packs,
  }
}

/** Repository variables in file order followed by command-line overrides. */
export async function repositoryLines(
  vfs: Files,
  location: RepoLocation,
): Promise<readonly ConfigLine[]> {
  const config = await GitConfigManager.get({
    fs: new FileSystem(gitFs(vfs, location)) as never,
    gitdir: location.commondir.virtual,
  })
  const lines = variables(config.parsedConfig as readonly ParsedLine[])
  for (const [path, value] of location.overrides ?? []) {
    lines.push({ path, name: path.slice(path.lastIndexOf('.') + 1), value: value ?? 'true' })
  }
  return lines
}
