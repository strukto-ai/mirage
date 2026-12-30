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

import type { CommandFnResult, Context } from '../../../types.ts'
import { OpReport, type PathRecord } from '../../../../io/types.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/index.ts'
import type { Files } from '../../../../workspace/files.ts'
import { boundedMap } from '../../../../concurrency/limiter.ts'
import { runLanding } from '../../../../context/session_context.ts'
import { PathSpec } from '../../../../types.ts'
import { isEexist, isEnoent, isMissingPath } from '../../../../errors/fs.ts'
import { type HfAccountClient, type HfHubClient, hubFor } from '../../../../core/hf_hub/client.ts'
import {
  blobPath,
  cacheRoot,
  etagOf,
  linkTarget,
  refPath,
  repoFolderName,
  snapshotDir,
  snapshotPath,
} from '../../../../core/hf_hub/cache.ts'
import { hubBytes, resolveUrl } from '../../../../core/hf_hub/transport.ts'
import { Absence, classifyAbsence, headCommit, revisionUrl } from '../../../../core/hf_hub/repo.ts'
import { ABSENT_STATUSES, MAX_DOWNLOAD_WORKERS } from '../../../../core/hf_hub/constants.ts'
import { GLOB_CHARS } from '../../../../utils/constants.ts'
import { boundSystemClock, SystemClock } from '../../../../utils/clock.ts'
import { getLogger } from '../../../../utils/log.ts'
import { fetchRepoTree } from '../../../../core/hf_hub/tree.ts'
import { filterRepoPaths, repoFiles } from './selection.ts'
import type { TreeEntry } from '../../../../core/hf_hub/tree_entry.ts'
import {
  jsonRow,
  outputFormat,
  repoTypeOf,
  requireOperands,
  resultText,
  textOut,
} from './client.ts'
import { ensureDir } from '../../operand.ts'
import { HfHubError } from '../../../../core/hf_hub/errors.ts'

const logger = getLogger('mirage.commands.cli.builtin.hf.download')

// huggingface_hub 1.16.4's answer to a download pool under one worker.
const MAX_WORKERS_REFUSAL = 'Invalid value. max_workers must be greater than 0'
const REF_LOCK_RETRIES = 6

function singleFile(names: readonly string[]): boolean {
  return names.length === 1 && !names[0]?.endsWith('/')
}

/**
 * Which repo paths a download line asks for.
 *
 * Explicit filenames override both filters. The caller has already
 * rejected a folder operand combined with a filter.
 */
export function selected(
  tree: Map<string, TreeEntry>,
  names: readonly string[],
  include: readonly string[],
  exclude: readonly string[],
): string[] {
  const files = repoFiles(tree)
  if (singleFile(names)) return files.filter((path) => path === names[0])
  if (names.length > 0) return filterRepoPaths(files, names)
  return filterRepoPaths(files, include, exclude)
}

function sizeText(size: number): string {
  let scale = 1
  for (const unit of ['', 'K', 'M', 'G', 'T', 'P', 'E']) {
    if (size < scale * 1000) {
      const value = size / scale
      const tenths = Math.floor(value * 10)
      // Python rounds exact halfway values to the even digit.
      const rounded = (value * 4) % 2 === 1 && tenths % 2 === 0 ? tenths / 10 : value
      return rounded.toFixed(1) + unit
    }
    scale *= 1000
  }
  return (size / scale).toFixed(1) + 'Z'
}

async function dryRun(
  vfs: Files,
  hub: HfHubClient,
  entries: TreeEntry[],
  cacheDir: PathSpec | undefined,
  mode: string,
): Promise<string> {
  if (mode === 'quiet') return entries.map(({ path }) => path + '\n').join('')
  const folder = repoFolderName(hub.repoId, hub.repoType)
  const rows: { file: string; size: string }[] = []
  let count = 0
  let total = 0
  for (const entry of entries) {
    let size = '-'
    if (!cacheDir || !(await vfs.exists(blobPath(cacheDir, folder, etagOf(entry))))) {
      count++
      total += entry.size ?? 0
      size = sizeText(entry.size ?? 0)
    }
    rows.push({ file: entry.path, size })
  }
  if (mode === 'json') return '[' + rows.map(jsonRow).join(', ') + ']\n'
  const header = `[dry-run] Will download ${String(count)} files (out of ${String(rows.length)}) totalling ${sizeText(total)}.\n`
  if (!rows.length) return header + 'No results found.\n'
  if (mode === 'agent') {
    return header + 'file\tsize\n' + rows.map(({ file, size }) => `${file}\t${size}\n`).join('')
  }
  let width = 4
  let digits = 4
  for (const { file, size } of rows) {
    width = Math.max(width, Array.from(file).length)
    digits = Math.max(digits, size.length)
  }
  return (
    header +
    `${'FILE'.padEnd(width)} ${'SIZE'.padEnd(digits)}\n` +
    `${'-'.repeat(width)} ${'-'.repeat(digits)}\n` +
    rows
      .map(
        ({ file, size }) =>
          `${file}${' '.repeat(width - Array.from(file).length)} ${size.padEnd(digits)}\n`,
      )
      .join('')
  )
}

