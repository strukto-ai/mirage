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

import type { CodeModeLimits } from '../code_mode/config.ts'
import type { CodeMode, CodeRuntime } from '../../runtime/types.ts'
import type { JsonValue } from '../../types.ts'
import { SEARCH_DESCRIPTION } from '../tools/search/code_mode.ts'
import { sourceTitle } from '../tools/search/metadata.ts'
import { type ToolFunction, pythonFunctions } from '../tools/functions.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `shell`.
 */
export const SHELL_DESCRIPTION =
  'Run a shell command line on the Mirage virtual filesystem, in the ' +
  "session's working directory. Supports pipes, redirects, cat, grep, " +
  'find, head, tail, ls, wc, sort, uniq, tee and any other Unix command ' +
  'on mounts (S3, disk, RAM, etc.); a cd or export holds for the next ' +
  'call. Files with no registered renderer, such as .parquet or .orc, ' +
  'read back as raw bytes.'

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `read`.
 */
export const READ_DESCRIPTION =
  'Read the contents of a file on the Mirage virtual filesystem. ' +
  'Returns line-numbered text. ' +
  "Optionally pass 'offset' (default 0) to start at a given line " +
  "and 'limit' (default 2000) to cap the number of lines returned."

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `write`.
 */
export const WRITE_DESCRIPTION =
  'Write a file on the Mirage virtual filesystem, creating missing parent ' +
  'directories. An existing file must be read in full first, and the write fails ' +
  'if it changed since; use edit to change part of a file. To write several ' +
  'files in one call, pass files, a list of {path, content}, instead of path ' +
  'and content: every file is checked first and none is written if any ' +
  'check fails.'

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `edit`.
 */
export const EDIT_DESCRIPTION =
  'Replace a string in a UTF-8 file on the Mirage virtual filesystem. ' +
  'Fails if the file changed since it was last read (reading part of a file ' +
  'over 8 MiB does not count), old_string is not found, or old_string ' +
  'appears more than once. ' +
  'Pass replace_all=true (default false) to replace every occurrence. To ' +
  'make several edits in one call, in one file or many, pass edits, a list ' +
  'of {path, old_string, new_string, replace_all}, instead: edits to one ' +
  'file apply in order, and none is written if any edit fails.'

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `ls`.
 */
export const LS_DESCRIPTION =
  'List files and directories at the given path on the Mirage virtual filesystem.'

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `grep`.
 */
export const GREP_DESCRIPTION =
  'Search files on the Mirage virtual filesystem for a regular ' +
  'expression, recursively under path, as GNU grep -rn does. Prints ' +
  'file:line:text for each match. Finding nothing is not an error.'

/**
 * The text a Mirage tool gives the model, shared by the MCP server and every
 * adapter that serves Mirage's tool table.
 *
 * This one describes `glob`.
 */
export const GLOB_DESCRIPTION =
  'Find files on the Mirage virtual filesystem whose path matches a ' +
  'pattern such as **/*.py, where ** matches any number of directories. ' +
  'Returns one path per line, sorted.'

export const SHELL_INPUT = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description: 'The command line to run.',
    },
  },
  required: ['command'],
} as const

export const READ_INPUT = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Absolute path of the file to read.',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      description: 'First line to return, zero-based (default 0).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Maximum number of lines to return (default 2000).',
    },
  },
  required: ['path'],
} as const

export const WRITE_INPUT = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Absolute path of the file to write.',
    },
    content: {
      type: 'string',
      description: 'The text to write.',
    },
    files: {
      type: 'array',
      minItems: 1,
      description: 'Several files to write in one call, in place of path and content.',
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path of the file to write.',
          },
          content: {
            type: 'string',
            description: 'The text to write.',
          },
        },
        required: ['path', 'content'],
      },
    },
  },
  required: [],
} as const

export const EDIT_INPUT = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Absolute path of the file to edit.',
    },
    old_string: {
      type: 'string',
      description: 'The exact text to replace.',
    },
    new_string: {
      type: 'string',
      description: 'The text to put in its place.',
    },
    replace_all: {
      type: 'boolean',
      description: 'Replace every occurrence instead of exactly one (default false).',
    },
    edits: {
      type: 'array',
      minItems: 1,
      description:
        'Several edits to make in one call, in place of path, old_string, ' +
        'new_string and replace_all; edits to one file apply in order.',
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path of the file to edit.',
          },
          old_string: {
            type: 'string',
            description: 'The exact text to replace.',
          },
          new_string: {
            type: 'string',
            description: 'The text to put in its place.',
          },
          replace_all: {
            type: 'boolean',
            description: 'Replace every occurrence instead of exactly one (default false).',
          },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  required: [],
} as const

