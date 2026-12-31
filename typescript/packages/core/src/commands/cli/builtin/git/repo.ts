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

import git, { Errors, type CommitObject } from 'isomorphic-git'

import { abbrevLength } from './format.ts'
import { decodeText } from '../../../../shell/bytes.ts'
import { gitFs, repositoryLines } from './fs.ts'
import { readNames, readOptional, readRange, removeFile, rewriting, writeFile } from './io.ts'
import { entryName } from '../../../../utils/remnants.ts'

import { gitBool, multivar } from './util.ts'
import {
  FANOUT_LEN,
  GITLINK_MODE,
  IDX_SUFFIX,
  OBJECTS_DIR,
  PACK_DIR,
  SHALLOW_FILE,
  TREE_MODE,
  FULL_SHA,
} from './constants.ts'
import { GitError } from './errors.ts'
import type { RefObject, RepoLocation, TreeItem, CommitFacts } from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { getLogger } from '../../../../utils/log.ts'
import {
  FANOUT_SIZE,
  IDX_MAGIC,
  packedObject,
  packLayout,
  SHA_BYTES,
  type Packed,
  type Packs,
} from './objects.ts'
import { toHex } from '../../../../stdlib/bytes.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.repo')

const DEC = new TextDecoder()
// The id no object has, which a missing side of a change prints.
const NULL_OID = '0'.repeat(FULL_SHA)

/**
 * A repository living in a mount, opened for reading.
 *
 * `fs` is the whole bridge: isomorphic-git reaches every byte through it, so its
 * own algorithms (history walk, tree diff, three-way merge) run against a mount
 * without ever learning that one exists. Nothing here is loaded eagerly, which
 * is also what git does.
 *
 * Objects come from the common directory and refs from both: a linked worktree
 * shares the object database and the branches of the repository it was cut from,
 * and owns only HEAD and whatever refs are per-checkout.
 */
export interface Repo {
  readonly fs: ReturnType<typeof gitFs>
  readonly vfs: Files
  /** The object database's packs, the ones `fs` reads for isomorphic-git. */
  readonly packs: Packs | null
  readonly location: RepoLocation
  /** Parsed packs shared by this invocation, never retained across commands. */
  readonly cache: Record<symbol, unknown>
  /** How many hex digits this repository abbreviates an id to. */
  readonly abbrev: number
  /** The commits `.git/shallow` lists, read as parentless (`grafted`). */
  readonly shallow: ReadonlySet<string>
  /** Blobs this invocation hashed from the working tree and never wrote. */
  readonly held: Map<string, Uint8Array>
  /**
   * Where resolving a name two refs answer to puts git's `refname is
   * ambiguous` warning, for the verb to print ahead of its own stderr; null
   * when `core.warnAmbiguousRefs` is off or nothing collects them.
   */
  readonly ambiguous: string[] | null
  /**
   * Where this command found each tree and blob it was shown,
   * repository-relative (`seen.ts`).
   */
  readonly places: Map<string, string>
  /**
   * Whether a hide or a rule could cover anything in the working tree for the
   * running command, once asked (`guarded`); null until then.
   */
  guarded: boolean | null
  /** The place each operand's own path gave the object it names (`placeNamed`). */
  readonly named: Map<string, string>
  /**
   * Blobs this command listed only at places a rule keeps from it, each with
   * the first such place.
   */
  readonly sealed: Map<string, string>
  /** Blobs it listed where it may read them. */
  readonly free: Set<string>
  /** Every place the shared history walk has sighted each object at so far (`seen.ts`). */
  readonly seen: Map<string, string[]>
  /** That walk, resumed by each lookup; null until one starts it. */
  sightings: AsyncGenerator<[string, string], void> | null
}

/** The argument bag every isomorphic-git call in this package shares. */
export function repoArgs(repo: Repo): {
  fs: never
  dir: string
  gitdir: string
  cache: Repo['cache']
} {
  return {
    fs: repo.fs as never,
    dir: repo.location.worktree.virtual,
    gitdir: repo.location.gitdir.virtual,
    cache: repo.cache,
  }
}

/**
 * Every id, loose or packed, starting with a two-digit fanout prefix, sorted.
 * Nothing is read but each pack index's bucket for that byte and the one loose
 * directory, which is what widening abbreviated ids needs: an index's fanout
 * table says where that bucket of its sorted names starts and ends.
 *
 * @param fanout two lowercase hex digits
 */
