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

import { type util } from 'zod'

import { isStdin, stdinStream } from '../utils/stream.ts'
import { StreamHost, hostedStream } from '../utils/stream_host.ts'
import { specOf } from '../../spec/builtins.ts'
import { compileSpec, expandLong } from '../../spec/compile.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { usageHint } from '../../spec/usage.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { fsStrerror, isFsError } from '../../../errors/fs.ts'
import { resolvePath } from '../../../utils/path.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { type FilterStream, LineFacts, PathSpec } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { byteView, encodeText, utf8Locale } from '../../../shell/bytes.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { openStreamSync } from '../../../rs/stream.ts'

function failed(stderr: string, exitCode: number): CommandFnResult {
  return [null, new IOResult({ exitCode, stderr: encodeText(stderr) })]
}

/**
 * Which -e/-f occurrences of the line were script files, and their names
 * as spelled, for GNU's `file NAME line N:` diagnostics. The executor
 * reads a script file before sed runs and hands its text on as one more
 * -e (so every sub-run of a fanned-out line sees the same program), which
 * leaves only the line's own words to tell the two apart. `null` for an
 * expression; the whole answer is null when the words are not the line's
 * (a split run) or do not account for every occurrence.
 */
function scriptOrigins(
  argv: readonly string[] | undefined,
  count: number,
): (string | null)[] | null {
  if (argv === undefined) return null
  const out: (string | null)[] = []
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] ?? ''
    if (word === '--') break
    if (word.startsWith('--')) {
      const eq = word.indexOf('=')
      const name = eq < 0 ? word : word.slice(0, eq)
      const spelled = expandLong(compileSpec(specOf('sed')), name)
      const option = spelled.length === 1 ? (spelled[0] ?? name) : name
      let value = eq < 0 ? '' : word.slice(eq + 1)
      if (VALUED.has(option) && eq < 0) {
        i += 1
        value = argv[i] ?? ''
      }
      out.push(...origin(option, value))
      continue
    }
    if (!word.startsWith('-') || word === '-') continue
    for (let j = 1; j < word.length; j++) {
      const c = word.charAt(j)
      // -i takes the rest of the word as its suffix.
      if (c === 'i') break
      if (c !== 'e' && c !== 'f' && c !== 'l') continue
      let value = word.slice(j + 1)
      if (value === '') {
        i += 1
        value = argv[i] ?? ''
      }
      if (c !== 'l') out.push(c === 'f' ? value : null)
      break
    }
  }
  return out.length === count ? out : null
}

// The long options that take their value as the next word.
const VALUED: ReadonlySet<string> = new Set(['--expression', '--file', '--line-length'])

/**
 * What one long option adds to `scriptOrigins`: a script file's name, null
 * for an expression, nothing for any other option; `option` has its prefix
 * expanded.
 */
function origin(option: string, value: string): (string | null)[] {
  if (option === '--file') return [value]
  if (option === '--expression') return [null]
  return []
}

interface SedFlags {
  readonly inPlace: boolean
  // -i's SUFFIX, null when it keeps no backup.
  readonly suffix: string | null
  readonly suppress: boolean
  readonly extended: boolean
  readonly separate: boolean
  readonly lineLength: string | null
  // -e and -f in the order typed, each with its text.
  readonly scripts: readonly (readonly [string, string])[]
  readonly nullData: boolean
  readonly unbuffered: boolean
  readonly posix: boolean
  readonly sandbox: boolean
  readonly debug: boolean
  readonly followSymlinks: boolean
}

/** Whether the line edits in place: -i given, with a suffix or none (`--in-place=`). */
export function editsInPlace(fl: FlagView): boolean {
  const inPlace = fl.raw('in_place')
  return inPlace !== undefined && inPlace !== false
}