export const LS_INPUT = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Absolute path of the directory to list.',
    },
  },
  required: ['path'],
} as const

export const GREP_INPUT = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description: 'Regular expression to search for.',
    },
    path: {
      type: 'string',
      description: 'Absolute path of the file or directory to search under.',
    },
    ignore_case: {
      type: 'boolean',
      description: 'Match case-insensitively (-i).',
    },
    fixed_strings: {
      type: 'boolean',
      description: 'Read pattern as a literal string, not a regex (-F).',
    },
    include: {
      type: 'string',
      description: 'Search only files whose name matches this glob, such as *.py (--include).',
    },
    context: {
      type: 'integer',
      minimum: 0,
      description: 'Lines of context to print around each match (-C).',
    },
    files_with_matches: {
      type: 'boolean',
      description: 'Print only the names of files that match (-l).',
    },
    count: {
      type: 'boolean',
      description: 'Print only a count of matching lines per file (-c).',
    },
    max_count: {
      type: 'integer',
      minimum: 1,
      description: 'Stop each file after this many matching lines (-m).',
    },
  },
  required: ['pattern', 'path'],
} as const

export const GLOB_INPUT = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description:
        'Pathname pattern such as **/*.py or src/*.ts; a relative one is matched under path.',
    },
    path: {
      type: 'string',
      description:
        'Absolute path of the directory a relative pattern is matched under (default /).',
    },
  },
  required: ['pattern'],
} as const

const LIFECYCLE =
  'If a call returns a cell_id, use code_wait with that ID ' +
  'to collect new output or stop the program. Each call returns about 10000 ' +
  'tokens by default. Truncated output cannot be recovered by waiting.'

/** This one describes `code_execute`, before a workspace's own sandboxes and functions. */
export const CODE_EXECUTE_DESCRIPTION =
  "Run code in this session's working directory. Use it to combine " +
  'calls or filter large results before returning them. Files persist. ' +
  'Use store(key, value) and load(key) to share JSON across calls. ' +
  LIFECYCLE

const CODE = { type: 'string', description: 'The program.' } as const
const RUNTIME = {
  type: 'string',
  description: 'Choose monty for Python or quickjs for JavaScript when both are available.',
} as const
const YIELD = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
  description: 'Return after this many milliseconds if still running. Defaults to 10000.',
} as const
const TOKENS = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
  description:
    'Approximate output budget for this call, four UTF-8 bytes per token. Defaults to 10000. Excess output is discarded with a notice.',
} as const
export const CODE_WAIT_DESCRIPTION =
  'Collect new output from a code_execute cell in this session. ' +
  'Use the same cell_id while running. A final result closes the cell. ' +
  'Set terminate to true to stop it and collect remaining output.'
export const CODE_WAIT_INPUT = {
  type: 'object',
  properties: {
    cell_id: {
      type: 'string',
      minLength: 1,
      description: 'The running cell ID from code_execute.',
    },
    yield_time_ms: YIELD,
    max_tokens: TOKENS,
    terminate: { type: 'boolean', description: 'Stop the running cell.' },
  },
  required: ['cell_id'],
  additionalProperties: false,
} as const
export const CODE_EXECUTE_INPUT = {
  type: 'object',
  properties: {
    runtime: { ...RUNTIME, enum: ['monty', 'quickjs'] },
    code: CODE,
    yield_time_ms: YIELD,
    max_output_tokens: TOKENS,
  },
  required: ['code'],
} as const

/** Present a runtime choice only when the session offers both languages. */
export function codeExecuteInput(runtimes: readonly CodeRuntime[]) {
  const properties = {
    code: { ...CODE },
    ...(runtimes.length > 1 ? { runtime: { ...RUNTIME, enum: [...runtimes] } } : {}),
  }
  return {
    type: 'object' as const,
    properties: { ...properties, yield_time_ms: { ...YIELD }, max_output_tokens: { ...TOKENS } },
    required: Object.keys(properties),
    additionalProperties: false as const,
  }
}

