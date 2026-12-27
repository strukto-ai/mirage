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

import { readFile } from 'node:fs/promises'
import { buffer } from 'node:stream/consumers'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import { isRecord } from '@struktoai/mirage-core/utils/records'
import { parseSource } from '@struktoai/mirage-core/workspace/code_mode/input'
import type { ToolMatch, ToolSourceSummary } from '@struktoai/mirage-core/workspace/tools/types'
import type { Command } from 'commander'
import { makeClient } from './client.ts'
import { resolveWorkspace, WORKSPACE, SESSION } from './settings.ts'
import { emit, fail, formatTable, handleList, handleResponse } from './output.ts'
import { loadConfigArgument } from './workspace.ts'

const logger = getLogger('mirage.cli.tools')

interface Target {
  /** The workspace; the current one when left out. */
  workspace?: string
  session?: string
}

async function toolRequest(
  method: 'GET' | 'POST' | 'DELETE',
  target: Target,
  route = '',
  body?: Record<string, unknown>,
): Promise<Response> {
  const workspace = resolveWorkspace(target.workspace)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const query =
    target.session === undefined ? '' : `?session_id=${encodeURIComponent(target.session)}`
  const suffix = route === '' ? '' : `/${encodeURIComponent(route)}`
  const path = `/v1/workspaces/${encodeURIComponent(workspace)}/tools${suffix}${query}`
  return c.request(method, path, body === undefined ? {} : { body: JSON.stringify(body) })
}

/**
 * Run one tool through the daemon's route and print its answer: JSON, or
 * the tool's text on a terminal. Exits 1 when the tool failed.
 */
async function callTool(
  target: Target,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  const response = (await handleResponse(await toolRequest('POST', target, name, args))) as {
    text: string
    is_error: boolean
  }
  emit(response, (r) => r.text)
  if (response.is_error) process.exitCode = 1
}

function finiteNumber(_key: string, value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite number')
  return value
}

async function jsonInput(source: string, option: string, command: Command): Promise<unknown> {
  let text = ''
  try {
    text =
      source === '-'
        ? (await buffer(process.stdin)).toString('utf-8')
        : await readFile(source, 'utf-8')
  } catch (err) {
    command.error(
      `error: ${option}: cannot read ${source}: ${err instanceof Error ? err.message : String(err)}`,
      { exitCode: 2 },
    )
  }
  try {
    return JSON.parse(text, finiteNumber) as unknown
  } catch {
    command.error(`error: ${option}: invalid JSON`, { exitCode: 2 })
  }
}

export async function jsonList(
  source: string,
  option: string,
  command: Command,
): Promise<unknown[]> {
  const value = await jsonInput(source, option, command)
  if (!Array.isArray(value)) command.error(`error: ${option} takes a JSON list`, { exitCode: 2 })
  return value as unknown[]
}

function formatSources(items: ToolSourceSummary[]): string {
  return formatTable(
    ['NAME', 'KIND', 'CLI', 'MCP', 'CODE MODE'],
    items.map((item) => [
      item.name,
      item.kind,
      item.cli ?? '-',
      item.mcp ? 'yes' : '-',
      item.code_mode ? 'yes' : '-',
    ]),
  )
}

function formatMatches(items: ToolMatch[]): string {
  if (items.length === 0) return 'No matching tools.'
  return items
    .map((item) => {
      const lines = [`${item.source}  ${item.description}`]
      if (item.cli !== undefined) lines.push(`  CLI  ${item.cli}`)
      if (item.mcp !== undefined) lines.push(`  MCP  ${item.mcp}`)
      if (item.code_mode?.monty !== undefined) lines.push(`  Monty  ${item.code_mode.monty}`)
      if (item.code_mode?.quickjs !== undefined) lines.push(`  QuickJS  ${item.code_mode.quickjs}`)
      lines.push(`  Read-only hint  ${item.readOnlyHint ? 'yes' : 'no'}`)
      lines.push(`  Input  ${JSON.stringify(item.inputSchema)}`)
      if (item.outputSchema !== undefined)
        lines.push(`  Output  ${JSON.stringify(item.outputSchema)}`)
      return lines.join('\n')
    })
    .join('\n\n')
}