function parseFlags(fl: FlagView): SedFlags {
  const inPlace = fl.raw('in_place')
  return {
    inPlace: editsInPlace(fl),
    suffix: typeof inPlace === 'string' && inPlace !== '' ? inPlace : null,
    suppress: fl.asBool('quiet'),
    extended: fl.asBool('regexp_extended'),
    separate: fl.asBool('separate'),
    lineLength: fl.asText('line_length') ?? null,
    scripts: fl
      .occurrences('expression', 'file')
      .map(([name, value]) => [name, String(value)] as const),
    nullData: fl.asBool('null_data'),
    unbuffered: fl.asBool('unbuffered'),
    posix: fl.asBool('posix'),
    sandbox: fl.asBool('sandbox'),
    debug: fl.asBool('debug'),
    followSymlinks: fl.asBool('follow_symlinks'),
  }
}

/**
 * A sed line may change files under `-i`, with a script file (its text is
 * read only when sed runs), or when its script names a `w` file, which GNU
 * opens even when it then refuses the script. The first of `operands` is
 * the script when no `-e` or `-f` gave one. Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, operands: readonly (string | PathSpec)[]): LineFacts {
  if (editsInPlace(fl) || fl.raw('file') !== undefined) return new LineFacts()
  const expressions = fl.asList('expression')
  const scripts =
    expressions.length > 0
      ? expressions
      : operands.slice(0, 1).map((w) => (typeof w === 'string' ? w : w.rawPath))
  if (scripts.length === 0) return new LineFacts({ writes: false })
  const syntax = [fl.asBool('regexp_extended'), fl.asBool('posix'), fl.asBool('sandbox')] as const
  return new LineFacts({ writes: scriptWrites(scripts, syntax) })
}

const writeChecks = new Map<string, boolean>()
function scriptWrites(
  scripts: readonly string[],
  syntax: readonly [boolean, boolean, boolean],
): boolean {
  const cacheable = scripts.reduce((size, script) => size + script.length + 1, 0) <= 4096
  const key = cacheable ? JSON.stringify([scripts, syntax]) : null
  if (key !== null) {
    const known = writeChecks.get(key)
    if (known !== undefined) {
      writeChecks.delete(key)
      writeChecks.set(key, known)
      return known
    }
  }
  const [extended, posix, sandbox] = syntax
  const engine = openStreamSync('sed', {
    pieces: scripts.map((text) => ({ text: byteView(text) })),
    extended,
    posix,
    sandbox,
  })
  try {
    const writes = (JSON.parse(new TextDecoder().decode(engine.metadata())) as { writes: boolean })
      .writes
    if (key !== null) {
      if (writeChecks.size >= 64) {
        const oldest = writeChecks.keys().next().value
        if (oldest !== undefined) writeChecks.delete(oldest)
      }
      writeChecks.set(key, writes)
    }
    return writes
  } finally {
    engine.close()
  }
}

/**
 * Run sed over the resolved operands, as GNU sed 4.9. The script comes from
 * -e expressions and -f script files, compiled in option order, when any
 * were given, otherwise from the first positional operand. mirage-rs
 * compiles and runs it; every operand and every file the script names is a
 * request the host serves. `readOperands` fetches the operands together, for a
 * script that reads them all: one with no `q` or `Q` in it. Mirrors Python's
 * sed_generic.
 */
export async function sedGeneric(
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  readOperands?: (paths: readonly PathSpec[], options: { stops: boolean }) => Promise<void>,
): Promise<CommandFnResult> {
  const parsed = parseFlags(new FlagView(ctx.flags, specOf('sed')))
  const scriptStream = parsed.inPlace ? stream : stdinStream(stream, ctx.stdin)
  const pieces: Record<string, util.JSONType>[] = []
  const origins = scriptOrigins(ctx.argv, parsed.scripts.length)
  for (const [index, [name, text]] of parsed.scripts.entries()) {
    const shown = origins?.[index] ?? null
    if (name === 'expression') {
      pieces.push(
        shown === null ? { text: byteView(text) } : { text: byteView(text), file: byteView(shown) },
      )
      continue
    }
    let body: Uint8Array
    try {
      body = await materialize(scriptStream(PathSpec.fromStrPath(text)))
    } catch (err) {
      if (!isFsError(err)) throw err
      const strerror = fsStrerror(err) ?? posixPhrase('EACCES')
      return failed(`sed: couldn't open file ${shown ?? text}: ${strerror}\n`, 4)
    }
    pieces.push({ text: byteView(body), file: byteView(shown ?? text) })
  }
  if (pieces.length === 0 && texts[0] !== undefined) pieces.push({ text: byteView(texts[0]) })
  if (pieces.length === 0) return failed(`${usageHint('sed')}\n`, 1)
  if (
    readOperands !== undefined &&
    !parsed.inPlace &&
    !JSON.stringify(pieces).toLowerCase().includes('q')
  )
    await readOperands(paths, { stops: true })
  // -i edits `-` as a file; otherwise an operand naming stdin is `-` to F
  // and to sed's messages.
  const names = paths.map((p) => (!parsed.inPlace && isStdin(p) ? '-' : p.rawPath))
  const config = streamConfig(
    parsed,
    pieces,
    utf8Locale(ctx.env),
    names,
    paths.map((p) => p.virtual),
    ctx.cwd.virtual,
  )
  const host = new StreamHost(
    paths,
    stream,
    ctx,
    !parsed.inPlace,
    undefined,
    undefined,
    parsed.unbuffered,
  )
  const io = new IOResult()
  return [hostedStream('sed', config, host, io, ctx.signal), io]
}

