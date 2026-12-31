import git from 'isomorphic-git'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { type PathSpec, FileType } from '../../../../types.ts'
import { IOResult } from '../../../../io/types.ts'
import { Digest, sha1Hex } from '../../../../stdlib/hashlib.ts'
import { isWalkError, fsStrerror } from '../../../../errors/fs.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { GITLINK, GITLINK_MODE } from './constants.ts'
import { EmptyTreeNameError, GitError } from './errors.ts'
import { FANOUT_SIZE, IDX_MAGIC, packLayout, SHA_BYTES } from './objects.ts'
import { readIndex } from './index_file.ts'
import { readFile, readNames, readOptional, readRange, statOf } from './io.ts'
import { entryName } from '../../../../utils/remnants.ts'

import { loadRefs } from './refs.ts'
import { readCommit, repoArgs, storedItems, type Repo } from './repo.ts'
import { decoded } from './seen.ts'
import { opened } from './session.ts'
import type { Files } from '../../../../workspace/files.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { toHex } from '../../../../stdlib/bytes.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const PACK_BLOCK = 1 << 18

/** Hash bounded ranges, retaining only the trailing SHA-1 between reads. */
export async function checkPack(vfs: Files, path: PathSpec, expected: Uint8Array): Promise<void> {
  const digest = new Digest('sha1')
  try {
    let tail = new Uint8Array()
    let offset = 0
    try {
      const size = (await vfs.stat(path)).size
      while (size === null || offset < size) {
        const count = size === null ? PACK_BLOCK : Math.min(PACK_BLOCK, size - offset)
        const chunk = await readRange(vfs, path, offset, count)
        if (chunk.length === 0) {
          if (size !== null && offset < size) throw new GitError(`truncated pack: ${path.virtual}`)
          break
        }
        offset += chunk.length
        const buffered = new Uint8Array(tail.length + chunk.length)
        buffered.set(tail)
        buffered.set(chunk, tail.length)
        if (buffered.length > SHA_BYTES) digest.update(buffered.subarray(0, -SHA_BYTES))
        tail = buffered.slice(-SHA_BYTES)
        if (offset % (4 * PACK_BLOCK) === 0)
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        if (size === null && chunk.length < count) break
      }
    } catch (err) {
      if (!isWalkError(err)) throw err
      const detail = fsStrerror(err) ?? (err instanceof Error ? err.message : String(err))
      const failure = new GitError(`cannot read pack ${path.virtual}: ${detail}`)
      failure.cause = err
      throw failure
    }
    if (offset < 32) throw new GitError(`truncated pack: ${path.virtual}`)
    if (digest.digest() !== toHex(tail) || toHex(tail) !== toHex(expected))
      throw new GitError(`pack checksum mismatch: ${path.virtual}`)
  } finally {
    digest.close()
  }
}

async function objectIds(repo: Repo): Promise<Set<string>> {
  const root = repo.location.commondir.join('objects')
  const ids = new Set<string>()
  for (const entry of await readNames(repo.vfs, root)) {
    const fanout = entryName(entry)
    if (!/^[0-9a-f]{2}$/.test(fanout)) continue
    for (const name of await readNames(repo.vfs, root.join(fanout))) {
      const oid = fanout + entryName(name)
      if (/^[0-9a-f]{40}$/.test(oid)) ids.add(oid)
    }
  }
  await checkPacks(repo.vfs, root.join('pack'), ids)
  return ids
}

/** Validate each pack and collect its object ids in the same pass. */
async function checkPacks(vfs: Files, root: PathSpec, ids: Set<string>): Promise<void> {
  for (const entry of await readNames(vfs, root)) {
    const name = entryName(entry)
    if (!name.endsWith('.idx')) continue
    const data = await readFile(vfs, root.join(name))
    if (data.length < FANOUT_SIZE + 2 * SHA_BYTES)
      throw new GitError(`truncated pack index: ${name}`)
    if ((await sha1Hex(data.subarray(0, -SHA_BYTES))) !== toHex(data.subarray(-SHA_BYTES)))
      throw new GitError(`pack index checksum mismatch: ${name}`)
    const packName = name.slice(0, -4) + '.pack'
    await checkPack(vfs, root.join(packName), data.subarray(-2 * SHA_BYTES, -SHA_BYTES))
    const view = new DataView(data.buffer, data.byteOffset, data.length)
    const v2 = IDX_MAGIC.every((value, i) => data[i] === value)
    if (v2 && view.getUint32(4) !== 2) throw new GitError(`unsupported pack index: ${name}`)
    const { namesAt, lead, stride } = packLayout(v2)
    const count = view.getUint32(namesAt - 4)
    for (let index = 0; index < count; index += 1) {
      const offset = namesAt + index * stride + lead
      if (offset + SHA_BYTES > data.length - 2 * SHA_BYTES)
        throw new GitError(`truncated pack index: ${name}`)
      ids.add(toHex(data.subarray(offset, offset + SHA_BYTES)))
    }
  }
}