export async function idsUnder(repo: Repo, fanout: string): Promise<string[]> {
  const found = new Set<string>()
  const byte = parseInt(fanout, 16)
  const root = repo.location.commondir.join(PACK_DIR)
  for (const entry of await readNames(repo.vfs, root)) {
    const name = entryName(entry)
    if (!name.endsWith(IDX_SUFFIX)) continue
    const path = root.join(name)
    const head = await readRange(repo.vfs, path, 0, IDX_MAGIC.length)
    const v2 = IDX_MAGIC.every((value, i) => head[i] === value)
    const { fanoutAt, namesAt, stride, lead } = packLayout(v2)
    const bytes = await readRange(repo.vfs, path, fanoutAt, FANOUT_SIZE)
    if (bytes.byteLength < FANOUT_SIZE) continue
    const table = new DataView(bytes.buffer, bytes.byteOffset, FANOUT_SIZE)
    const start = byte === 0 ? 0 : table.getUint32((byte - 1) * 4, false)
    const end = table.getUint32(byte * 4, false)
    if (end <= start) continue
    const names = await readRange(repo.vfs, path, namesAt + start * stride, (end - start) * stride)
    for (let at = lead; at + SHA_BYTES <= names.byteLength; at += stride)
      found.add(toHex(names.subarray(at, at + SHA_BYTES)))
  }
  const loose = repo.location.commondir.join(`${OBJECTS_DIR}/${fanout}`)
  for (const entry of await readNames(repo.vfs, loose)) {
    const name = entryName(entry)
    if (fanout.length + name.length === FULL_SHA) found.add(`${fanout}${name}`)
  }
  return [...found].sort(compareCodePoints)
}

/**
 * The shortest prefix of `oid` no other id shares, no shorter than `width`, the
 * length git abbreviates it to. In sorted ids the longest prefix
 * any other id shares with `oid` is shared by a neighbour of the place it sorts
 * to, so only those two are compared. An id the repository lacks (a missing
 * parent) sorts between its neighbours all the same.
 *
 * @param ids every id sharing its fanout byte, sorted
 */
export function uniqueWidth(oid: string, width: number, ids: readonly string[]): number {
  // Where `oid` sorts among the ids: the first index not below it.
  let at = 0
  for (let high = ids.length; at < high;) {
    const mid = (at + high) >> 1
    if (compareCodePoints(ids[mid] ?? '', oid) < 0) at = mid + 1
    else high = mid
  }
  const after = ids[at] === oid ? at + 1 : at
  let widest = width
  for (const other of [...ids.slice(Math.max(at - 1, 0), at), ...ids.slice(after, after + 1)]) {
    let shared = 0
    while (shared < oid.length && oid[shared] === other[shared]) shared += 1
    widest = Math.max(widest, shared + 1)
  }
  return Math.min(widest, oid.length)
}

/** Whether `oid` is a whole id an object could have, not the null id. */
function names(oid: string): boolean {
  return oid.length === FULL_SHA && oid !== NULL_OID
}

/**
 * Object ids abbreviated as git prints them (`find_unique_abbrev`): cut to a
 * width, then lengthened until no other object, loose or packed, shares the
 * prefix. A command learns the ids it is about to print, which reads each
 * fanout bucket they fall in once (`idsUnder`), and then cuts them without
 * reading anything. The null id, which names no object, prints as zeros at
 * the width.
 */
export class Abbreviator {
  private readonly buckets = new Map<string, readonly string[]>()

  constructor(private readonly repo: Repo) {}

  /** Read the buckets of `oids` not read yet. */
  async learn(oids: Iterable<string>): Promise<this> {
    for (const oid of oids) {
      const fanout = oid.slice(0, FANOUT_LEN)
      if (!names(oid) || this.buckets.has(fanout)) continue
      this.buckets.set(fanout, await idsUnder(this.repo, fanout))
    }
    return this
  }

  /**
   * How many digits `oid` prints with at `width`.
   *
   * @throws Error when its bucket was not learned
   */
  width(oid: string, width: number): number {
    if (width >= oid.length || !names(oid)) return Math.min(width, oid.length)
    const ids = this.buckets.get(oid.slice(0, FANOUT_LEN))
    if (ids === undefined) throw new Error(`abbreviating ${oid} before learning it`)
    return uniqueWidth(oid, width, ids)
  }

  /** `oid` as it prints at `width`, a `Cut`. */
  readonly cut = (oid: string, width: number): string => oid.slice(0, this.width(oid, width))
}

