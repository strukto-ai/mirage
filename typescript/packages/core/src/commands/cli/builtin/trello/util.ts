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

import type { PathSpec } from '../../../../types.ts'
import { readStdinAsync } from '../../../builtin/utils/stream.ts'
import type { Context } from '../../../config.ts'
import type { FlagView } from '../../../spec/flag_view.ts'

const DEC = new TextDecoder('utf-8', { fatal: false })

/** The path a `--*_file` flag names, or null when absent. */
export function fileOperand(fl: FlagView, name: string): PathSpec | null {
  return fl.asPath(name) ?? null
}

/** A flag the verb cannot run without, refused when absent or empty. */
export function requiredFlag(fl: FlagView, name: string): string {
  const value = fl.asStr(name)
  if (value === undefined || value === '') throw new Error(`--${name} is required`)
  return value
}

/** A true/false flag, null when absent; any other value is refused. */
export function boolFlag(fl: FlagView, name: string): boolean | null {
  const value = fl.asStr(name)
  if (value === undefined) return null
  const lowered = value.toLowerCase()
  if (['true', '1', 'yes'].includes(lowered)) return true
  if (['false', '0', 'no'].includes(lowered)) return false
  throw new Error(`--${name} expects true or false, got '${value}'`)
}

/**
 * A card's text from its flag, its `--*_file` operand, or stdin, or null when
 * the line gives none. The operand is a workspace file the line names, read
 * through `ctx.vfs` as any CLI reads one: it may sit on any mount the session
 * can read, and no mount is the CLI's account. An empty inline text is the
 * text (`--desc ''` clears a description), but empty stdin gives none: a line
 * whose stdin is `/dev/null`, as every command an agent runs without a
 * terminal has, must not clear a description.
 */
export async function optionalTextInput(
  ctx: Context,
  fl: FlagView,
  opts: { value: string; file: string },
): Promise<string | null> {
  const inline = fl.asStr(opts.value)
  if (inline !== undefined) return inline
  const path = fileOperand(fl, opts.file)
  if (path !== null) {
    if (ctx.vfs === undefined) {
      throw new Error(`--${opts.file} needs a workspace to read files from`)
    }
    return DEC.decode(await ctx.vfs.read(path))
  }
  const raw = await readStdinAsync(ctx.stdin)
  return raw !== null && raw.length > 0 ? DEC.decode(raw) : null
}

/** A card's text from its flag, its `--*_file` operand, or stdin. */
export async function resolveTextInput(
  ctx: Context,
  fl: FlagView,
  opts: {
    value: string
    file: string
    errorMessage: string
  },
): Promise<string> {
  const text = await optionalTextInput(ctx, fl, opts)
  if (text === null) throw new Error(opts.errorMessage)
  return text
}
