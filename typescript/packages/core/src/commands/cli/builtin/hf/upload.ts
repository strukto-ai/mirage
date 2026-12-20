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

// Warns as huggingface_hub 1.16.4's `hf upload` does (Apache-2.0; see
// licenses/third_party/huggingface_hub.txt).

import type { CommandFnResult, Context } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/index.ts'
import type { Files } from '../../../../workspace/files.ts'
import { FileType, PathSpec } from '../../../../types.ts'
import { fsStrerror, isEnotdir, isMissingPath } from '../../../../errors/fs.ts'
import { shellQuote } from '../../../../utils/quote.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { type HfAccountAccessor, hubFor } from '../../../../accessor/hf_hub.ts'
import { createRepo } from '../../../../core/hf_hub/admin.ts'
import { repoUrl } from '../../../../core/hf_hub/client.ts'
import { commit, type Addition } from '../../../../core/hf_hub/commit.ts'
import {
  DEFAULT_COMMIT_MESSAGE,
  DEFAULT_IGNORE_PATTERNS,
  EMPTY_COMMIT_WARNING,
} from '../../../../core/hf_hub/constants.ts'
import { fetchRepoTree } from '../../../../core/hf_hub/tree.ts'
import { deletionsFor, filterRepoPaths, repoFiles } from './selection.ts'
import { repoTypeOf, requireOperands, requireToken, textOut } from './accessor.ts'
import { refuseVariadic } from './download.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { posixPhrase } from '../../../../errors/posix.ts'

/**
 * Read workspace files as additions relative to the source.
 * Walk one level at a time so symlink targets outside `local` retain the
 * names reached through the source directory. Report whether the source
 * was a directory, which determines the destination semantics.
 */
async function collect(
  vfs: Files,
  local: PathSpec,
): Promise<{ rows: Addition[]; fromDir: boolean }> {
  if ((await vfs.stat(local)).type !== FileType.DIRECTORY) {
    const data = await vfs.read(local)
    const name = rstripSlash(local.virtual)
    return {
      rows: [{ path: name.slice(name.lastIndexOf('/') + 1), data: data }],
      fromDir: false,
    }
  }
  const rows: Addition[] = []
  const pending: [PathSpec, string][] = [[local, '']]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [current, prefix] = next
    const entries = await vfs.readdir(current)
    for (const entry of entries) {
      const child = current.join(entry)
      const leaf = rstripSlash(child.virtual)
      const name = `${prefix}${leaf.slice(leaf.lastIndexOf('/') + 1)}`
      if ((await vfs.stat(child)).type === FileType.DIRECTORY) {
        pending.push([child, `${name}/`])
        continue
      }
      const data = await vfs.read(child)
      rows.push({ path: name, data: data })
    }
  }
  return {
    rows: rows.sort((a, b) => compareCodePoints(a.path, b.path)),
    fromDir: true,
  }
}

/** Apply the line's --include and --exclude globs. */
export function keep(
  rows: Addition[],
  include: readonly string[],
  exclude: readonly string[],
): Addition[] {
  const kept = new Set(
    filterRepoPaths(
      rows.map((row) => row.path),
      include,
      exclude,
    ),
  )
  return rows.filter((row) => kept.has(row.path))
}

/** Normalize an upload destination; `.` means the repository root. */
export function inRepoBase(value: string): string {
  const cleaned = value.trim()
  if (cleaned === '') return ''
  const parts: string[] = []
  for (const part of cleaned.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.pop() === undefined) {
        throw new UsageError(`path_in_repo must stay inside the repository: ${value}`)
      }
      continue
    }
    parts.push(part)
  }
  return parts.join('/')
}

/** Collect the upload's files, refusing a source that does not exist. */
async function sourceFiles(
  vfs: Files,
  source: PathSpec,
  named: boolean,
): Promise<{ rows: Addition[]; fromDir: boolean }> {
  try {
    return await collect(vfs, source)
  } catch (err) {
    if (!isMissingPath(err) && !isEnotdir(err)) throw err
    throw new UsageError(
      named
        ? `${shellQuote(source.rawPath)}: ${fsStrerror(err) ?? posixPhrase('ENOENT')}`
        : `'${source.rawPath}' is not a local file or folder. Please set local_path explicitly.`,
    )
  }
}

