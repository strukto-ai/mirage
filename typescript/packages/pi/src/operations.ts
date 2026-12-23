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

import { isUtf8 } from 'node:buffer'
import type {
  BashOperations,
  EditOperations,
  FindOperations,
  GrepOperations,
  LsOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import type { Files } from '@struktoai/mirage-core/workspace/files'
import { FileVersionTracker } from '@struktoai/mirage-core/workspace/agent/file_version'
import { decode, decisionLine } from '@struktoai/mirage-core/workspace/agent/io_text'
import { ensureParents } from '@struktoai/mirage-core/workspace/agent/operations'
import type { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type { ExecuteResult } from '@struktoai/mirage-core/workspace/workspace/types'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'
import picomatch from 'picomatch'

/**
 * Options for `mirageOperations`: `staleWriteProtection` (default `true`)
 * and `sessionId`, the Mirage session the operations act as.
 */
export interface MirageOperationsOptions {
  staleWriteProtection?: boolean
  /**
   * The session the operations act as, so its profile judges every
   * call; the workspace's default session when absent.
   */
  sessionId?: string
}

/**
 * The operations `mirageOperations` returns, one per Pi tool: `read`,
 * `write`, `edit`, `bash`, `grep`, `find` and `ls`.
 */
export interface MirageOperationsBundle {
  read: ReadOperations
  write: WriteOperations
  edit: EditOperations
  bash: BashOperations
  grep: GrepOperations
  find: FindOperations
  ls: LsOperations
}

async function walkDirectory(
  vfs: Files,
  dir: string,
  cwdPrefix: string,
  matcher: (relativePath: string) => boolean,
  opts: {
    ignoreMatchers: ((path: string) => boolean)[]
    limit: number
  },
  results: string[],
): Promise<void> {
  if (results.length >= opts.limit) return
  const entries = await vfs.readdir(dir)
  for (const full of entries) {
    if (results.length >= opts.limit) return
    const rel = full.startsWith(cwdPrefix) ? full.slice(cwdPrefix.length) : full
    if (opts.ignoreMatchers.some((m) => m(rel))) continue
    const isDir = await vfs.isDir(full)
    if (matcher(rel)) results.push(full)
    if (isDir) await walkDirectory(vfs, full, cwdPrefix, matcher, opts, results)
  }
}

/**
 * Returns the lower-level `{ read, write, edit, bash, grep, find, ls }`
 * operation bundle backed by `ws`, for wiring Pi tools by hand.
 */
export function mirageOperations(
  ws: Workspace,
  options: MirageOperationsOptions = {},
): MirageOperationsBundle {
  return bindOperations(ws, options).operations
}

export function bindOperations(
  ws: Workspace,
  options: MirageOperationsOptions,
): { operations: MirageOperationsBundle; versions: FileVersionTracker } {
  const sessionId = options.sessionId
  const versions = new FileVersionTracker(
    sessionId === undefined ? ws.vfs : new Session(ws, sessionId).vfs,
    options.staleWriteProtection ?? true,
  )
  const vfs = versions.vfs
  const read: ReadOperations = {
    readFile: async (absolutePath: string) => {
      const file = await versions.read(absolutePath)
      if (isUtf8(file.data)) file.markSeen()
      return Buffer.from(file.data)
    },
    access: async (absolutePath: string) => {
      await vfs.stat(absolutePath)
    },
  }

  const write: WriteOperations = {
    writeFile: async (absolutePath: string, content: string) => {
      const [failure] = await versions.batchWrite([[absolutePath, content]])
      if (failure) throw failure
    },
    mkdir: async (dir: string) => {
      await ensureParents(vfs, dir)
      if (await vfs.exists(dir)) return
      try {
        await vfs.mkdir(dir)
      } catch (err) {
        if (!(await vfs.isDir(dir))) throw err
      }
    },
  }

  const editVersions = new Map<string, string>()
  const edit: EditOperations = {
    readFile: async (absolutePath: string) =>
      Buffer.from(await versions.readForEdit(absolutePath, editVersions)),
    writeFile: async (absolutePath: string, content: string) => {
      const [failure] = await versions.batchWrite([[absolutePath, content]], editVersions)
      if (failure) throw failure
    },
    access: read.access,
  }

  const bash: BashOperations = {
    exec: async (command, cwd, options) => {
      const timeoutSignal =
        options.timeout !== undefined && options.timeout > 0
          ? AbortSignal.timeout(options.timeout * 1000)
          : undefined
      const signal =
        options.signal !== undefined && timeoutSignal !== undefined
          ? AbortSignal.any([options.signal, timeoutSignal])
          : (options.signal ?? timeoutSignal)
      let result: ExecuteResult
      try {
        const execution = await ws.shell(command, {
          stream: true,
          cwd,
          ...(signal === undefined ? {} : { signal }),
          ...(sessionId === undefined ? {} : { sessionId }),
        })
        try {
          for await (const { data } of execution.events)
            options.onData(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
          result = await execution.wait()
        } finally {
          await execution.close()
        }
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw new Error('aborted')
        }
        if (timeoutSignal?.aborted === true) {
          throw new Error('timeout:' + String(options.timeout))
        }
        throw error
      }
      // The record, described once, after what was just streamed.
      const why = decisionLine(result.decision)
      if (why.length > 0) options.onData(Buffer.from(why))
      return { exitCode: result.exitCode }
    },
  }

  const grep: GrepOperations = {
    isDirectory: async (absolutePath: string) => vfs.isDir(absolutePath),
    readFile: async (absolutePath: string) => decode((await versions.read(absolutePath)).data),
  }

  const find: FindOperations = {
    exists: async (absolutePath: string) => vfs.exists(absolutePath),
    glob: async (pattern, cwd, options) => {
      const matcher = picomatch(pattern, { dot: false })
      const ignoreMatchers = options.ignore.map((p) => picomatch(p, { dot: false }))
      const root = rstripSlash(cwd) || '/'
      const cwdPrefix = root === '/' ? '/' : `${root}/`
      const results: string[] = []
      await walkDirectory(
        vfs,
        root,
        cwdPrefix,
        matcher,
        { ignoreMatchers, limit: options.limit },
        results,
      )
      return results
    },
  }

  const ls: LsOperations = {
    exists: async (absolutePath: string) => vfs.exists(absolutePath),
    stat: async (absolutePath: string) => {
      const isDir = await vfs.isDir(absolutePath)
      return { isDirectory: () => isDir }
    },
    readdir: async (absolutePath: string) => {
      const entries = await vfs.readdir(absolutePath)
      const prefix = absolutePath === '/' ? '/' : `${rstripSlash(absolutePath)}/`
      return entries.map((e) => (e.startsWith(prefix) ? e.slice(prefix.length) : e))
    },
  }

  return { operations: { read, write, edit, bash, grep, find, ls }, versions }
}
