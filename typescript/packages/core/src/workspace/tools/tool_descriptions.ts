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

import type { CodeMode, CodeRuntime } from '../../runtime/types.ts'
import type { JsonValue } from '../../types.ts'
import type { CLIFunction } from '../cli/functions.ts'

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
  'Replace a string in an existing file on the Mirage virtual filesystem. ' +
  'Fails if the file changed since it was last read, old_string is not ' +
  'found, or old_string appears more than once. ' +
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

/** This one describes `code_execute`, before a workspace's own sandboxes and functions. */
export const CODE_EXECUTE_DESCRIPTION =
  "Run a program on the Mirage virtual filesystem, in the session's " +
  'working directory, and get back what it prints. Use it to chain ' +
  'commands, loop over results, or cut a large result down before it ' +
  'comes back. Files open as they do in the shell tool. Variables do ' +
  'not outlive a call: store(key, value) keeps a JSON value for a later ' +
  'program of the same session, and load(key) gives it back, or ' +
  'None (undefined in js) when there is none.'

export const CODE_EXECUTE_INPUT = {
  type: 'object',
  properties: {
    runtime: {
      type: 'string',
      enum: ['monty', 'quickjs'],
      description: 'The sandbox the program runs on: monty runs Python, quickjs runs JavaScript.',
    },
    code: {
      type: 'string',
      description: 'The program.',
    },
  },
  required: ['runtime', 'code'],
} as const

// The characters of a workspace's function list a description shows; past
// it the list is cut and says how many it left out.
export const FUNCTION_LIST_LIMIT = 6000

// What each sandbox runs, as the description names it.
const RUNS: Readonly<Record<CodeRuntime, string>> = {
  monty: 'Python, a subset of it',
  quickjs: 'JavaScript',
}

const ANSWERS: Readonly<Record<CodeMode, string>> = {
  claude_code:
    'A call returns what the command prints, read as JSON when that is ' +
    'an object or a list, and raises when the command fails. A js ' +
    'program prints with log(...) and also returns the value of its ' +
    'last expression; each function is a global too.',
  codex:
    "A call returns {content: [{type: 'text', text}], isError}, for a " +
    'command that fails too; read a JSON answer with ' +
    "json.loads(result['content'][0]['text']) in python and " +
    'JSON.parse(result.content[0].text) in js. A js program prints ' +
    'with text(value) and ends early with exit().',
}

/**
 * A function as one line of a list: its name, the keys of the object it
 * takes, each optional one marked `?`, and its description's first line.
 * Mirrors Python's `signature`.
 */
export function signature(one: CLIFunction): string {
  const properties = one.inputSchema.properties
  const wanted = one.inputSchema.required
  const required: readonly JsonValue[] = Array.isArray(wanted) ? wanted : []
  const keys = Object.keys(
    typeof properties === 'object' && properties !== null && !Array.isArray(properties)
      ? properties
      : {},
  ).map((key) => (required.includes(key) ? key : `${key}?`))
  const first = one.description.trim().split('\n', 1)[0] ?? ''
  const said = `${one.name}({${keys.join(', ')}})`
  return first === '' ? said : `${said}: ${first}`
}

/**
 * The `code_execute` tool's description for one workspace: what the tool
 * does, the sandboxes it runs a program on and the language of each, how a
 * program calls an installed command as a function and what the call
 * answers under the workspace's code mode, then each function on a line,
 * cut past `FUNCTION_LIST_LIMIT` characters. Mirrors Python's
 * `code_execute_description`.
 *
 * @param functions the workspace's functions, by name.
 * @param runtimes the sandboxes a program may run on.
 * @param mode whose code mode the functions answer as.
 */
export function codeExecuteDescription(
  functions: ReadonlyMap<string, CLIFunction>,
  runtimes: readonly CodeRuntime[],
  mode: CodeMode,
): string {
  const lines = [
    CODE_EXECUTE_DESCRIPTION,
    `Runtimes: ${runtimes.map((name) => `${name} (${RUNS[name]})`).join(', ')}.`,
  ]
  if (functions.size === 0) return lines.join('\n')
  lines.push(
    'Each command installed in the workspace is also an async function ' +
      "that takes one object and runs that command's own line: " +
      '`await tools.NAME({...})` in js, `await NAME({...})` in python.',
    ANSWERS[mode],
    'Functions:',
  )
  let shown = 0
  let count = 0
  for (const one of functions.values()) {
    const line = `- ${signature(one)}`
    shown += line.length + 1
    if (shown > FUNCTION_LIST_LIMIT) {
      lines.push(`- and ${String(functions.size - count)} more`)
      break
    }
    lines.push(line)
    count += 1
  }
  lines.push(
    "The shell tool runs the same commands; `COMMAND --help` there gives a command's arguments in full.",
  )
  return lines.join('\n')
}