/** One id as git prints it at `width` (`Abbreviator`). */
export async function shortId(repo: Repo, oid: string, width: number): Promise<string> {
  return (await new Abbreviator(repo).learn([oid])).cut(oid, width)
}

/**
 * The one id an abbreviation names, read off the index buckets and loose
 * directory its first two digits fall in (`idsUnder`), as isomorphic-git's
 * expandOid did before packs left its sight (`fs.ts`).
 *
 * @param repo the opened repository
 * @param short the id as typed, at least four hex digits
 * @throws Errors.NotFoundError when no object starts with it, or it is not hex
 * @throws Errors.AmbiguousError when more than one does
 */
export async function expandedId(repo: Repo, short: string): Promise<string> {
  if (!/^[0-9a-f]{2,40}$/.test(short)) throw new Errors.NotFoundError(short)
  const found = (await idsUnder(repo, short.slice(0, 2))).filter((oid) => oid.startsWith(short))
  const [only] = found
  if (only === undefined) throw new Errors.NotFoundError(short)
  if (found.length > 1) throw new Errors.AmbiguousError('oids', short, found)
  return only
}

/**
 * An object's type and its bytes as stored, whichever kind of object it is.
 *
 * Looked for in the packs before the loose objects, as git looks (and
 * Python's VfsObjectStore.get_raw): a packed one is its own entry inflated,
 * with none of the loose file's gitdir check, probe, wrapping and rehash on
 * the way. One no pack holds, or whose entry does not read, is isomorphic-git's
 * to find or word as git does.
 */
export async function rawObject(repo: Repo, oid: string): Promise<RefObject> {
  let found: Packed | null = null
  try {
    found = repo.packs === null ? null : await packedObject(repo.packs, oid)
  } catch (err) {
    logger.debug?.(`packed object unreadable: ${String(err)}`)
  }
  if (found !== null) return { oid, type: found.type, raw: found.content }
  // Deprecated upstream for being general, but the general answer is what the
  // callers need: which kind this id names and its stored content, without
  // reading it as each kind in turn until one does not throw.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const read = await git.readObject({ ...repoArgs(repo), oid, format: 'content' })
  return { oid, type: read.type, raw: read.object as Uint8Array }
}

/**
 * The entries of one tree object, read from its stored bytes: each one its
 * mode, a space, its name, a NUL and its 20-byte id.
 *
 * Parsed here rather than through isomorphic-git's readTree, which refuses a
 * whole tree over one entry named `..` or `.git`, a tree git stores and reads
 * and refuses only to write out (`validPath`), and decodes each name as UTF-8,
 * turning a byte that is not into U+FFFD. A name keeps every byte, a byte UTF-8
 * cannot read carried as its surrogate escape, so the name quotes and prints
 * the way git's does. A subtree's `40000` is spelled `040000`, as isomorphic-git
 * spells it.
 */
export async function storedItems(repo: Repo, treeOid: string): Promise<TreeItem[]> {
  const { type, raw } = await rawObject(repo, treeOid)
  if (type !== 'tree') throw new GitError(`unable to read tree (${treeOid})`)
  const items: TreeItem[] = []
  for (let at = 0; at < raw.length;) {
    const space = raw.indexOf(0x20, at)
    const nul = space < 0 ? -1 : raw.indexOf(0x00, space)
    if (nul < 0 || nul + 1 + SHA_BYTES > raw.length)
      throw new GitError(`unable to read tree (${treeOid})`)
    const stored = DEC.decode(raw.subarray(at, space))
    const mode = stored === '40000' ? TREE_MODE : stored
    items.push({
      path: decodeText(raw.subarray(space + 1, nul)),
      oid: toHex(raw.subarray(nul + 1, nul + 1 + SHA_BYTES)),
      mode,
      type: mode === TREE_MODE ? 'tree' : mode === GITLINK_MODE ? 'commit' : 'blob',
    })
    at = nul + 1 + SHA_BYTES
  }
  return items
}

/**
 * The object id a ref resolves to.
 *
 * A chain of symbolic refs that circles resolves to nothing, so it answers as a
 * ref that is not there does, which is how git reads one.
 */
export async function refOid(repo: Repo, ref: string): Promise<string> {
  try {
    return await git.resolveRef({ ...repoArgs(repo), ref })
  } catch (err) {
    if (err instanceof Errors.InternalError && err.data.message.startsWith('Circular reference'))
      throw new Errors.NotFoundError(ref)
    throw err
  }
}