/**
 * sed's stream configuration: the script's pieces, the options, and its
 * inputs, as `F` and its messages name them (`names`) and as their `paths`;
 * `cwd` is where a script's file resolves. Mirrors Python's
 * `_stream_config`.
 */
function streamConfig(
  parsed: SedFlags,
  pieces: Record<string, util.JSONType>[],
  utf8: boolean,
  names: readonly string[],
  paths: readonly string[],
  cwd: string,
): Record<string, util.JSONType> {
  return {
    pieces,
    extended: parsed.extended,
    utf8,
    quiet: parsed.suppress,
    separate: parsed.separate,
    in_place: parsed.inPlace,
    suffix: parsed.suffix === null ? null : byteView(parsed.suffix),
    posix: parsed.posix,
    sandbox: parsed.sandbox,
    null_data: parsed.nullData,
    follow_symlinks: parsed.followSymlinks,
    debug: parsed.debug,
    unbuffered: parsed.unbuffered,
    line_length: parsed.lineLength === null ? null : byteView(parsed.lineLength),
    inputs: names.map((name) => byteView(name)),
    paths: paths.map((path) => byteView(path)),
    cwd: byteView(cwd),
  }
}

/**
 * The stream a sed line runs as when it reads nothing but its standard
 * input: its script given by -e expressions or as its one operand, and no
 * file to read or edit; null for any other line. `env` is the environment
 * it is handed, `cwd` its working directory. Mirrors Python's
 * `filter_stream`.
 */
export function filterStream(
  fl: FlagView,
  operands: readonly (string | PathSpec)[],
  env: Readonly<Record<string, string>>,
  cwd: string,
): FilterStream | null {
  const parsed = parseFlags(fl)
  const scripts: readonly (string | PathSpec)[] =
    parsed.scripts.length > 0 ? parsed.scripts.map(([, text]) => text) : operands.slice(0, 1)
  const rest = parsed.scripts.length > 0 ? operands : operands.slice(1)
  if (parsed.inPlace || rest.length > 0 || scripts.length === 0) return null
  if (parsed.scripts.some(([name]) => name !== 'expression')) return null
  const pieces: Record<string, util.JSONType>[] = []
  for (const script of scripts) {
    if (typeof script !== 'string') return null
    pieces.push({ text: byteView(script) })
  }
  const config = streamConfig(parsed, pieces, utf8Locale(env), [], [], cwd)
  return { kind: 'sed', config, requests: true }
}

/**
 * When the script is supplied via -e/-f, GNU sed treats every bare argument as
 * a file. The arg parser instead routes the first bare arg into the positional
 * `text` (script) slot, so recover it as a path operand here.
 */
export function positionalAsPaths(texts: string[], ctx: Context): PathSpec[] {
  return texts.map((t) => {
    const resolved = resolvePath(t, ctx.cwd.virtual)
    const slash = resolved.lastIndexOf('/')
    return new PathSpec({
      virtual: resolved,
      directory: slash >= 0 ? resolved.slice(0, slash + 1) : '/',
      resolved: true,
      vfsPath: stripSlash(resolved),
    })
  })
}