async function logRoots(vfs: Files, path: PathSpec): Promise<Set<string>> {
  const found = new Set<string>()
  for (const entry of await readNames(vfs, path)) {
    const target = path.join(entryName(entry))
    if ((await statOf(vfs, target))?.type === FileType.DIRECTORY) {
      for (const oid of await logRoots(vfs, target)) found.add(oid)
    } else {
      const data = await readOptional(vfs, target)
      for (const line of decodeText(data ?? new Uint8Array()).split('\n')) {
        for (const oid of line.split(' ').slice(0, 2))
          if (/^[0-9a-f]{40}$/.test(oid) && oid !== '0'.repeat(40)) found.add(oid)
      }
    }
  }
  return found
}

/** Walk validated object links from refs, index entries and reflogs. */
function reachable(
  roots: ReadonlySet<string>,
  edges: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const seen = new Set<string>()
  const stack = [...roots]
  for (let oid = stack.pop(); oid !== undefined; oid = stack.pop()) {
    if (seen.has(oid)) continue
    seen.add(oid)
    for (const link of edges.get(oid) ?? []) stack.push(link)
  }
  return seen
}

/** Hash and decode every object, then check links against the set of roots. */
async function check(
  repo: Repo,
  roots: ReadonlySet<string>,
  dangling: boolean,
  unreachable: boolean,
): Promise<CommandFnResult> {
  const args = repoArgs(repo)
  const referenced = new Set(roots)
  const broken = new Set<string>()
  const edges = new Map<string, string[]>()
  const objects = new Map<string, string>()
  const errors: string[] = []
  const ids = await objectIds(repo)
  for (const oid of roots) ids.add(oid)
  for (const oid of [...ids].sort(compareCodePoints)) {
    try {
      // fsck must inspect unknown object types and their exact encoded content.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const result = await git.readObject({ ...args, oid, format: 'content' })
      const body = result.object as Uint8Array
      const header = new TextEncoder().encode(`${result.type} ${String(body.length)}\0`)
      const wrapped = new Uint8Array(header.length + body.length)
      wrapped.set(header)
      wrapped.set(body, header.length)
      if ((await sha1Hex(wrapped)) !== oid) throw new Error('hash mismatch')
      const links: string[] = []
      if (result.type === 'commit') {
        const commit = await readCommit(repo, oid)
        links.push(commit.tree, ...commit.parent)
      } else if (result.type === 'tree') {
        for (const entry of decoded(await storedItems(repo, oid)))
          if (entry.mode !== GITLINK_MODE) links.push(entry.oid)
      } else if (result.type === 'tag') {
        const { tag } = await git.readTag({ ...args, oid })
        links.push(tag.object)
      } else if (result.type !== 'blob') throw new Error(`invalid object type: ${result.type}`)
      objects.set(oid, result.type)
      edges.set(oid, links)
      for (const link of links) referenced.add(link)
    } catch (err) {
      if (err instanceof EmptyTreeNameError) broken.add(oid)
      errors.push(`error: object ${oid}: ${err instanceof Error ? err.message : String(err)}\n`)
    }
  }
  for (const oid of [...referenced].sort(compareCodePoints))
    if (!objects.has(oid) && !roots.has(oid) && !broken.has(oid))
      errors.push(`missing object ${oid}\n`)
  let stderr = errors.join('')
  if (roots.size === 0) {
    const head = await readOptional(repo.vfs, repo.location.gitdir.join('HEAD'))
    const branch = decodeText(head ?? new Uint8Array())
      .trim()
      .replace(/^ref: refs\/heads\//, '')
    stderr =
      `notice: HEAD points to an unborn branch (${branch})\nnotice: No default references\n` +
      stderr
  }
  const excluded = unreachable ? reachable(roots, edges) : referenced
  const label = unreachable ? 'unreachable' : 'dangling'
  const stdout =
    unreachable || dangling
      ? [...objects]
          .filter(([oid]) => !excluded.has(oid))
          .sort(([a], [b]) => compareCodePoints(a, b))
          .map(([oid, type]) => `${label} ${type} ${oid}\n`)
          .join('')
      : ''
  return [
    encodeText(stdout),
    new IOResult({ exitCode: errors.length ? 1 : 0, stderr: encodeText(stderr) }),
  ]
}

/** Hash and decode every object, including unreachable objects and packed objects. */
export async function fsck(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const repo = await opened(ctx, fl)
  const refs = await loadRefs(repo.vfs, repo.location.gitdir, repo.location.commondir)
  const roots = new Set([...refs.values()].filter((oid) => !oid.startsWith('ref: ')))
  const index = await readIndex(repo, repo.vfs)
  for (const entry of index.entries.values()) if (entry.mode !== GITLINK) roots.add(entry.oid)
  for (const conflict of index.conflicts.values()) {
    for (const entry of [conflict.ancestor, conflict.this, conflict.other])
      if (entry !== null && entry.mode !== GITLINK) roots.add(entry.oid)
  }
  for (const directory of new Set([repo.location.gitdir, repo.location.commondir])) {
    for (const oid of await logRoots(repo.vfs, directory.join('logs'))) roots.add(oid)
  }
  return check(repo, roots, !fl.asBool('no_dangling'), fl.asBool('unreachable'))
}