/** Fetch one file and store it under the workspace directory. */
async function writeFile(
  vfs: Files,
  client: HfHubClient,
  repoPath: string,
  localDir: PathSpec,
): Promise<PathSpec> {
  const url = resolveUrl(client.endpoint, client.repoType, client.repoId, client.revision, repoPath)
  const data = await hubBytes(client.account, url)
  const target = localDir.join(repoPath)
  await ensureDir(vfs, target.parent)
  await vfs.write(target, data)
  return target
}

/**
 * Put one file in the cache and link it into the snapshot.
 *
 * The bytes land once, under their content address, and the snapshot entry is
 * a symlink to them. That is upstream's layout and its whole point: two
 * revisions of an unchanged file share one copy, and a second download of a
 * file already held costs a stat rather than a transfer. mirage can render it
 * because a symlink here is namespace state, so no backend has to support one.
 */
async function cacheFile(
  vfs: Files,
  client: HfHubClient,
  entry: TreeEntry,
  cacheDir: PathSpec,
  folder: string,
  sha: string,
  force: boolean,
): Promise<PathSpec> {
  const etag = etagOf(entry)
  const blob = blobPath(cacheDir, folder, etag)
  if (force || !(await vfs.exists(blob))) {
    const url = resolveUrl(client.endpoint, client.repoType, client.repoId, sha, entry.path)
    const data = await hubBytes(client.account, url)
    await ensureDir(vfs, blob.parent)
    await vfs.write(blob, data)
  }
  const link = snapshotPath(cacheDir, folder, sha, entry.path)
  if (force || !(await vfs.exists(link))) {
    await ensureDir(vfs, link.parent)
    try {
      await vfs.unlink(link)
    } catch (err) {
      if (!isMissingPath(err)) throw err
    }
    await vfs.symlink(link, linkTarget(entry.path, etag))
  }
  return link
}

/** Only releasing an owned lock can start after a line stops. */
async function lockOp(
  vfs: Files,
  op: 'mkdir' | 'rmdir',
  lock: PathSpec,
  report?: OpReport,
): Promise<void> {
  if (op === 'mkdir') await vfs.dispatch('mkdir', lock, [], {}, report)
  else await runLanding(() => vfs.rmdir(lock))
}

/** A non-recursive mkdir also excludes other processes sharing a disk. */
async function acquireRefLock(vfs: Files, lock: PathSpec, report: OpReport): Promise<boolean> {
  for (let attempt = 0; attempt <= REF_LOCK_RETRIES; attempt++) {
    try {
      await lockOp(vfs, 'mkdir', lock, report)
      return true
    } catch (err) {
      if (report.completed || !isEexist(err)) throw err
      if (attempt === REF_LOCK_RETRIES) break
      await (boundSystemClock() ?? new SystemClock()).sleep(0.025 * 2 ** attempt)
    }
  }
  logger.debug?.('hf download: cache ref is busy, skipping update')
  return false
}

/** Serialize the final Hub check and write on the cache mount. */
async function publishRef(
  vfs: Files,
  client: HfHubClient,
  sha: string,
  cacheDir: PathSpec,
  folder: string,
): Promise<void> {
  const ref = refPath(cacheDir, folder, client.revision)
  const lock = refPath(cacheDir, folder, `${client.revision}.lock`)
  await ensureDir(vfs, ref.parent)
  const report = new OpReport()
  let acquired = false
  try {
    acquired = await acquireRefLock(vfs, lock, report)
    if (!acquired) return
    let current: string
    try {
      current = await headCommit(client)
    } catch (err) {
      if (
        !(err instanceof HfHubError) ||
        err.status !== 404 ||
        err.errorCode !== 'RevisionNotFound'
      ) {
        throw err
      }
      logger.debug?.('hf download: revision disappeared before cache ref update')
      return
    }
    if (current === sha) await vfs.write(ref, new TextEncoder().encode(sha))
  } finally {
    // The dispatcher records success before a post-VFS policy can refuse.
    if (acquired || report.completed) {
      await lockOp(vfs, 'rmdir', lock).catch((err: unknown) => {
        if (!isEnoent(err)) throw err
        // Markerless stores cannot retain an empty directory.
        logger.debug?.('hf download: cache lock directory was absent')
      })
    }
  }
}

