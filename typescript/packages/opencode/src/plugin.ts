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
import { ensureParents } from '@struktoai/mirage-core/workspace/agent/operations'
import { tool, type Plugin, type ToolContext, type ToolDefinition } from '@opencode-ai/plugin'
import type { Workspace } from '@struktoai/mirage-node'
import { encodeBase64 } from '@struktoai/mirage-core/stdlib/base64'
import { singleQuote } from '@struktoai/mirage-core/utils/quote'
import { FileVersionTracker } from '@struktoai/mirage-core/workspace/agent/file_version'
import { Session } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { readWorkspaceFile } from '@struktoai/mirage-core/workspace/agent/read_file'
import { replaceText, withDecision } from '@struktoai/mirage-core/workspace/agent/io_text'

const z = tool.schema

/**
 * A function that picks the workspace for a tool call from its OpenCode
 * `ToolContext`.
 */
export type WsResolver = (ctx: ToolContext) => Workspace | Promise<Workspace>

/**
 * A workspace, or a `WsResolver` that picks one per tool call.
 */
export type WsLike = Workspace | WsResolver

/**
 * Options for `mirageTools` and `miragePlugin`: `staleWriteProtection`
 * (default `true`) and `sessionId`, the Mirage session every tool acts as.
 */
export interface MirageOpenCodeOptions {
  staleWriteProtection?: boolean
  /**
   * The mirage session the tools act as, so its profile judges every
   * call; the workspace's default session when absent.
   */
  sessionId?: string
}

type SessionTrackers = Map<string, FileVersionTracker>

function isResolver(ws: WsLike): ws is WsResolver {
  return typeof ws === 'function'
}