function toolCommand(program: Command, name: string, description: string): Command {
  return program
    .command(name)
    .description(description)
    .option(...WORKSPACE)
    .option(...SESSION)
}

export function app(parent: Command): void {
  const program = parent
    .command('tools')
    .description('Manage workspace tools and run them in a session.')
  program
    .command('add')
    .description('Add tools to a running workspace.')
    .requiredOption(
      '-f, --file <file>',
      'YAML or JSON tools mapping with a source and optional interfaces for each tool',
    )
    .option(...WORKSPACE)
    .action(addCmd)
  program
    .command('remove')
    .description('Remove a tool source from a running workspace.')
    .argument('<name>', 'Source name shown by tools list')
    .option(...WORKSPACE)
    .action(removeCmd)
  toolCommand(program, 'list', 'List tool sources available to this session.').action(listCmd)
  toolCommand(
    program,
    'search',
    'Find operations, schemas and read-only hints. Combine filters to match any.',
  )
    .argument('<query>', 'Text to find in tool names and descriptions')
    .option('--cli', 'Show CLI commands')
    .option('--mcp', 'Show direct MCP tools')
    .option('--code_mode', 'Show Code Mode functions')
    .option('--limit <n>', 'Maximum matches (1-100, default 8)')
    .action(searchCmd)
  toolCommand(program, 'call', 'Call an operation by its MCP name.')
    .argument('<name>', 'MCP name shown by search --mcp')
    .option('--input <file>', 'JSON object from a file or - for stdin. Defaults to {}')
    .action(callCmd)
  toolCommand(program, 'shell', 'Run a command line and read its output as the agent does.')
    .argument('<command>', 'The command line to run')
    .action(shellCmd)
  toolCommand(program, 'read', 'Read a file with line numbers.')
    .argument('<path>', 'File to read')
    .option('--offset <n>', 'Line to start at (0-based)', Number)
    .option('--limit <n>', 'Most lines to return', Number)
    .action(readCmd)
  toolCommand(
    program,
    'write',
    'Write a file, or several with --files; an existing one must be read in full first.',
  )
    .argument('[path]', 'File to write')
    .option('--content <text>', 'Text to write; stdin when absent')
    .option(
      '--files <file>',
      'A JSON list of {path, content} to write in one call, read from this file or - for stdin, in place of PATH',
    )
    .action(writeCmd)
  toolCommand(
    program,
    'edit',
    'Replace a string in an existing file, or make several edits with --edits.',
  )
    .argument('[path]', 'File to edit')
    .argument('[old]', 'The exact text to replace')
    .argument('[new]', 'The text to put in its place')
    .option('--replace-all', 'Replace every occurrence')
    .option(
      '--edits <file>',
      'A JSON list of {path, old_string, new_string, replace_all} to make in one call, read from this file or - for stdin, in place of the arguments',
    )
    .action(editCmd)
  toolCommand(program, 'ls', 'List a directory.')
    .argument('<path>', 'Directory to list')
    .action(lsCmd)
  toolCommand(program, 'grep', 'Search files recursively, as grep -rn does.')
    .argument('<pattern>', 'Regular expression to search for')
    .argument('<path>', 'File or directory to search under')
    .option('-i, --ignore-case', 'Match case-insensitively')
    .option('-F, --fixed-strings', 'Read the pattern as a literal string')
    .option('--include <glob>', 'Search only files whose name matches the glob')
    .option('-C, --context <n>', 'Lines of context around each match', Number)
    .option('-l, --files-with-matches', 'Print only the names of matching files')
    .option('-c, --count', 'Print only a count of matching lines per file')
    .option('-m, --max-count <n>', 'Stop each file after this many matches', Number)
    .action(grepCmd)
  toolCommand(program, 'glob', 'Find files whose path matches a pattern.')
    .argument('<pattern>', 'Pathname pattern such as **/*.py')
    .argument('[path]', 'Directory a relative pattern is matched under', '/')
    .action(globCmd)
  toolCommand(program, 'code_execute', 'Run a program and read what it prints.')
    .argument('[runtime]', 'Choose monty (Python) or quickjs (JavaScript) when both are available')
    .option('--code <text>', 'Program text. Reads stdin if omitted')
    .option('--yield-time-ms <ms>', YIELD_TIME, cellInteger)
    .option('--max-output-tokens <n>', 'Limit output tokens in this response', cellInteger)
    .action(codeExecuteCmd)
  toolCommand(program, 'code_wait', 'Read new output from a Code Mode cell in this session.')
    .argument('<cell_id>', 'Cell ID from code_execute')
    .option('--yield-time-ms <ms>', YIELD_TIME, cellInteger)
    .option('--max-tokens <n>', 'Limit output tokens in this response', cellInteger)
    .option('--terminate', 'Stop this cell')
    .action(codeWaitCmd)
}