/** Populate the cache for one revision, bounded the same way. */
async function fetchIntoCache(
  vfs: Files,
  client: HfHubClient,
  sha: string,
  tree: Map<string, TreeEntry>,
  paths: readonly string[],
  cacheDir: PathSpec,
  force: boolean,
  workers: number,
): Promise<[string, PathSpec[]]> {
  const folder = repoFolderName(client.repoId, client.repoType)
  const written = await boundedMap(
    paths,
    async (path) => {
      const entry = tree.get(path)
      if (entry === undefined) throw new Error(`missing tree entry: ${path}`)
      return cacheFile(vfs, client, entry, cacheDir, folder, sha, force)
    },
    workers,
  )
  if (written.length > 0 && client.revision !== sha) {
    await publishRef(vfs, client, sha, cacheDir, folder)
  }
  return [snapshotDir(cacheDir, folder, sha).virtual, written]
}

/**
 * Refuse a line written in upstream's variadic option form.
 *
 * Upstream declares --include and --exclude as `nargs='*'`, so
 * `--include "*.json" "*.txt"` gives both patterns to the flag. mirage's
 * grammar has no variadic option value (POSIX presents multiple
 * option-arguments as one argument, so the spec layer has no shape for it),
 * and the second word lands as a filename operand instead. Since named files
 * win outright, that line would silently look for a file literally called
 * `*.txt` and report no match, so it is refused with the spelling that works.
 *
 * `patterns` is what the option itself received, so the message can show the
 * whole line rewritten rather than the stray word twice.
 */
export function refuseVariadic(
  names: readonly string[],
  flag: string,
  patterns: readonly string[],
): void {
  const stray = names.filter((name) => GLOB_CHARS.some((ch) => name.includes(ch)))
  if (stray.length === 0) return
  const rewritten = [...patterns, ...stray].map((pattern) => `${flag} '${pattern}'`).join(' ')
  throw new UsageError(
    `${flag} takes one pattern per occurrence: write ${rewritten}, ` +
      `not several after one ${flag}`,
  )
}

/**
 * Download every selected file, a bounded number at a time.
 *
 * Upstream downloads with a worker pool for the same reason: a repository is
 * many small files and one round trip each is the whole cost. The bound is the
 * point, not the parallelism, since the Hub rate-limits its resolvers;
 * `--max-workers` names it the way upstream does.
 */
async function fetchAll(
  vfs: Files,
  client: HfHubClient,
  paths: readonly string[],
  localDir: PathSpec,
  workers: number,
): Promise<PathSpec[]> {
  return boundedMap(paths, (path) => writeFile(vfs, client, path, localDir), workers)
}

/** Check the revision and report the Hub's reason for an absence. */
async function refuseAbsent(client: HfHubClient, names: readonly string[]): Promise<void> {
  const absence = await classifyAbsence(client)
  const url = revisionUrl(client)
  if (absence === Absence.REPO) {
    throw new HfHubError(
      `Repository Not Found for url: ${url}.\n` +
        'Please make sure you specified the correct `repo_id` and `repo_type`.\n' +
        'If you are trying to access a private or gated repo, make sure you are authenticated.',
      404,
      'RepoNotFound',
    )
  }
  if (absence === Absence.REVISION) {
    throw new HfHubError(
      `Revision Not Found for url: ${url}.\nInvalid rev id: ${client.revision}`,
      404,
      'RevisionNotFound',
    )
  }
  const first = names[0]
  if (first !== undefined) {
    const missing = resolveUrl(
      client.endpoint,
      client.repoType,
      client.repoId,
      client.revision,
      first,
    )
    throw new HfHubError(`Entry Not Found for url: ${missing}.`, 404, 'EntryNotFound')
  }
}