/** Which of commit/tag/tree/blob an id names, null when the repository lacks it. */
export async function objectType(repo: Repo, oid: string): Promise<string | null> {
  try {
    return (await rawObject(repo, oid)).type
  } catch (err) {
    if (err instanceof Errors.NotFoundError) return null
    throw err
  }
}

/** Apply the fetch's changes to `.git/shallow` together, one id a line. */
export async function addShallow(
  repo: Repo,
  oids: readonly string[],
  unshallow: readonly string[] = [],
): Promise<void> {
  if (!oids.length && !unshallow.length) return
  const path = repo.location.commondir.join(SHALLOW_FILE)
  await rewriting(path, async () => {
    const held = new TextDecoder()
      .decode((await readOptional(repo.vfs, path)) ?? new Uint8Array())
      .split(/\s+/)
      .filter(Boolean)
    const cuts = new Set([...held, ...oids])
    for (const oid of unshallow) cuts.delete(oid)
    if (!cuts.size) return removeFile(repo.vfs, path)
    const lines = [...cuts].sort(compareCodePoints)
    await writeFile(
      repo.vfs,
      path,
      new TextEncoder().encode(lines.map((oid) => `${oid}\n`).join('')),
    )
  })
}

/**
 * Open a repository living in a mount.
 *
 * The id abbreviation counts the objects the repository's packs hold, read
 * off each pack index, which states its own count in its fanout table, so
 * this costs one small ranged read per pack. Loose objects are deliberately
 * not counted: git's own estimate ignores them, and matching that is what
 * makes an abbreviated id agree with real git.
 *
 * @param vfs the session's files
 * @param location the discovered repository
 */
export async function openRepo(
  vfs: Files,
  location: RepoLocation,
  ambiguous: string[] | null = null,
): Promise<Repo> {
  const root = location.commondir.join(PACK_DIR)
  const { namesAt } = packLayout(true)
  let packed = 0
  for (const entry of await readNames(vfs, root)) {
    const name = entryName(entry)
    if (!name.endsWith(IDX_SUFFIX)) continue
    const head = await readRange(vfs, root.join(name), namesAt - 4, 4)
    if (head.byteLength < 4) continue
    packed += new DataView(head.buffer, head.byteOffset, 4).getUint32(0, false)
  }
  const shallow = await readOptional(vfs, location.commondir.join(SHALLOW_FILE))
  const fs = gitFs(vfs, location)
  return {
    fs,
    vfs,
    packs: fs.packs,
    location,
    cache: {},
    abbrev: abbrevLength(packed),
    shallow: new Set(
      new TextDecoder()
        .decode(shallow ?? new Uint8Array())
        .split(/\s+/)
        .filter(Boolean),
    ),
    held: new Map(),
    ambiguous,
    places: new Map(),
    guarded: null,
    named: new Map(),
    sealed: new Map(),
    free: new Set(),
    seen: new Map(),
    sightings: null,
  }
}

/**
 * A blob's bytes, a held one first: what `git diff` hashes from the working
 * tree is rendered like any blob, but git writes none of it. Then the packs,
 * then the loose objects, as git looks. Mirrors Python's VfsObjectStore.hold.
 */
export async function readBlobBytes(repo: Repo, oid: string): Promise<Uint8Array> {
  const held = repo.held.get(oid)
  if (held !== undefined) return held
  const stored = await rawObject(repo, oid)
  // Anything else is git.readBlob's to peel or refuse, as a tag or a tree.
  return stored.type === 'blob' ? stored.raw : (await git.readBlob({ ...repoArgs(repo), oid })).blob
}

/**
 * A commit's parents as git reads them: none for a shallow repository's
 * boundary commit, which git grafts parentless when it parses one, while the
 * raw bytes `cat-file` prints keep their `parent` lines. Mirrors Python's
 * VfsObjectStore graft.
 */
function grafted(repo: Repo, oid: string, parents: readonly string[]): string[] {
  return repo.shallow.has(oid) ? [] : [...parents]
}

/**
 * One commit read through isomorphic-git, its parents as git reads them: every
 * commit read that walks history goes through here, so none follows a parent a
 * shallow repository does not hold.
 */
export async function readCommit(repo: Repo, oid: string): Promise<CommitObject> {
  const { commit } = await git.readCommit({ ...repoArgs(repo), oid })
  return { ...commit, parent: grafted(repo, oid, commit.parent) }
}

/**
 * One commit's metadata and message from a single object read. The message
 * retains its stored newlines; identity offsets are minutes east of UTC.
 */