async function addCmd(opts: Target & { file: string }): Promise<void> {
  const body = await loadConfigArgument(opts.file)
  if (
    Object.keys(body).length !== 1 ||
    !isRecord(body.tools) ||
    Object.keys(body.tools).length === 0
  )
    fail('expected a file with only a nonempty tools mapping', 2)
  await handleResponse(await toolRequest('POST', opts, '', body))
}

async function removeCmd(name: string, opts: Target): Promise<void> {
  if (name === '' || name === '.' || name === '..' || name.includes('/'))
    fail('invalid tool source name', 2)
  await handleResponse(await toolRequest('DELETE', opts, name))
}

async function listCmd(opts: Target): Promise<void> {
  emit((await handleList(await toolRequest('GET', opts))) as ToolSourceSummary[], formatSources)
}

async function searchCmd(
  query: string,
  opts: Target & { cli?: boolean; mcp?: boolean; code_mode?: boolean; limit?: string },
  command: Command,
): Promise<void> {
  if (query.trim() === '' || Array.from(query).length > 256) {
    command.error('error: QUERY: use 1 to 256 characters', { exitCode: 2 })
  }
  const { cli, mcp, code_mode } = opts
  let limit: number | undefined
  if (opts.limit !== undefined) {
    limit = Number(opts.limit)
    if (!/^\+?\d+$/.test(opts.limit) || limit < 1 || limit > 100) {
      command.error('error: --limit: use an integer from 1 to 100', { exitCode: 2 })
    }
  }
  const response = await toolRequest('POST', opts, 'search', { query, cli, mcp, code_mode, limit })
  emit((await handleList(response)) as ToolMatch[], formatMatches)
}

async function callCmd(
  name: string,
  opts: Target & { input?: string },
  command: Command,
): Promise<void> {
  const args = opts.input === undefined ? {} : await jsonInput(opts.input, '--input', command)
  if (!isRecord(args)) command.error('error: --input takes a JSON object', { exitCode: 2 })
  await callTool(opts, 'call', { name, arguments: args })
}

const YIELD_TIME = 'Milliseconds to wait before returning available output'
// Keep the program's exit status unless the caller or guest asks to
// yield. The longest portable timer outlasts the daemon request.
const COMMAND_WAIT_MS = 2 ** 31 - 1

function commandWait(code: string, requested?: number): number | undefined {
  if (requested !== undefined) return requested
  try {
    return parseSource(code, true).yieldTimeMs === undefined ? COMMAND_WAIT_MS : undefined
  } catch {
    logger.debug?.('leaving @exec validation to the daemon')
    return undefined
  }
}

function cellInteger(raw: string): number {
  const value = Number(raw)
  if (!/^\+?\d+$/.test(raw) || !Number.isSafeInteger(value))
    fail('expected a nonnegative safe integer', 2)
  return value
}