// The characters of a workspace's function list a description shows; past
// it the list is cut and says how many it left out.
export const FUNCTION_LIST_LIMIT = 1500
export const SOURCE_HINTS_LIMIT = 512

const CODEX_JS = `Run JavaScript in a fresh QuickJS async module to combine tool calls.
- Pass raw JavaScript in \`code\`. Use top-level await, e.g. \`await tools.NAME(args)\`.
- Run independent calls in parallel with \`await Promise.all(calls)\`.
- Check \`result.isError\`. Read \`result.structuredContent\` when present
  or inspect \`result.content\`. Filter large results before returning them.
- Optionally start with \`// @exec: {"yield_time_ms": 1000, "max_output_tokens": 2000}\`.

### Global helpers
- \`text(value)\` appends output. \`exit()\` ends the program.
- \`yield_control()\` requests an early batch. \`notify(value)\` reports progress.
- \`store(key, value)\` saves JSON for later calls in this session.
- \`load(key)\` returns the value or \`undefined\` for a missing key.
- \`ALL_TOOLS\` lists enabled tools as \`{name, description}\` entries.

### \`tool_search\`
${SEARCH_DESCRIPTION}

${LIFECYCLE}`

const CODEX_PYTHON = `Run Python in a fresh interpreter with Pydantic Monty to combine tool calls.
- Pass raw Python in \`code\`. Monty supports a subset of Python.
- Use top-level await, e.g. \`await NAME(key=value)\`.
- Run independent calls in parallel with \`import asyncio\` and
  \`await asyncio.gather(*calls)\`.
- Check \`result['isError']\`. Read \`result.get('structuredContent')\` when present
  or inspect \`result['content']\`. Filter large results before returning them.
- For JSON text, \`import json\` and use \`json.loads\` to parse it.

### Global helpers
- \`print(value)\` appends output. \`exit()\` ends the program.
- \`yield_control()\` requests an early batch. \`notify(value)\` reports progress.
- \`store(key, value)\` saves JSON for later calls in this session.
- \`load(key)\` returns the value or \`None\` for a missing key.
- \`ALL_TOOLS\` lists enabled tools as \`{name, description, inputSchema}\` entries.

### \`tool_search\`
Search by source, operation or parameter with
\`matches = await tool_search(query="linear create issue", limit=8)\`.
Choose a match from \`matches["tools"]\`. Read its JSON schema
in \`match["inputSchema"]\`. Use the exact name in \`await tools[match["name"]](args)\`
with one dictionary.

${LIFECYCLE}`

/** Tell agents the effective tool budget when they discover code_execute. */
export function budgetDescription(limits: CodeModeLimits): string {
  return (
    `Tool calls per program are limited to ${String(limits.maxCalls)}, up to ` +
    `${String(limits.maxConcurrentCalls)} at once. JSON byte limits are ` +
    `${String(limits.maxRequestBytes)} per request and ${String(limits.maxResponseBytes)} ` +
    `per response, ${String(limits.maxTotalRequestBytes)} sent and ` +
    `${String(limits.maxTotalResponseBytes)} received in total. ` +
    'If a response is withheld, verify writes before retrying.'
  )
}

const RUNS: Readonly<Record<CodeRuntime, string>> = {
  monty: 'Python (Monty subset). Use print(value) for output.',
  quickjs: 'JavaScript (QuickJS).',
}

/** List sources of session-visible operations on the selected interface. */
export function sourceHints(functions: Iterable<ToolFunction>): string {
  const sources = new Map<string, ToolFunction>()
  for (const fn of functions) {
    if (fn.sourceName) sources.set(fn.sourceName, fn)
  }
  if (!sources.size) return ''
  let hints = 'Searchable sources'
  for (const [name, fn] of [...sources].sort(([a], [b]) => compareCodePoints(a, b))) {
    const title = sourceTitle(fn)
    const line = `\n- ${name} — ${title}`
    if (Array.from(hints).length + Array.from(line).length + 2 > SOURCE_HINTS_LIMIT)
      return hints + '\n…'
    hints += line
  }
  return hints
}

/**
 * A function as one line of a list: its name, the keys of the object it
 * takes, each optional one marked `?`, and its description's first line.
 * Mirrors Python's `signature`.
 */