/**
 * Download files from a repository into the workspace.
 *
 * Only a dry run needs no destination. A workspace has no home
 * directory to supply the default Hugging Face cache.
 */
export async function downloadCmd(
  client: HfAccountClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  requireOperands(texts, ['repo_id'])
  const fl = new FlagView(ctx.flags, ctx.spec)
  const mode = outputFormat(fl)
  const [repoId, ...names] = texts
  const include = fl.asList('include')
  const exclude = fl.asList('exclude')
  const folder = names.find((name) => name.endsWith('/'))
  if (folder !== undefined && (include.length > 0 || exclude.length > 0)) {
    const flag = include.length > 0 ? '--include' : '--exclude'
    const extra = include.length > 0 ? '' : ' with `--exclude`'
    throw new UsageError(
      `Error: Cannot combine subfolder argument ('${folder}') with \`${flag}\`. ` +
        `Please use \`--include "${folder}*"\`${extra} instead.`,
      1,
    )
  }
  const dry = fl.asBool('dry_run')
  const localDir = fl.asPath('local_dir')
  const cacheWord = cacheRoot(ctx.env ?? {})
  const cacheDir =
    fl.asPath('cache_dir') ??
    (cacheWord ? PathSpec.fromStrPath(cacheWord, undefined, ctx.cwd) : undefined)
  if (!dry && localDir === undefined && cacheDir === undefined) {
    throw new UsageError(
      'nothing to download into: pass --local-dir, or --cache-dir (or set ' +
        'HF_HUB_CACHE / HF_HOME), since a workspace has no home directory to ' +
        'default a cache under',
    )
  }
  const vfs = ctx.vfs
  if (vfs === undefined) {
    throw new UsageError('hf download needs a workspace to write into')
  }
  if (include.length > 0) refuseVariadic(names, '--include', include)
  if (exclude.length > 0) refuseVariadic(names, '--exclude', exclude)
  const hub = hubFor(client, repoId ?? '', repoTypeOf(fl), fl.asStr('revision'))
  let tree: Map<string, TreeEntry>
  let sha = hub.revision
  try {
    // Pin the cache listing and blob reads to the same commit.
    if (!dry && localDir === undefined) sha = (await headCommit(hub)) || hub.revision
    tree = await fetchRepoTree(hub, sha)
  } catch (err) {
    if (err instanceof HfHubError && ABSENT_STATUSES.has(err.status)) await refuseAbsent(hub, [])
    throw err
  }
  const paths = selected(tree, names, include, exclude)
  const single = singleFile(names)
  if (paths.length === 0 && (single || tree.size === 0))
    await refuseAbsent(hub, single ? names : [])
  let workers = fl.asInt('max_workers', MAX_DOWNLOAD_WORKERS)
  if (workers < 1) {
    // Upstream fetches one named file without a pool and hands any other
    // download to a thread pool, which refuses a size under 1.
    if (!single) {
      throw new UsageError(MAX_WORKERS_REFUSAL, 1)
    }
    workers = 1
  }
  const force = fl.asBool('force_download')
  if (dry) {
    const entries = paths.map((path) => {
      const entry = tree.get(path)
      if (entry === undefined) throw new Error(`missing tree entry: ${path}`)
      return entry
    })
    return textOut(await dryRun(vfs, hub, entries, localDir || force ? undefined : cacheDir, mode))
  }
  let base: string
  let written: PathSpec[]
  if (localDir !== undefined) {
    // A named local directory downloads straight into it, with no cache in
    // between; that is what upstream does too, which is why --force-download
    // only means anything in cache mode.
    base = localDir.virtual
    written = await fetchAll(vfs, hub, paths, localDir, workers)
  } else {
    ;[base, written] = await fetchIntoCache(
      vfs,
      hub,
      sha,
      tree,
      paths,
      cacheDir ?? PathSpec.fromStrPath('/'),
      force,
      workers,
    )
  }
  let path = single ? (written[0]?.virtual ?? base) : base
  const root = localDir ?? cacheDir
  if (root && (single || !localDir) && !root.rawPath.startsWith('/')) {
    const suffix = path.slice(root.virtual.length).replace(/^\/+/, '')
    path = [...root.rawPath.split('/'), suffix].filter((part) => part && part !== '.').join('/')
  }
  const [out, io] = textOut(resultText(mode, 'Downloaded', { path }))
  io.records = written.map((path): PathRecord => ({ path, run: 0 }))
  return [out, io]
}