async function codeExecuteCmd(
  runtime: string | undefined,
  opts: Target & { code?: string; yieldTimeMs?: number; maxOutputTokens?: number },
): Promise<void> {
  const code = opts.code ?? (await buffer(process.stdin)).toString('utf-8')
  await callTool(opts, 'code_execute', {
    runtime,
    code,
    yield_time_ms: commandWait(code, opts.yieldTimeMs),
    max_output_tokens: opts.maxOutputTokens,
  })
}

async function codeWaitCmd(
  cellId: string,
  opts: Target & { yieldTimeMs?: number; maxTokens?: number; terminate?: boolean },
): Promise<void> {
  if (!cellId) fail('expected a cell ID', 2)
  await callTool(opts, 'code_wait', {
    cell_id: cellId,
    yield_time_ms: opts.yieldTimeMs,
    max_tokens: opts.maxTokens,
    terminate: opts.terminate,
  })
}

async function shellCmd(command: string, opts: Target): Promise<void> {
  await callTool(opts, 'shell', { command })
}

async function readCmd(
  path: string,
  opts: Target & { offset?: number; limit?: number },
): Promise<void> {
  const args: Record<string, unknown> = { path }
  if (opts.offset !== undefined) args.offset = opts.offset
  if (opts.limit !== undefined) args.limit = opts.limit
  await callTool(opts, 'read', args)
}

async function writeCmd(
  path: string | undefined,
  opts: Target & { content?: string; files?: string },
  command: Command,
): Promise<void> {
  if (opts.files !== undefined) {
    if (path !== undefined || opts.content !== undefined) {
      command.error('error: --files takes no PATH or --content', { exitCode: 2 })
    }
    await callTool(opts, 'write', { files: await jsonList(opts.files, '--files', command) })
    return
  }
  if (path === undefined) command.error('error: PATH is required', { exitCode: 2 })
  const content = opts.content ?? (await buffer(process.stdin)).toString('utf-8')
  await callTool(opts, 'write', { path, content })
}

async function editCmd(
  path: string | undefined,
  oldString: string | undefined,
  newString: string | undefined,
  opts: Target & { replaceAll?: boolean; edits?: string },
  command: Command,
): Promise<void> {
  if (opts.edits !== undefined) {
    if (path !== undefined || opts.replaceAll === true) {
      command.error('error: --edits takes no arguments or --replace-all', { exitCode: 2 })
    }
    await callTool(opts, 'edit', { edits: await jsonList(opts.edits, '--edits', command) })
    return
  }
  if (path === undefined || oldString === undefined || newString === undefined) {
    command.error('error: PATH, OLD_STRING and NEW_STRING are required', { exitCode: 2 })
  }
  await callTool(opts, 'edit', {
    path,
    old_string: oldString,
    new_string: newString,
    replace_all: opts.replaceAll === true,
  })
}

async function lsCmd(path: string, opts: Target): Promise<void> {
  await callTool(opts, 'ls', { path })
}

async function grepCmd(
  pattern: string,
  path: string,
  opts: Target & {
    ignoreCase?: boolean
    fixedStrings?: boolean
    include?: string
    context?: number
    filesWithMatches?: boolean
    count?: boolean
    maxCount?: number
  },
): Promise<void> {
  const args: Record<string, unknown> = { pattern, path }
  if (opts.ignoreCase === true) args.ignore_case = true
  if (opts.fixedStrings === true) args.fixed_strings = true
  if (opts.include !== undefined) args.include = opts.include
  if (opts.context !== undefined) args.context = opts.context
  if (opts.filesWithMatches === true) args.files_with_matches = true
  if (opts.count === true) args.count = true
  if (opts.maxCount !== undefined) args.max_count = opts.maxCount
  await callTool(opts, 'grep', args)
}

async function globCmd(pattern: string, path: string, opts: Target): Promise<void> {
  await callTool(opts, 'glob', { pattern, path })
}