async function resolveWs(ws: WsLike, ctx: ToolContext): Promise<Workspace> {
  return isResolver(ws) ? ws(ctx) : ws
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function trackerFor(
  trackers: WeakMap<Workspace, SessionTrackers>,
  ws: Workspace,
  ctx: ToolContext,
  enabled: boolean,
  sessionId: string | undefined,
): FileVersionTracker {
  let sessions = trackers.get(ws)
  if (sessions === undefined) {
    sessions = new Map<string, FileVersionTracker>()
    trackers.set(ws, sessions)
  }
  let tracker = sessions.get(ctx.sessionID)
  if (tracker === undefined) {
    tracker = new FileVersionTracker(
      sessionId === undefined ? ws.vfs : new Session(ws, sessionId).vfs,
      enabled,
    )
    sessions.set(ctx.sessionID, tracker)
  }
  return tracker
}

/**
 * Returns OpenCode tool definitions for `read`, `write`, `edit`, `ls`,
 * `bash`, `glob` and `grep`, backed by `ws`.
 */
export function mirageTools(
  ws: WsLike,
  options: MirageOpenCodeOptions = {},
): Record<string, ToolDefinition> {
  const trackers = new WeakMap<Workspace, SessionTrackers>()
  const staleWriteProtection = options.staleWriteProtection ?? true
  const sessionId = options.sessionId
  const shellOptions = sessionId === undefined ? {} : { sessionId }
  const read = tool({
    description:
      'Read a file. Returns UTF-8 text for source/data files, attaches PDFs and images for multimodal models, and returns metadata for other binary files.',
    args: {
      filePath: z.string().describe('Absolute path of the file to read.'),
    },
    execute: async ({ filePath }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const versions = trackerFor(trackers, w, ctx, staleWriteProtection, sessionId)
      try {
        let file: Awaited<ReturnType<typeof versions.read>> | undefined
        const result = await readWorkspaceFile(versions.vfs, filePath, async (path) => {
          file = await versions.read(path)
          return file.data
        })
        if (result.kind === 'text') {
          if (file && isUtf8(file.data)) file.markSeen()
          return result.content
        }
        if (result.kind === 'image' || result.kind === 'file') {
          const filename = result.path.split('/').pop() ?? result.path
          const encoded = encodeBase64(result.data)
          file?.markSeen()
          return {
            output: `${result.path} (${result.mimeType}, ${String(result.bytes)} bytes)`,
            attachments: [
              {
                type: 'file' as const,
                mime: result.mimeType,
                url: `data:${result.mimeType};base64,${encoded}`,
                filename,
              },
            ],
          }
        }
        return result.note
      } catch (err) {
        return `Error: ${errMsg(err)}`
      }
    },
  })

  const write = tool({
    description: 'Write content to a file. Creates missing parent directories.',
    args: {
      filePath: z.string().describe('Absolute path of the file to write.'),
      content: z.string().describe('UTF-8 text content to write.'),
    },
    execute: async ({ filePath, content }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const versions = trackerFor(trackers, w, ctx, staleWriteProtection, sessionId)
      try {
        await ensureParents(versions.vfs, filePath)
        const [failure] = await versions.batchWrite([[filePath, content]])
        if (failure) throw failure
        return `Wrote ${String(content.length)} bytes to ${filePath}`
      } catch (err) {
        return `Error: ${errMsg(err)}`
      }
    },
  })

  const edit = tool({
    description:
      'Replace a string inside an existing file. Errors if the string appears more than once unless replaceAll is true.',
    args: {
      filePath: z.string().describe('Absolute path of the file to edit.'),
      oldString: z.string().describe('The exact string to replace.'),
      newString: z.string().describe('The replacement string.'),
      replaceAll: z
        .boolean()
        .optional()
        .describe('Replace every occurrence rather than requiring a unique match.'),
    },
    execute: async ({ filePath, oldString, newString, replaceAll }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const versions = trackerFor(trackers, w, ctx, staleWriteProtection, sessionId)
      const editVersions = new Map<string, string>()
      let current: string
      try {
        current = await versions.readForEdit(filePath, editVersions)
      } catch (err) {
        if (await versions.vfs.exists(filePath)) return `Error: ${errMsg(err)}`
        return `Error: file '${filePath}' not found`
      }
      const [next, count] = replaceText(current, oldString, newString, replaceAll === true)
      if (count === 0) {
        return `Error: string not found in file: '${oldString}'`
      }
      if (count > 1 && replaceAll !== true) {
        return `Error: string '${oldString}' appears ${String(count)} times. Use replaceAll=true`
      }
      try {
        const [failure] = await versions.batchWrite([[filePath, next]], editVersions)
        if (failure) throw failure
      } catch (err) {
        return `Error: ${errMsg(err)}`
      }
      const occurrences = replaceAll === true ? count : 1
      return `Edited ${filePath} (${String(occurrences)} occurrence${occurrences === 1 ? '' : 's'})`
    },
  })

  const ls = tool({
    description: 'List entries of a directory.',
    args: {
      path: z.string().describe('Absolute directory path.'),
    },
    execute: async ({ path }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const vfs = trackerFor(trackers, w, ctx, staleWriteProtection, sessionId).vfs
      let entries: string[]
      try {
        entries = await vfs.readdir(path)
      } catch (err) {
        return `Error: ${errMsg(err)}`
      }
      const lines: string[] = []
      for (const entry of entries) {
        const isDir = await vfs.isDir(entry)
        lines.push(isDir ? `${entry}/` : entry)
      }
      return lines.join('\n')
    },
  })

  const bash = tool({
    description: 'Execute a shell command and return stdout, stderr, and exit code.',
    args: {
      command: z.string().describe('The shell command to execute.'),
    },
    execute: async ({ command }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const io = await w.shell(command, { ...shellOptions, signal: ctx.abort })
      const parts: string[] = []
      if (io.stdoutText.length > 0) parts.push(io.stdoutText)
      if (io.stderrText.length > 0) parts.push(io.stderrText)
      return withDecision(parts.join('\n'), io.decision).trim()
    },
  })

  const glob = tool({
    description: 'Find files matching a name pattern.',
    args: {
      pattern: z.string().describe('Filename pattern (e.g. "*.ts").'),
      path: z.string().optional().describe('Directory to search under. Defaults to /.'),
    },
    execute: async ({ pattern, path }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const root = path ?? '/'
      const io = await w.shell(`find ${singleQuote(root)} -name ${singleQuote(pattern)}`, {
        ...shellOptions,
        signal: ctx.abort,
      })
      return io.stdoutText.trim()
    },
  })

  const grep = tool({
    description: 'Search for a regex pattern in files.',
    args: {
      pattern: z.string().describe('Pattern to search for.'),
      path: z.string().optional().describe('Directory or file to search under. Defaults to /.'),
    },
    execute: async ({ pattern, path }, ctx) => {
      const w = await resolveWs(ws, ctx)
      const root = path ?? '/'
      const io = await w.shell(`grep -rn -e ${singleQuote(pattern)} ${singleQuote(root)}`, {
        ...shellOptions,
        signal: ctx.abort,
      })
      return io.stdoutText.trim()
    },
  })

  return { read, write, edit, ls, bash, glob, grep }
}

/**
 * Returns a native OpenCode plugin whose tools are `mirageTools(ws, options)`.
 */
export function miragePlugin(ws: WsLike, options: MirageOpenCodeOptions = {}): Plugin {
  return () => Promise.resolve({ tool: mirageTools(ws, options) })
}