export async function commitFacts(repo: Repo, oid: string): Promise<CommitFacts> {
  let object = await rawObject(repo, oid)
  while (object.type === 'tag') {
    const target = /^object ([0-9a-f]{40})\n/.exec(new TextDecoder().decode(object.raw))?.[1]
    if (target === undefined) throw new GitError(`invalid tag ${object.oid}`)
    object = await rawObject(repo, target)
  }
  if (object.type !== 'commit') {
    throw new Errors.ObjectTypeError(oid, object.type as 'blob' | 'tree', 'commit')
  }
  const raw = object.raw
  const text = decodeText(raw)
  const split = text.indexOf('\n\n')
  const message = split < 0 ? '' : text.slice(split + 2)
  const headers = (split < 0 ? text : text.slice(0, split)).split('\n')
  const value = (key: string): string =>
    headers.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1) ?? ''
  const identity = (role: string) => {
    const found = /^(.*) <(.*)> (-?[0-9]+) ([+-])([0-9]{2})([0-9]{2})$/.exec(value(role))
    if (found === null) throw new GitError(`invalid ${role} in commit ${oid}`)
    const [, name = '', email = '', timestamp = '', sign, hours = '', minutes = ''] = found
    const offset = Number(hours) * 60 + Number(minutes)
    return {
      name,
      email,
      timestamp: Number(timestamp),
      offset: sign === '-' ? -offset : offset,
    }
  }
  const author = identity('author')
  const committer = identity('committer')
  const decoded = [message, author.name, author.email, committer.name, committer.email]
  // A byte that is no part of a character decoded as U+FFFD: the object's own
  // bytes are decoded again, as surrogate-escaped text, for the filters that
  // match them.
  let bytes: CommitFacts['bytes']
  if (decoded.some((text) => text.includes('\uFFFD'))) {
    const text = decodeText(raw)
    const split = text.indexOf('\n\n')
    const head = (split < 0 ? text : text.slice(0, split)).split('\n')
    const ident = (key: string): string =>
      (head.find((line) => line.startsWith(`${key} `)) ?? '')
        .slice(key.length + 1)
        .replace(/ -?\d+ [+-]\d{4}$/, '')
    bytes = {
      message: split < 0 ? '' : text.slice(split + 2),
      author: ident('author'),
      committer: ident('committer'),
    }
  }
  return {
    ...(bytes === undefined ? {} : { bytes }),
    oid,
    tree: value('tree'),
    message,
    authorName: author.name,
    authorEmail: author.email,
    authorTime: author.timestamp,
    authorTimezoneMinutes: author.offset,
    committerName: committer.name,
    committerEmail: committer.email,
    committerTime: committer.timestamp,
    committerTimezoneMinutes: committer.offset,
    parents: grafted(
      repo,
      object.oid,
      headers.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7)),
    ),
  }
}

/** Index all values once when a command consults several repository settings. */
export async function readConfig(
  vfs: Files,
  location: RepoLocation,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const config = new Map<string, string[]>()
  for (const { path, value } of await repositoryLines(vfs, location)) {
    const values = config.get(path)
    if (values === undefined) config.set(path, [value ?? ''])
    else values.push(value ?? '')
  }
  return config
}

/**
 * Every value a variable takes in the repository's config, as written.
 *
 * Read below `git.getConfig`, which casts `core.bare` and a few other keys
 * itself, and only when they are spelled in lowercase and hold a word:
 * `[Core] Bare = true` came back a string and `bare = 1` threw. A linked
 * worktree's config is its repository's.
 *
 * @param vfs the session's files
 * @param location the discovered repository
 * @param path the variable, e.g. `core.bare`; its section and name in any case
 */
export async function configValues(
  vfs: Files,
  location: RepoLocation,
  path: string,
): Promise<string[]> {
  // Section and name fold case; a subsection between them does not.
  const first = path.indexOf('.')
  const last = path.lastIndexOf('.')
  const key =
    path.slice(0, first).toLowerCase() + path.slice(first, last) + path.slice(last).toLowerCase()
  return multivar(await repositoryLines(vfs, location), key)
}

/**
 * A boolean from the repository's config, read the way git reads one.
 *
 * @param repo the opened repository
 * @param path the variable, e.g. `core.quotepath`
 * @param fallback the answer when the variable is unset
 */
export async function configBool(repo: Repo, path: string, fallback: boolean): Promise<boolean> {
  const values = await configValues(repo.vfs, repo.location, path)
  return gitBool(values, path.toLowerCase(), fallback)
}