/**
 * Give each collected file its path in the repository. Folder contents spread
 * under path_in_repo; a single file lands at it. Upstream applies filters only
 * to folders.
 */
function placed(
  collected: { rows: Addition[]; fromDir: boolean },
  base: string,
  include: readonly string[],
  exclude: readonly string[],
): Addition[] {
  if (!collected.fromDir) {
    return collected.rows.map(({ path, data }) => ({ path: base || path, data }))
  }
  return keep(collected.rows, include, [...exclude, ...DEFAULT_IGNORE_PATTERNS]).map((row) => ({
    path: base === '' ? row.path : `${base}/${row.path}`,
    data: row.data,
  }))
}

/** Upload a workspace file or folder to a repository, as one commit. */
export async function uploadCmd(
  accessor: HfAccountAccessor,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  requireOperands(texts, ['repo_id'])
  requireToken(accessor, 'upload')
  const fl = new FlagView(ctx.flags, ctx.spec)
  const vfs = ctx.vfs
  if (vfs === undefined) {
    throw new UsageError('hf upload needs a workspace to read from')
  }
  const repoId = texts[0] ?? ''
  // LOCAL_PATH is path-typed, so the parser resolved it against the cwd;
  // without one, upstream's `_resolve_upload_paths` reads the file or folder
  // named after the repository (`hf upload acme/model` reads `./model`) and
  // refuses when there is none.
  const source =
    paths[0] ?? PathSpec.fromStrPath(repoId.slice(repoId.lastIndexOf('/') + 1), undefined, ctx.cwd)
  const operands = [...paths.map((path) => path.rawPath), ...texts.slice(1)]
  const include = fl.asList('include')
  const exclude = fl.asList('exclude')
  const deletions = fl.asList('delete')
  const patternFlags: [string, readonly string[]][] = [
    ['--include', include],
    ['--exclude', exclude],
    ['--delete', deletions],
  ]
  for (const [flag, patterns] of patternFlags) {
    if (patterns.length > 0) refuseVariadic(operands, flag, patterns)
  }
  const inRepo = texts[1] ?? ''
  const collected = await sourceFiles(vfs, source, paths.length > 0)
  const base = inRepoBase(inRepo)
  const additions = placed(collected, base, include, exclude)
  let warnings = ''
  for (const [flag, patterns] of patternFlags) {
    if (patterns.length > 0 && !collected.fromDir) {
      warnings += `Ignoring ${flag} since a single file is uploaded.\n`
    }
  }
  const repoType = repoTypeOf(fl)
  // Upstream creates the repository if it is missing and ignores --private
  // when it already exists, so the flag picks the visibility of one this line
  // brings into being rather than changing an existing repository's.
  await createRepo(accessor, repoId, {
    repoType,
    private: fl.asBool('private'),
    existOk: true,
  })
  const hub = hubFor(accessor, repoId, repoType, fl.asStr('revision'))
  // For a folder the --delete patterns match the repo's files under
  // `path_in_repo`, and a file this commit re-adds is not deleted first. A
  // commit that would change nothing is skipped, with upstream's create_commit
  // warning.
  const added = new Set(additions.map((add) => add.path))
  const doomed =
    collected.fromDir && deletions.length > 0
      ? deletionsFor(repoFiles(await fetchRepoTree(hub)), deletions, base).filter(
          (path) => !added.has(path),
        )
      : []
  const message = fl.asStr('commit_message')
  const reply = await commit(hub, {
    additions,
    deletions: doomed,
    message: message === undefined || message === '' ? DEFAULT_COMMIT_MESSAGE : message,
    description: fl.asStr('commit_description', ''),
    createPr: fl.asBool('create_pr'),
  })
  if (reply === undefined) warnings += EMPTY_COMMIT_WARNING
  const home = repoUrl(hub.endpoint, hub.repoType, repoId)
  const url = rstripSlash(`${home}/tree/${hub.revision}/${base}`)
  return textOut(`${url}\n`, warnings)
}