export function signature(one: ToolFunction, describe = true): string {
  const properties = one.inputSchema.properties
  const wanted = one.inputSchema.required
  const required: readonly JsonValue[] = Array.isArray(wanted) ? wanted : []
  const keys = Object.keys(
    typeof properties === 'object' && properties !== null && !Array.isArray(properties)
      ? properties
      : {},
  ).map((key) => (required.includes(key) ? key : `${key}?`))
  const said = `${one.name}({${keys.join(', ')}})`
  if (!describe) return said
  const first = one.description.trim().split('\n', 1)[0] ?? ''
  return first === '' ? said : `${said}: ${first}`
}

/**
 * Describe the available runtimes and how to discover and call tools.
 *
 * Codex looks up signatures in the live catalog. Claude Code also
 * receives a list of signatures up to `FUNCTION_LIST_LIMIT` characters.
 *
 * @param functions the workspace's functions, by name.
 * @param runtimes the sandboxes a program may run on.
 * @param mode whose code mode the functions answer as.
 */
export function codeExecuteDescription(
  functions: ReadonlyMap<string, ToolFunction>,
  runtimes: readonly CodeRuntime[],
  mode: CodeMode,
): string {
  if (mode === 'codex') {
    const prompt =
      runtimes.length > 1
        ? `monty runs Python\n${CODEX_PYTHON}\n\nquickjs runs JavaScript\n${CODEX_JS}`
        : runtimes.includes('quickjs')
          ? CODEX_JS
          : CODEX_PYTHON
    const hints = sourceHints(functions.values())
    return hints ? `${prompt}\n\n${hints}` : prompt
  }
  const mcpOnly = functions.size > 0 && [...functions.values()].every((fn) => fn.mcpTool)
  const lines: string[] = [
    mcpOnly
      ? 'Run code with MCP tools. Use store(key, value) and load(key) to share JSON across calls. ' +
        LIFECYCLE
      : CODE_EXECUTE_DESCRIPTION,
  ]
  for (const runtime of runtimes) {
    const prefix = runtimes.length > 1 ? runtime + ' runs ' : ''
    lines.push(prefix + RUNS[runtime])
    if (runtime === 'quickjs') {
      lines.push('Return the last expression. Use log(...) for more output.')
    }
  }
  if (functions.size === 0) return lines.join('\n')
  lines.push(
    'Calls return text or parsed JSON objects and arrays. A failed call raises an exception.',
  )
  if ([...functions.values()].some((fn) => fn.mcpTool)) {
    if (runtimes.includes('quickjs'))
      lines.push('For names with punctuation use tools[name](args).')
    if (runtimes.includes('monty')) {
      const names = pythonFunctions(functions)
      if (!runtimes.includes('quickjs')) functions = names
      else if ([...names.keys()].some((name) => !functions.has(name)))
        lines.push(
          'For Python aliases of reserved names or names with punctuation, use tool_search.',
        )
    }
  }
  if (runtimes.includes('monty')) {
    lines.push(
      'Python: await NAME(key=value). Use asyncio.gather for independent calls after import asyncio. Find tools with await tool_search(query="linear create issue", limit=8).',
    )
  }
  if (runtimes.includes('quickjs')) {
    let javascript =
      'JavaScript: await tools.NAME({key: value}). Use Promise.all for independent calls. Find tools with await tools.tool_search({query: "linear create issue", limit: 8}).'
    javascript += ' You can also call NAME directly.'
    lines.push(javascript)
  }
  const hints = sourceHints(functions.values())
  if (hints) lines.push(hints)
  lines.push('Functions (? marks an optional key):')
  let shown = 0
  let count = 0
  for (const one of functions.values()) {
    const line = `- ${signature(one, !mcpOnly)}`
    shown += line.length > 2 * FUNCTION_LIST_LIMIT ? line.length : Array.from(line).length + 1
    if (shown > FUNCTION_LIST_LIMIT) {
      lines.push(`- and ${String(functions.size - count)} more`)
      break
    }
    lines.push(line)
    count += 1
  }
  let search =
    'Search returns {tools: [{name, description, inputSchema}]}. ' +
    'Search by source name or keyword.'
  if (!mcpOnly) search += ' If shell is available, use `COMMAND --help` for full arguments.'
  lines.push(search)
  return lines.join('\n')
}
