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
import { describe, expect, it, vi } from 'vitest'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { command } from '../../commands/registry.ts'
import { specOf } from '../../commands/spec/builtins.ts'
import { PARSES_KEPT } from '../../commands/spec/constants.ts'
import { setProgramInvocation } from '../../context/session_context.ts'
import { parseCommand } from '../../commands/spec/index.ts'
import { ParsedArgs } from '../../commands/spec/parser.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { runs } from '../../policy/match/allow.ts'
import type { ShellNode } from '../../policy/types.ts'
import { SCANS } from '../../rs/scan.ts'
import { trees } from '../../test-utils.ts'
import * as stream from '../../rs/stream.ts'
import { Runtime } from '../../runtime/base.ts'
import { MachineName } from '../../execution/types.ts'
import { EXTERNAL_COMMANDS } from '../../runtime/constants.ts'
import {
  LINE_EXECUTOR,
  type LineExecutorMixin,
  PROCESS_EXECUTOR,
  type ProcessExecutorMixin,
} from '../../runtime/mixin.ts'
import { PythonRuntime } from '../../runtime/python/base.ts'
import type { OutputFn, RunResult } from '../../runtime/types.ts'
import { Effect, Follow, LineFacts, MountMode, PathSpec, wordText } from '../../types.ts'
import { declaredCalls, methodName } from '../../vfs/call.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import {
  Consumer,
  execs,
  isTool,
  lineFacts,
  lookup,
  lookupAll,
  program,
  programNote,
  programs,
  SHELL_CONSUMERS,
} from './index.ts'
import { resolveTarget, routedConsumer, runsOnMachine, runsWrapper } from './lookup.ts'
import { buildRuntime } from '../../runtime/table.ts'
import { SessionProfile } from '../../policy/profile.ts'

class Sandbox extends Runtime implements ProcessExecutorMixin {
  readonly [PROCESS_EXECUTOR] = true as const
  readonly name = 'sandbox'
  constructor() {
    super({}, ['gcc', EXTERNAL_COMMANDS])
  }
  runProcess(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 0 })
  }
}

class HostPython extends PythonRuntime implements ProcessExecutorMixin {
  readonly [PROCESS_EXECUTOR] = true as const
  readonly name = 'host-python'
  interpret(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 0 })
  }
  runProcess(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 0 })
  }
}

function fixture(): { session: SessionState; ws: Workspace } {
  const ram = new RAMVFS()
  const ws = new Workspace(
    { '/ram': ram },
    { mode: MountMode.WRITE, machines: [buildRuntime('monty')] },
  )
  return { session: new SessionState({ sessionId: 't' }), ws }
}

function noopVerb(): [null, IOResult] {
  return [null, new IOResult()]
}

function cliTree(): CLI {
  return new CLI({
    spec: new CommandSpec({ name: 'prog', subcommands: [new CommandSpec({ name: 'run' })] }),
    handlers: { run: new CLIHandler({ fn: noopVerb }) },
  })
}

describe('lookup', () => {
  it('routes builtins to SESSION', () => {
    const { session, ws } = fixture()
    for (const name of ['cd', 'echo', 'export', 'history', 'test', 'xargs']) {
      expect(lookup(name, session, ws.registry)).toBe(Consumer.SESSION)
    }
  })

  it('routes unsupported builtins to SESSION', () => {
    const { session, ws } = fixture()
    expect(lookup('exec', session, ws.registry)).toBe(Consumer.SESSION)
  })

  it('routes namespace commands', () => {
    const { session, ws } = fixture()
    expect(lookup('ln', session, ws.registry)).toBe(Consumer.NAMESPACE)
    expect(lookup('readlink', session, ws.registry)).toBe(Consumer.NAMESPACE)
  })

  it('routes user functions to FUNCTION', () => {
    const { session, ws } = fixture()
    session.functions.greet = 'greet() { :; }'
    expect(lookup('greet', session, ws.registry)).toBe(Consumer.FUNCTION)
  })

  it('function shadows a builtin that is a program', () => {
    const { session, ws } = fixture()
    for (const name of ['echo', 'timeout', 'env', 'sleep', 'ps', 'ln']) {
      session.functions[name] = `${name}() { :; }`
      expect(lookup(name, session, ws.registry)).toBe(Consumer.FUNCTION)
    }
    expect(lookupAll('timeout', session, ws.registry)).toEqual([
      Consumer.FUNCTION,
      Consumer.SESSION,
    ])
  })

  it("shell's own word shadows a function", () => {
    const { session, ws } = fixture()
    for (const name of ['cd', 'export', 'type', 'kill']) {
      session.functions[name] = `${name}() { :; }`
      expect(lookup(name, session, ws.registry)).not.toBe(Consumer.FUNCTION)
    }
    expect(lookupAll('cd', session, ws.registry)).toEqual([Consumer.SESSION, Consumer.FUNCTION])
  })

  it('a program run answers with the program past a function', async () => {
    const { session, ws } = fixture()
    const registry = ws.registry
    for (const name of ['sleep', 'chmod', 'cat', 'greet']) {
      session.functions[name] = `${name}() { :; }`
    }
    await setProgramInvocation(session, () => {
      expect(lookup('sleep', session, registry)).toBe(Consumer.SESSION)
      expect(lookup('chmod', session, registry)).toBe(Consumer.MOUNT)
      expect(lookupAll('cat', session, registry)).toEqual([Consumer.MOUNT, Consumer.FUNCTION])
      expect(lookup('greet', session, registry)).toBe(Consumer.FUNCTION)
      expect(isTool('cat', session, registry)).toBe(true)
      expect(isTool('greet', session, registry)).toBe(false)
      return Promise.resolve()
    })
    expect(lookup('sleep', session, registry)).toBe(Consumer.FUNCTION)
    expect(isTool('cat', session, registry)).toBe(false)
  })

  it('function shadows a mount command', () => {
    const { session, ws } = fixture()
    session.functions.cat = 'cat() { :; }'
    expect(lookup('cat', session, ws.registry)).toBe(Consumer.FUNCTION)
  })

  it('routes registered mount commands to MOUNT', () => {
    const { session, ws } = fixture()
    expect(lookup('cat', session, ws.registry)).toBe(Consumer.MOUNT)
    expect(lookup('grep', session, ws.registry)).toBe(Consumer.MOUNT)
  })

  it('routes unregistered names to UNKNOWN', () => {
    const { session, ws } = fixture()
    expect(lookup('nosuchcmd', session, ws.registry)).toBe(Consumer.UNKNOWN)
  })

  it('routes an installed CLI to CLI', () => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    expect(lookup('prog', session, ws.registry)).toBe(Consumer.CLI)
    const target = resolveTarget('prog', [], session, ws.registry)
    expect(target.kind === Consumer.CLI && target.install).toBe(ws.registry.tools.get('prog'))
  })

  it.each([false, true])('function shadows an installed CLI (stale site: %s)', (stale) => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    session.functions.prog = 'prog() { :; }'
    if (stale)
      session.functionSites.set('prog', { source: 'prog() { false; }', mark: [1, 0], origin: null })
    expect(lookup('prog', session, ws.registry)).toBe(Consumer.FUNCTION)
    expect(resolveTarget('prog', [], session, ws.registry)).toEqual({
      kind: Consumer.FUNCTION,
      body: 'prog() { :; }',
      site: null,
    })
  })

  it('keeps named, fallback and refused runtime bindings distinct', () => {
    const named = new Sandbox()
    const fallback = new Sandbox()
    const ws = new Workspace({ '/': new RAMVFS() }, { machines: [named] })
    const session = new SessionState({ sessionId: 't' })
    const bindings = { gcc: named, [EXTERNAL_COMMANDS]: fallback }
    const routing = { bindings, fallback: null }
    const selected = resolveTarget('gcc', [], session, ws.registry, routing)
    expect(selected.kind === Consumer.EXTERNAL && selected.runtime).toBe(named)
    const other = resolveTarget('unregistered', [], session, ws.registry, routing)
    expect(other.kind === Consumer.EXTERNAL && other.runtime).toBe(fallback)
    const refused = { ...routing, bindings: { ...bindings, gcc: null } }
    expect(resolveTarget('gcc', [], session, ws.registry, refused)).toEqual({
      kind: Consumer.EXTERNAL,
      runtime: null,
    })
  })

  it('a reader may say how the name is invoked', async () => {
    // What it says answers for the whole search, the runtime a route refused
    // included, whoever the caller is.
    const ws = new Workspace({ '/': new RAMVFS() }, { machines: [new Sandbox()] })
    const session = new SessionState({ sessionId: 't' })
    session.functions.gcc = 'gcc() { :; }'
    for (const routing of [undefined, { bindings: { gcc: null }, fallback: null }]) {
      expect(lookup('gcc', session, ws.registry, routing, true)).toBe(Consumer.EXTERNAL)
      expect(lookup('gcc', session, ws.registry, routing, false)).toBe(Consumer.FUNCTION)
    }
    await setProgramInvocation(session, () => {
      expect(lookup('gcc', session, ws.registry, undefined, false)).toBe(Consumer.FUNCTION)
      return Promise.resolve()
    })
  })

  it('an unregistered CLI routes UNKNOWN', async () => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    await ws.unregisterCli('prog')
    expect(lookup('prog', session, ws.registry)).toBe(Consumer.UNKNOWN)
  })

  it('only shell consumers resolve globs', () => {
    expect(SHELL_CONSUMERS.has(Consumer.SESSION)).toBe(true)
    expect(SHELL_CONSUMERS.has(Consumer.NAMESPACE)).toBe(true)
    expect(SHELL_CONSUMERS.has(Consumer.FUNCTION)).toBe(true)
    // A CLI is a program: bash hands programs glob matches, never
    // patterns.
    expect(SHELL_CONSUMERS.has(Consumer.CLI)).toBe(true)
    expect(SHELL_CONSUMERS.has(Consumer.MOUNT)).toBe(false)
    expect(SHELL_CONSUMERS.has(Consumer.UNKNOWN)).toBe(false)
  })
})

describe('lookupAll', () => {
  it('reports every layer, winner first', () => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    expect(lookupAll('prog', session, ws.registry)).toEqual([Consumer.CLI])
    session.functions.prog = 'prog() { :; }'
    expect(lookupAll('prog', session, ws.registry)).toEqual([Consumer.FUNCTION, Consumer.CLI])
  })

  it('is empty where lookup says UNKNOWN', () => {
    const { session, ws } = fixture()
    expect(lookupAll('bogus', session, ws.registry)).toEqual([])
    expect(lookup('bogus', session, ws.registry)).toBe(Consumer.UNKNOWN)
  })

  it('agrees with lookup on the winner', () => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    session.functions.greet = 'greet() { :; }'
    for (const name of ['cd', 'ln', 'greet', 'prog', 'cat', 'bogus']) {
      const layers = lookupAll(name, session, ws.registry)
      expect(lookup(name, session, ws.registry)).toBe(layers[0] ?? Consumer.UNKNOWN)
    }
  })
})

const follows = (words: readonly (string | PathSpec)[]): Follow =>
  lineFacts(wordText(words[0] ?? ''), words, '/').follows

describe('lineFacts follows', () => {
  // coreutils 9.7, file 5.46, findutils 4.10: lstat by default for these,
  // the later of -L and its take-back (-h, -P) deciding, and find's -P/-H/-L
  // only before the first start point. Mirrors test_constants.py.
  it.each([
    [['stat', '/data/link'], Follow.NONE],
    [['stat', '-L', '/data/link'], Follow.LAST],
    [['stat', '-Lc', '%n', '/data/link'], Follow.LAST],
    [['stat', '--dereference', '/data/link'], Follow.LAST],
    [['stat', '--deref', '/data/link'], Follow.LAST],
    [['stat', '-c', '%L', '/data/link'], Follow.NONE],
    [['stat', '--', '-L'], Follow.NONE],
    [['rm', '-L', '/data/link'], Follow.NONE],
    [['cat', '-l', '/data/link'], Follow.LAST],
    [['file', '/data/link'], Follow.NONE],
    [['file', '-L', '/data/link'], Follow.LAST],
    [['file', '-h', '/data/link'], Follow.NONE],
    [['file', '-L', '-h', '/data/link'], Follow.NONE],
    [['file', '-h', '-L', '/data/link'], Follow.LAST],
    [['file', '-Lh', '/data/link'], Follow.NONE],
    [['du', '/data/link'], Follow.NONE],
    [['du', '-L', '/data/link'], Follow.LAST],
    [['du', '-LP', '/data/link'], Follow.NONE],
    [['du', '-PL', '/data/link'], Follow.LAST],
    [['du', '-L', '-P', '/data/link'], Follow.NONE],
    [['find', '/data/link'], Follow.NONE],
    [['find', '-H', '/data/link'], Follow.LAST],
    [['find', '-L', '-P', '/data/link'], Follow.NONE],
    [['find', '-P', '-L', '/data/link'], Follow.LAST],
    [['find', '-L', '-P', '-L', '/data/link'], Follow.LAST],
    [['find', '/data/link', '-L'], Follow.NONE],
    [['tar', '-chf', '/out.tar', '/data/link'], Follow.NONE],
    [['zip', '-r', '/out.zip', '/data/link'], Follow.NONE],
    [['mv', '/data/link', '/x'], Follow.NONE],
    [['rmdir', '/data/link'], Follow.NONE],
    [['unlink', '/data/link'], Follow.NONE],
    [['mkdir', '-p', '/data/link'], Follow.NONE],
    [['touch', '/data/link'], Follow.NONE],
    [['ln', '-s', '/x', '/data/link'], Follow.NONE],
    [['readlink', '/data/link'], Follow.NONE],
  ] as const)('reads %j as %s', (words, follow) => {
    expect(follows(words)).toBe(follow)
  })

  it('does not read a PathSpec operand as a flag', () => {
    // Operands arrive classified as PathSpec, not string.
    const spec = PathSpec.fromStrPath('/data/-L')
    expect(follows(['stat', spec])).toBe(Follow.NONE)
  })

  // coreutils 9.7: the last of -L, -H and
  // --dereference-command-line-symlink-to-dir wins; without one, -d, a long
  // format or the classify style (abbreviated or valued) resolve no
  // command-line link, and anything else resolves a link to a directory. -p
  // and --file-type are not classify. Mirrors test_constants.py.
  it.each([
    [['ls', '-l', '/data/link'], Follow.NONE],
    [['ls', '-d', '/data/link'], Follow.NONE],
    [['ls', '-la', '/data/link'], Follow.NONE],
    [['ls', '-g', '/data/link'], Follow.NONE],
    [['ls', '-F', '/data/link'], Follow.NONE],
    [['ls', '--cl', '/data/link'], Follow.NONE],
    [['ls', '--indicator-style=classify', '/data/link'], Follow.NONE],
    [['ls', '/data/link'], Follow.DIRECTORY],
    [['ls', '-p', '/data/link'], Follow.DIRECTORY],
    [['ls', '--file-type', '/data/link'], Follow.DIRECTORY],
    [['ls', '--classify=never', '/data/link'], Follow.DIRECTORY],
    [['ls', '-l', '-L', '/data/link'], Follow.LAST],
    [['ls', '-F', '-H', '/data/link'], Follow.LAST],
    [['ls', '-H', '--dereference-command-line-symlink-to-dir', '/data/link'], Follow.DIRECTORY],
  ] as const)('reads ls %j as %s', (words, follow) => {
    expect(follows(words)).toBe(follow)
  })
})

describe('walkers and subtree readers', () => {
  // grep 3.11, coreutils 9.7: a long option's prefix, -d recurse and an
  // option's attached value read as grep reads them, the last of -r and -d
  // wins, and a -d word grep refuses walks nothing. Mirrors
  // test_constants.py.
  it.each([
    [['find', '/data'], true],
    [['du', '/data'], true],
    [['du', '-x', '/data'], false],
    [['tree'], true],
    [['tree', '-x', '/data'], false],
    [['rg', 'x'], true],
    [['rg', '--one-file-system', 'x', '/data'], false],
    [['rg', '--type-list'], false],
    [['grep', 'x', '/data'], false],
    [['grep', '-rn', 'x', '/data'], true],
    [['grep', '--recursive', 'x'], true],
    [['grep', '--recur', 'x', '/data'], true],
    [['grep', '-d', 'recurse', 'x', '/data'], true],
    [['grep', '--directories=recurse', 'x', '/data'], true],
    [['grep', '--dereference-recursive', 'x', '/data'], true],
    [['grep', '-r', '-d', 'skip', 'x', '/data'], false],
    [['grep', '-d', 'bogus', 'x', '/data'], false],
    [['grep', '-ephrase', '/data/x'], false],
    [['grep', '-frules.txt', '/data/x'], false],
    [['grep', '--', '-r'], false],
    [['egrep', '-r', 'x'], true],
    [['fgrep', 'x', '/data'], false],
    [['ls', '-R', '/data'], true],
    [['ls', '--recur', '/data'], true],
    [['ls', '-l', '/data'], false],
    [['cat', '/data/x'], false],
    [['tar', '-cf', '/out.tar', '/data'], false],
  ] as const)('reads %j as walking: %s', (words, walking) => {
    expect(lineFacts(words[0], words, '/').walks).toBe(walking)
  })

  // tar -c (dashless too), zip -r and cp -r or -a read below their operands
  // but stop at a mount boundary, so they read subtrees without walking
  // mounts; a walk kept to one mount still reads its subtree.
  it.each([
    [['tar', '-cf', '/out.tar', '/data'], true],
    [['tar', 'cf', '/out.tar', '/data'], true],
    [['tar', '--create', '-f', '/out.tar', '/data'], true],
    [['tar', '-xf', '/out.tar'], false],
    [['zip', '-r', '/out.zip', '/data'], true],
    [['zip', '/out.zip', '/data/a'], false],
    [['cp', '-r', '/data', '/copy'], true],
    [['cp', '-a', '/data', '/copy'], true],
    [['cp', '--archive', '/data', '/copy'], true],
    [['cp', '--recur', '/data', '/copy'], true],
    [['cp', '/data/a', '/copy'], false],
    [['grep', '-r', 'x', '/data'], true],
    [['du', '-x', '/data'], true],
    [['tree', '-x', '/data'], true],
    [['rg', '--one-file-system', 'x', '/data'], true],
    [['find', '/data'], true],
    [['ls', '-l', '/data'], false],
    [['gzip', '-r', '/data'], true],
    [['gunzip', '-r', '/data'], true],
    [['zcat', '-r', '/data'], true],
    [['gzip', '/data/a'], false],
  ] as const)('reads %j as reading below: %s', (words, reads) => {
    expect(lineFacts(words[0], words, '/').readsSubtree).toBe(reads)
  })
})

describe('lineFacts writes', () => {
  // sed 4.9 opens a w file while it reads the script, before it refuses a
  // later command. Mirrors test_constants.py.
  it.each([
    [['sort', '/data/a'], false],
    [['sort', '-o', '/data/b', '/data/a'], true],
    [['sort', '--out=/data/b', '/data/a'], true],
    [['shuf', '/data/a'], false],
    [['shuf', '-o', '/data/b', '/data/a'], true],
    [['iconv', '-f', 'utf-8', '/data/a'], false],
    [['iconv', '-o', '/data/b', '/data/a'], true],
    [['uniq', '/data/a'], false],
    [['uniq', '/data/a', '/data/b'], true],
    [['xxd', '/data/a'], false],
    [['xxd', '-r', '/data/a', '/data/b'], true],
    [['tee'], false],
    [['tee', '/data/a'], true],
    [['mktemp', '-u'], false],
    [['mktemp'], true],
    [['tar', '-tf', '/data/a.tar'], false],
    [['tar', '-xOf', '/data/a.tar'], false],
    [['tar', '-xf', '/data/a.tar'], true],
    [['tar', 'cf', '/data/a.tar', '/data/d'], true],
    [['unzip', '-l', '/data/a.zip'], false],
    [['unzip', '-p', '/data/a.zip'], false],
    [['unzip', '/data/a.zip'], true],
    [['gzip'], false],
    [['gzip', '-c', '/data/a'], false],
    [['gzip', '/data/a'], true],
    [['gunzip', '-t', '/data/a.gz'], false],
    [['gunzip', '/data/a.gz'], true],
    [['sed', '-n', 'p', '/data/a'], false],
    [['sed', '-i', 's/a/b/', '/data/a'], true],
    [['sed', 'w /data/out', '/data/a'], true],
    [['sed', '-e', 's/a/b/w /data/out', '/data/a'], true],
    [['sed', '-f', '/data/script', '/data/a'], true],
    [['sed', 'w /data/out\\nq q', '/data/a'], true],
    [['awk', '1', '/data/a'], true],
    [['cp', '/data/a', '/data/b'], true],
  ] as const)('reads %j as writing: %s', (words, writes) => {
    expect(lineFacts(words[0], words, '/').writes).toBe(writes)
  })

  it('keeps a bounded number of facts on one parse', () => {
    const names = Array.from({ length: 6 }, (_, i) => `/data/p${String(i)}*`)
    for (let mask = 0; mask < 1 << names.length; mask++) {
      const operands = names.map((n, i) => {
        const quoted = (mask & (1 << i)) !== 0
        const base = n.slice('/data/'.length)
        return new PathSpec({
          virtual: n,
          directory: '/data',
          vfsPath: base,
          pattern: quoted ? null : base,
          resolved: quoted,
        })
      })
      lineFacts('sort', ['sort', ...operands], '/')
    }
    const parsed = parseCommand(specOf('sort'), names, '/', 'sort')
    expect(parsed.facts.size).toBeGreaterThan(0)
    expect(parsed.facts.size).toBeLessThanOrEqual(PARSES_KEPT)
  })

  it.each(['uniq', 'xxd'])('%s reads a pattern operand as a possible output', (name) => {
    // The backend expands a pattern after admission, so `uniq /data/p.*` may
    // hand it an input and an output; a quoted name is no pattern.
    const pattern = new PathSpec({
      virtual: '/data/p.*',
      directory: '/data',
      vfsPath: 'p.*',
      pattern: 'p.*',
      resolved: false,
    })
    const literal = new PathSpec({ virtual: '/data/p[1]', directory: '/data', vfsPath: 'p[1]' })
    expect(lineFacts(name, [name, pattern], '/').writes).toBe(true)
    expect(lineFacts(name, [name, literal], '/').writes).toBe(false)
  })
})

describe('lineFacts subtree and move target', () => {
  it.each([
    [['rm', '-r', '/data/d'], true],
    [['rmdir', '/data/d'], true],
    [['mv', '/data/d', '/data/e'], true],
    [['cp', '-r', '/data/d', '/data/e'], false],
    [['unlink', '/data/f'], false],
  ] as const)('reads %j as taking whole subtrees: %s', (words, subtree) => {
    expect(lineFacts(words[0], words, '/').subtree).toBe(subtree)
  })

  it.each([
    [['mv', '-t', 'sub', '/data/a'], '/home', '/home/sub'],
    [['mv', '--target-directory=/out', '/data/a'], '/', '/out'],
    [['mv', '-S.txt', '/data/a', '/data/b'], '/', null],
    [['cp', '-t', '/out', '/data/a'], '/', '/out'],
    [['mv', '/data/a', '/data/b'], '/', null],
  ] as const)('resolves the target directory of %j in %s as %s', (words, cwd, target) => {
    expect(lineFacts(words[0], words, cwd).moveTarget).toBe(target)
  })
})

interface Op {
  mount: string
  name: string
  effect: Effect
  path: string
}

type Method = (this: RAMVFS, ...args: unknown[]) => unknown

function recording(mount: string, ops: Op[]): RAMVFS {
  class RecordingRAMVFS extends RAMVFS {}
  const own = new Set(Object.getOwnPropertyNames(RAMVFS.prototype))
  for (const [name, mark] of declaredCalls(RAMVFS)) {
    const method = methodName(name)
    if (!own.has(method)) continue
    const base = Object.getOwnPropertyDescriptor(RAMVFS.prototype, method)?.value as Method
    const call = Object.assign(function (this: RAMVFS, ...args: unknown[]): unknown {
      for (const arg of args) {
        if (arg instanceof PathSpec)
          ops.push({ mount, name, effect: mark.effect, path: arg.virtual })
      }
      return base.apply(this, args)
    }, base)
    Object.defineProperty(call, 'name', { value: base.name })
    Object.defineProperty(RecordingRAMVFS.prototype, method, {
      value: call,
      writable: true,
      configurable: true,
    })
  }
  return new RecordingRAMVFS()
}

const READS: ReadonlySet<Effect> = new Set([Effect.READ, Effect.METADATA])

// Commands that stat a link's target without following the link: file names
// a link whose target is gone "broken", and du asks whether its operand is
// there at all before it measures the link itself.
const PROBES_TARGET: ReadonlySet<string> = new Set(['file', 'du'])

async function effects(line: string): Promise<Op[]> {
  const ops: Op[] = []
  const ws = new Workspace(
    {
      '/': recording('/', ops),
      '/data/inner': recording('/data/inner', ops),
      '/far': recording('/far', ops),
    },
    { mode: MountMode.WRITE },
  )
  ws.createSession('s')
  try {
    for (const setup of [
      'mkdir -p /data/sub /out',
      'echo a > /data/a.txt',
      'echo b > /data/sub/b.txt',
      'echo c > /data/inner/c.txt',
      'echo t > /far/t.txt',
      'ln -s /far/t.txt /data/link',
    ]) {
      await ws.shell(setup, { sessionId: 's' })
    }
    ops.length = 0
    await ws.shell(line, { sessionId: 's' })
    return [...ops]
  } finally {
    await ws.close()
  }
}

// Lines whose declared facts the fact-vs-effect check runs against a
// recording mount. /data/inner is a descendant mount and /data/link points
// into /far, so an op on /data/inner other than a stat of its root is a walk
// and an op on /far is a follow.
const LINES = [
  'stat /data/link',
  'stat -L /data/link',
  'file /data/link',
  'file -L /data/link',
  'file -L -h /data/link',
  'du /data/link',
  'du -L /data/link',
  'du /data',
  'du -x /data',
  'find /data',
  'find /data/link',
  'find -L /data/link',
  'find /data/link -L',
  'tree /data',
  'tree -x /data',
  'grep a /data/a.txt',
  'grep -r a /data',
  'rg a /data',
  'rg --one-file-system a /data',
  'ls /data',
  'ls -R /data',
  'ls -l /data/link',
  'ls -L /data/link',
  'cat /data/link',
  'cp -r /data/sub /out',
  'tar -cf /out/x.tar /data/link',
  'zip /out/x.zip /data/link',
  'rm /data/link',
  'sort /data/a.txt',
  'shuf /data/a.txt',
  'iconv -f utf-8 -t utf-8 /data/a.txt',
  'uniq /data/a.txt',
  'xxd /data/a.txt',
  'tee',
  'mktemp -u',
  'gzip -c /data/a.txt',
  'sed -n p /data/a.txt',
  'sed -i s/a/b/ /data/a.txt',
  'mv /data/link /out/l',
  'unlink /data/link',
]

describe('line facts against effects', () => {
  it.each(LINES)('%s does no more to the mounts than its facts say', async (line) => {
    const words = line.split(' ')
    const facts = lineFacts(words[0] ?? '', words, '/')
    const ops = await effects(line)
    if (!facts.writes) {
      expect(ops.filter((op) => !READS.has(op.effect))).toEqual([])
    }
    if (!facts.walks) {
      expect(
        ops.filter(
          (op) => op.mount === '/data/inner' && !(op.name === 'stat' && op.path === '/data/inner'),
        ),
      ).toEqual([])
    }
    if (facts.follows === Follow.NONE) {
      const probes = PROBES_TARGET.has(words[0] ?? '') ? Effect.METADATA : null
      expect(ops.filter((op) => op.mount === '/far' && op.effect !== probes)).toEqual([])
    }
  })

  it.each([
    ['stat -L /data/link', '/far'],
    ['find -L /data/link', '/far'],
    ['du /data', '/data/inner'],
    ['grep -r c /data', '/data/inner'],
  ])('the recording sees %s reach %s', async (line, mount) => {
    expect((await effects(line)).some((op) => op.mount === mount)).toBe(true)
  })
})

describe('a closed tree', () => {
  it('does not narrow lookup', () => {
    // A closed tree is a policy: a word it names nothing for is still found
    // in its layer, and the gate refuses it when it runs.
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    session.commands = trees({ '*': 'deny', cat: 'allow' })
    const reg = ws.registry
    expect(lookup('cat', session, reg)).toBe(Consumer.MOUNT)
    expect(lookup('prog', session, reg)).toBe(Consumer.CLI)
    expect(lookup('ln', session, reg)).toBe(Consumer.NAMESPACE)
    expect(lookup('rm', session, reg)).toBe(Consumer.MOUNT)
    expect(lookup('cd', session, reg)).toBe(Consumer.SESSION)
    // A function shadows a command as it does with no list.
    session.functions.rm = 'rm() { :; }'
    expect(lookupAll('rm', session, reg)).toEqual([Consumer.FUNCTION, Consumer.MOUNT])
  })
})

describe('program', () => {
  it('is what a real system ships as a file', () => {
    const { session, ws } = fixture()
    expect(program('cat', session, ws.registry)).toBe(Consumer.MOUNT)
    expect(program('readlink', session, ws.registry)).toBe(Consumer.NAMESPACE)
    // A builtin a real system also finds on disk keeps its file.
    expect(program('echo', session, ws.registry)).toBe(Consumer.SESSION)
    expect(program('xargs', session, ws.registry)).toBe(Consumer.SESSION)
    // The shell's own words, reserved words and unknowns have none.
    for (const name of ['cd', 'export', 'if', 'nope-xyz', '/bin/ls']) {
      expect(program(name, session, ws.registry)).toBeNull()
    }
  })

  it('execs finds programs, functions and paths', () => {
    const { session, ws } = fixture()
    session.functions.myfn = 'myfn() { :; }'
    session.functions.cd = 'cd() { :; }'
    for (const name of ['cat', 'echo', 'xargs', 'myfn', './run.sh', '/data/x']) {
      expect(execs(name, session, ws.registry)).toBe(true)
    }
    for (const name of ['cd', 'export', 'if', 'nope-xyz']) {
      expect(execs(name, session, ws.registry)).toBe(false)
    }
  })

  it('keeps the file under a shadowing function', () => {
    const { session, ws } = fixture()
    session.functions.cat = 'cat() { :; }'
    expect(lookup('cat', session, ws.registry)).toBe(Consumer.FUNCTION)
    expect(program('cat', session, ws.registry)).toBe(Consumer.MOUNT)
    session.functions.myfn = 'myfn() { :; }'
    expect(program('myfn', session, ws.registry)).toBeNull()
  })

  it('programs lists every program the session can run, sorted', () => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    const names = programs(session, ws.registry)
    expect(names).toEqual([...names].sort())
    for (const name of ['cat', 'echo', 'prog', 'readlink', 'xargs']) expect(names).toContain(name)
    for (const name of ['cd', 'export', '[[']) expect(names).not.toContain(name)
  })

  it('programs lists every program whatever the tree', () => {
    const { session, ws } = fixture()
    const narrow = new SessionState({
      sessionId: 'n',
      commands: trees({ '*': 'deny', cat: 'allow' }),
    })
    expect(programs(narrow, ws.registry)).toEqual(programs(session, ws.registry))
  })

  // Debian's egrep is `exec grep -E "$@"`, so it is a program wherever grep is
  // one, and a closed tree naming only grep refuses it when it runs.
  it('makes a wrapper a program where what it runs is', () => {
    const { session, ws } = fixture()
    for (const name of ['egrep', 'fgrep', 'zegrep', 'zfgrep']) {
      expect(lookup(name, session, ws.registry)).toBe(Consumer.MOUNT)
      expect(programs(session, ws.registry)).toContain(name)
    }
    expect(programNote('egrep', session, ws.registry)).toBe(
      'egrep is built into mirage. Help: egrep --help',
    )
    const narrow = new SessionState({
      sessionId: 'n',
      commands: trees({ '*': 'deny', grep: 'allow' }),
    })
    expect(lookup('egrep', narrow, ws.registry)).toBe(Consumer.MOUNT)
    expect(runs('egrep', narrow.commands)).toBe(false)
  })

  // An interpreter is a program only where a language runtime runs it; a
  // workspace without one answers `bash: line 1: python3: command not found`,
  // as a system that never installed it does, so neither `which` nor
  // `ls /usr/bin` finds it.
  it('has no file for an interpreter no language runtime runs', () => {
    const ws = new Workspace({ '/ram': new RAMVFS() }, { mode: MountMode.WRITE, machines: [] })
    const session = new SessionState({ sessionId: 't' })
    for (const name of ['python3', 'python', 'node', 'js']) {
      expect(program(name, session, ws.registry)).toBeNull()
      expect(programs(session, ws.registry)).not.toContain(name)
    }
  })

  it('keeps the file for an interpreter a language runtime runs', () => {
    const { session, ws } = fixture()
    expect(program('python3', session, ws.registry)).toBe(Consumer.SESSION)
    expect(programs(session, ws.registry)).toContain('python3')
  })

  it('has no file for a shell word a mount also registers', () => {
    const { session, ws } = fixture()
    ws.mount('/ram').registerCommands(
      command({ name: 'history', vfs: 'ram', spec: new CommandSpec(), fn: noopVerb }),
    )
    expect(lookupAll('history', session, ws.registry)).toEqual([Consumer.SESSION, Consumer.MOUNT])
    expect(program('history', session, ws.registry)).toBeNull()
    expect(programs(session, ws.registry)).not.toContain('history')
  })

  it('keeps its own names on a language runtime that runs processes', () => {
    const session = new SessionState({ sessionId: 't' })
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { machines: [new HostPython({ captures: ['python3', 'gcc'] })] },
    )
    expect(lookup('python3', session, ws.registry)).toBe(Consumer.SESSION)
    expect(lookup('gcc', session, ws.registry)).toBe(Consumer.EXTERNAL)
  })

  it('is no file for a name only the fallback takes', () => {
    const session = new SessionState({ sessionId: 't' })
    const ws = new Workspace({ '/': new RAMVFS() }, { machines: [new Sandbox()] })
    expect(lookup('native-tool', session, ws.registry)).toBe(Consumer.EXTERNAL)
    expect(program('native-tool', session, ws.registry)).toBeNull()
    expect(program('gcc', session, ws.registry)).toBe(Consumer.EXTERNAL)
    expect(programs(session, ws.registry)).toContain('gcc')
  })
})

describe('programNote', () => {
  it('says what runs the name', () => {
    const { session, ws } = fixture()
    ws.registerCli('prog', cliTree())
    expect(programNote('cat', session, ws.registry)).toBe(
      'cat is built into mirage. Help: cat --help',
    )
    expect(programNote('prog', session, ws.registry)).toBe(
      'prog is a CLI registered with this workspace. Help: prog --help',
    )
    expect(programNote('python3', session, ws.registry)).toBe(
      "python3 runs on the workspace's monty runtime.",
    )
    // A builtin's --help varies, so its line names none.
    for (const name of ['echo', 'ln', 'xargs']) {
      expect(programNote(name, session, ws.registry)).toBe(`${name} is built into mirage.`)
    }
    expect(programNote('cd', session, ws.registry)).toBeNull()
  })

  it('names the runtime a capture runs on', () => {
    const session = new SessionState({ sessionId: 't' })
    const ws = new Workspace({ '/': new RAMVFS() }, { machines: [new Sandbox()] })
    expect(programNote('gcc', session, ws.registry)).toBe(
      "gcc runs on the workspace's sandbox runtime.",
    )
    expect(programNote('native-tool', session, ws.registry)).toBeNull()
  })
})

const MAP_SET = Object.getOwnPropertyDescriptor(Map.prototype, 'set')?.value as (
  key: unknown,
  value: unknown,
) => Map<unknown, unknown>

interface Reads {
  parses: number
  scans: Map<string, number>
  facts: number
}

// What one run of a line reads afresh: each parse and each LineFacts a
// reading keeps is stored once as it is made, and each scan opens a stream.
async function reads(ws: Workspace, line: string): Promise<Reads> {
  const counted: Reads = { parses: 0, scans: new Map(), facts: 0 }
  const set = MAP_SET
  const kept = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) {
    if (value instanceof ParsedArgs) counted.parses++
    if (value instanceof LineFacts) counted.facts++
    return Reflect.apply(set, this, [key, value])
  })
  const open = stream.openStreamSync
  const opened = vi.spyOn(stream, 'openStreamSync').mockImplementation((kind, config, movable) => {
    if (kind === 'scan') {
      const tape = JSON.stringify([config.command, config.options])
      counted.scans.set(tape, (counted.scans.get(tape) ?? 0) + 1)
    }
    return open(kind, config, movable)
  })
  try {
    await ws.shell(line, { sessionId: 's' })
  } finally {
    kept.mockRestore()
    opened.mockRestore()
  }
  return counted
}

async function workspace(): Promise<Workspace> {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.createSession('s')
  for (const setup of [
    'mkdir -p /data/sub /out',
    'echo a > /data/a.txt',
    'echo b > /data/sub/b.txt',
  ])
    await ws.shell(setup, { sessionId: 's' })
  return ws
}

describe('reading a line once', () => {
  // Each line's words are its own, so no earlier test's facts are still kept
  // for it; another line may have parsed a word list it shares. Both gates,
  // routing and the handler read one line: its facts are worked out once,
  // each spec parses its words once, and each tape mirage-rs scans is
  // scanned once, the -d grep's gate reads among them. Run again, the line
  // reads all of it from what was kept.
  it.each([
    ['grep -r q1 /data', 2, '["grep",[["recursive",""]]]'],
    ['grep -d recurse q2 /data', 2, '["grep",[["directories","recurse"]]]'],
    ['grep -d skip q3 /data/a.txt', 2, '["grep",[["directories","skip"]]]'],
    ['sort -o /out/q4 /data/a.txt', 2, '["sort",[["output","/out/q4"],["","/data/a.txt"]]]'],
    ['find /data -name q5', 4, null],
    ['sed -n /q6/p /data/a.txt', 2, null],
    ['ls -R /data/sub/q7', 2, null],
  ] as const)('%s reads its facts once and scans each tape once', async (line, parses, tape) => {
    SCANS.clear()
    const ws = await workspace()
    let first: Reads
    let again: Reads
    try {
      first = await reads(ws, line)
      again = await reads(ws, line)
    } finally {
      await ws.close()
    }
    expect(first.facts).toBe(1)
    expect(first.parses).toBeLessThanOrEqual(parses)
    expect(new Set(first.scans.values())).toEqual(first.scans.size > 0 ? new Set([1]) : new Set())
    if (tape !== null) expect(first.scans.get(tape)).toBe(1)
    expect(again).toEqual({ parses: 0, scans: new Map(), facts: 0 })
  })

  // A walk over a nested mount asks again whether the line walks; it reads
  // the facts the gate kept, so the command's facts run once. Each line's
  // words are its own, so no earlier test kept its facts.
  it.each([
    'grep -r q11 /data',
    'find /data -name q12',
    'du -L /data /data/inner/q13',
    'ls -R /data /data/inner/q14',
  ])('%s over a nested mount reads its facts once', async (line) => {
    const ws = new Workspace(
      { '/': new RAMVFS(), '/data/inner': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    ws.createSession('s')
    let made = 0
    const freeze = Object.freeze
    const spy = vi.spyOn(Object, 'freeze').mockImplementation((value: unknown) => {
      if (value instanceof LineFacts) made++
      return freeze(value)
    })
    try {
      await ws.shell('echo a > /data/inner/a.txt', { sessionId: 's' })
      made = 0
      await ws.shell(line, { sessionId: 's' })
    } finally {
      spy.mockRestore()
      await ws.close()
    }
    expect(made).toBe(1)
  })

  it('no reader of a line changes the parse it shares', async () => {
    const kept: [ParsedArgs, unknown][] = []
    const set = MAP_SET
    const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown,
    ) {
      if (value instanceof ParsedArgs) kept.push([value, structuredClone(value)])
      return Reflect.apply(set, this, [key, value])
    })
    const ws = await workspace()
    try {
      for (const line of [
        'grep -d recurse -m 1 q8 /data',
        'sort -o /out/q9 /data/a.txt',
        'find -L /data -name q10',
        'mv -t /out /data/sub',
      ]) {
        for (let round = 0; round < 2; round++) await ws.shell(line, { sessionId: 's' })
      }
    } finally {
      spy.mockRestore()
      await ws.close()
    }
    expect(kept.length).toBeGreaterThan(0)
    for (const [parsed, then] of kept) expect(parsed).toEqual(then)
  })

  it('two readers of a line share one frozen reading', () => {
    const words = ['sort', '-o', '/out/q11', '/data/a.txt']
    const facts = lineFacts('sort', words, '/')
    expect(lineFacts('sort', [...words], '/')).toBe(facts)
    expect(() => {
      ;(facts as { writes: boolean }).writes = false
    }).toThrow(TypeError)
  })
})

class Box extends Runtime implements LineExecutorMixin {
  readonly [LINE_EXECUTOR] = true as const
  override readonly reach = 'remote'

  constructor(
    readonly name: string,
    ...captures: string[]
  ) {
    super({ captures })
  }

  override get machine(): MachineName {
    return new MachineName('ssh', this.name)
  }

  async runLine(
    _e: unknown,
    _p: unknown,
    _t: unknown,
    _ctx: unknown,
    output: OutputFn,
  ): Promise<RunResult> {
    await output(new TextEncoder().encode(`${this.name}\n`))
    return { exitCode: 0 }
  }
}

class Monty extends PythonRuntime {
  readonly name = 'monty'

  async interpret(
    _engine: unknown,
    _program: unknown,
    _ctx: unknown,
    output: OutputFn,
  ): Promise<RunResult> {
    await output(new TextEncoder().encode('monty\n'))
    return { exitCode: 0 }
  }
}

function machinesOf(node: ShellNode): string[] {
  return node.children.flatMap((child) =>
    'command' in child ? [child.machine, ...child.children.flatMap(machinesOf)] : machinesOf(child),
  )
}

describe('a wrapper runs where the program it runs is captured', () => {
  it.each([
    [true, 'nice gcc x.c', 'docker'],
    [true, 'nice -n -5 gcc x.c', 'docker'],
    [true, 'nice -- gcc x.c', 'docker'],
    [true, 'nohup gcc x.c', 'docker'],
    [true, 'nice nohup gcc x.c', 'docker'],
    [true, 'stdbuf -o L gcc x.c', 'docker'],
    [true, 'ionice -c2 gcc x.c', 'docker'],
    [true, 'setsid -w gcc x.c', 'docker'],
    [false, 'nice gcc x.c', 'docker'],
    [true, 'make -j2', 'e2b'],
    [true, 'nice make', 'e2b'],
    [true, 'sudo gcc x.c', 'e2b'],
  ] as [boolean, string, string][])('%s %s runs on %s', async (external, line, runs) => {
    const entries: Runtime[] = [new Box('docker', 'gcc'), new Monty()]
    if (external) entries.unshift(new Box('e2b', '@external'))
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: entries })
    try {
      const io = await ws.shell(line)
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, `${runs}\n`])
      const said = await ws.explain(line)
      expect(machinesOf(said.node).at(-1)).toBe(runs)
    } finally {
      await ws.close()
    }
  })

  it('explains a wrapper around a Mirage command as Mirage runs it', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new Box('e2b', '@external')] },
    )
    try {
      await ws.shell('echo hit > /data/f')
      const line = 'nice grep hit /data/f'
      const io = await ws.shell(line)
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, 'hit\n'])
      const said = await ws.explain(line)
      expect(machinesOf(said.node)[0]).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('explains a script path as Mirage runs it', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new Box('e2b', '@external')] },
    )
    try {
      await ws.shell("echo 'echo here' > /data/run.sh; chmod +x /data/run.sh")
      const io = await ws.shell('/data/run.sh')
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, 'here\n'])
      const said = await ws.explain('/data/run.sh')
      expect(machinesOf(said.node)[0]).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('runs a wrapper a runtime captures there', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new Box('niced', 'nice'), new Box('docker', 'gcc')],
      },
    )
    try {
      const io = await ws.shell('nice gcc x.c')
      expect(new TextDecoder().decode(io.stdout)).toBe('niced\n')
    } finally {
      await ws.close()
    }
  })
})

class Echo extends Box {
  override async runLine(
    _e: unknown,
    _p: unknown,
    _t: unknown,
    ctx: { flags: Record<string, unknown> },
    output: OutputFn,
  ): Promise<RunResult> {
    await output(new TextEncoder().encode(`${String(ctx.flags.c)}\n`))
    return { exitCode: 0 }
  }
}

describe('a wrapped program', () => {
  it.each([false, true])(
    'has its globs expanded as the program does (external: %s)',
    async (external) => {
      const entries: Runtime[] = [new Echo('docker', 'gcc')]
      if (external) entries.unshift(new Box('e2b', '@external'))
      const ws = new Workspace(
        { '/data': new RAMVFS() },
        { mode: MountMode.EXEC, machines: entries },
      )
      try {
        await ws.vfs.write('/data/a.c', '')
        await ws.vfs.write('/data/b.c', '')
        const io = await ws.shell('cd /data && nice gcc *.c')
        expect(new TextDecoder().decode(io.stdout)).toBe('nice gcc a.c b.c\n')
      } finally {
        await ws.close()
      }
    },
  )

  it.each([false, true])(
    'is explained as it runs when a function takes the wrapper (external: %s)',
    async (external) => {
      const entries: Runtime[] = [new Box('docker', 'gcc')]
      if (external) entries.unshift(new Box('e2b', '@external'))
      const ws = new Workspace(
        { '/data': new RAMVFS() },
        { mode: MountMode.EXEC, machines: entries },
      )
      try {
        await ws.shell('nice() { echo local; }')
        const io = await ws.shell('nice gcc x.c')
        expect(new TextDecoder().decode(io.stdout)).toBe('local\n')
        const said = await ws.explain('nice gcc x.c')
        expect(machinesOf(said.node)[0]).toBe('')
      } finally {
        await ws.close()
      }
    },
  )
})

describe('command past a wrapper function', () => {
  it('is explained as it runs', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new Box('docker', 'gcc')] },
    )
    try {
      await ws.shell('nice() { echo local; }')
      const io = await ws.shell('command nice gcc x.c')
      expect(new TextDecoder().decode(io.stdout)).toBe('docker\n')
      const said = await ws.explain('command nice gcc x.c')
      expect(machinesOf(said.node)).toEqual(['', '', 'docker'])
    } finally {
      await ws.close()
    }
  })
})

function mirageWorkspace(...entries: Runtime[]): Workspace {
  return new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [...entries],
      profiles: {
        tight: SessionProfile({ commands: { '*': 'deny', cd: 'allow', grep: 'allow' } }),
      },
    },
  )
}

describe("a wrapper around Mirage's program", () => {
  it.each([
    [true, 'nice grep python f', 'python here\n'],
    [false, 'nice grep python f', 'python here\n'],
    [true, 'nohup cat f', 'python here\n'],
    [true, 'nice -n 5 grep python f', 'python here\n'],
    [true, 'nice nohup grep python f', 'python here\n'],
    [false, 'nice grep -h python *.txt', 'python a\npython b\n'],
    [true, 'nice python3 -c 1', 'monty\n'],
    [true, 'stdbuf -oL grep python f', 'python here\n'],
  ] as [boolean, string, string][])('%s %s runs it in Mirage', async (external, line, out) => {
    const entries: Runtime[] = [new Box('docker', 'gcc'), new Monty()]
    if (external) entries.unshift(new Box('e2b', '@external'))
    const ws = mirageWorkspace(...entries)
    try {
      await ws.vfs.write('/data/f', 'python here\n')
      await ws.vfs.write('/data/a.txt', 'python a\n')
      await ws.vfs.write('/data/b.txt', 'python b\n')
      await ws.shell('cd /data')
      const io = await ws.shell(line)
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, out])
      const said = await ws.explain(line)
      expect(machinesOf(said.node)[0]).toBe('')
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['foo() { echo hi; }; nice foo', 0, 'hi\n'],
    ['nice', 0, '0\n'],
    ['nice python3 -c 1', 127, ''],
    ['ionice -p 1 grep x', 0, 'e2b\n'],
  ] as [string, number, string][])(
    'runs a function, and keeps its route otherwise: %s',
    async (line, code, out) => {
      const ws = new Workspace(
        { '/data': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new Box('e2b', '@external')] },
      )
      try {
        const io = await ws.shell(line)
        expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([code, out])
      } finally {
        await ws.close()
      }
    },
  )

  it('is still refused by an allow list that leaves the wrapper out', async () => {
    const ws = mirageWorkspace(new Box('e2b', '@external'))
    try {
      await ws.vfs.write('/data/f', 'python here\n')
      ws.createSession('s', { profile: 'tight' })
      expect((await ws.shell('cd /data && grep python f', { sessionId: 's' })).exitCode).toBe(0)
      const io = await ws.shell('cd /data && nice grep python f', { sessionId: 's' })
      expect(io.exitCode).toBe(126)
    } finally {
      await ws.close()
    }
  })
})

describe('a wrapper Mirage runs a program for', () => {
  const tryHelp = (name: string): string => `Try '${name} --help' for more information.\n`

  it.each([
    ['nice cd /data', 127, "nice: 'cd': No such file or directory\n"],
    ['nohup cd /data', 127, "nohup: failed to run command 'cd': No such file or directory\n"],
    ['stdbuf -oL cd /data', 127, "stdbuf: failed to run command 'cd': No such file or directory\n"],
    ['ionice -c3 cd /data', 127, 'ionice: failed to execute cd: No such file or directory\n'],
    ['setsid cd /data', 127, 'setsid: failed to execute cd: No such file or directory\n'],
    ['nice --bogus rm f', 125, `nice: unrecognized option '--bogus'\n${tryHelp('nice')}`],
    ['nice -x rm f', 125, `nice: invalid option -- 'x'\n${tryHelp('nice')}`],
    ['nice -n abc rm f', 125, "nice: invalid adjustment 'abc'\n"],
    ['nohup -x rm f', 125, `nohup: invalid option -- 'x'\n${tryHelp('nohup')}`],
    ['stdbuf -o abc rm f', 125, "stdbuf: invalid mode 'abc'\n"],
    [
      'stdbuf -o 1Q rm f',
      125,
      "stdbuf: invalid mode '1Q': Value too large for defined data type\n",
    ],
    ['stdbuf rm f', 125, `stdbuf: you must specify a buffering mode option\n${tryHelp('stdbuf')}`],
    ['stdbuf -i L rm f', 125, `stdbuf: line buffering stdin is meaningless\n${tryHelp('stdbuf')}`],
    ['ionice -c abc rm f', 1, "ionice: unknown scheduling class: 'abc'\n"],
    ['ionice -n 1x rm f', 1, "ionice: invalid class data argument: '1x'\n"],
    ['setsid -x rm f', 1, `setsid: invalid option -- 'x'\n${tryHelp('setsid')}`],
  ] as [string, number, string][])('refuses %s as GNU does', async (line, code, said) => {
    const ws = mirageWorkspace(new Box('e2b', '@external'))
    try {
      await ws.vfs.write('/data/f', 'kept\n')
      const io = await ws.shell(`cd / && ${line}`)
      expect([io.exitCode, new TextDecoder().decode(io.stderr)]).toEqual([code, said])
      const after = await ws.shell('pwd; cat /data/f')
      expect(new TextDecoder().decode(after.stdout)).toBe('/\nkept\n')
    } finally {
      await ws.close()
    }
  })

  it.each([
    'nice -n +3 cat /data/f',
    'nice -10 cat /data/f',
    'nice --adj 3 cat /data/f',
    'stdbuf -o 1KB -e0 cat /data/f',
    'ionice -c idle -n 0 cat /data/f',
    'setsid -fw cat /data/f',
  ])('runs %s with good options', async (line) => {
    const ws = mirageWorkspace(new Box('e2b', '@external'))
    try {
      await ws.vfs.write('/data/f', 'kept\n')
      const io = await ws.shell(line)
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, 'kept\n'])
    } finally {
      await ws.close()
    }
  })

  it('streams the program output', async () => {
    const ws = mirageWorkspace()
    try {
      await ws.vfs.write('/data/log', 'one\n')
      const io = await ws.shell('nice tail -f /data/log | head -n 1')
      expect(new TextDecoder().decode(io.stdout)).toBe('one\n')
    } finally {
      await ws.close()
    }
  }, 10000)
})

describe('lscpu, the view of the machines', () => {
  it.each([
    [[], Consumer.SESSION],
    [['--machine', 'a'], Consumer.SESSION],
    [['--machine=a'], Consumer.SESSION],
    [['-J'], Consumer.EXTERNAL],
  ])('reads %j as %s', (args, expected) => {
    const { session, ws } = fixture()
    const sandbox = new Sandbox()
    const routing = { bindings: { [EXTERNAL_COMMANDS]: sandbox }, fallback: sandbox } as never
    expect(routedConsumer('lscpu', args, session, ws.registry, routing)[0]).toBe(expected)
  })

  it('runs the installed CLI for a glob that spells a machine option', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, machines: [new Box('a', 'gcc')] },
    )
    try {
      ws.registerCli(
        'lscpu',
        new CLI({
          spec: new CommandSpec({ name: 'lscpu', arguments: [new Argument('--machine')] }),
          handlers: {
            '': new CLIHandler({
              fn: () => [new TextEncoder().encode('installed CLI'), new IOResult()],
            }),
          },
        }),
      )
      const result = await ws.shell('cd /data && touch ./--machine=a && lscpu *')
      expect([result.exitCode, result.stdoutText]).toEqual([0, 'installed CLI'])
    } finally {
      await ws.close()
    }
  })

  it('stays the program when a runtime captures it by name', () => {
    const { session, ws } = fixture()
    const sandbox = new Sandbox()
    const routing = {
      bindings: { lscpu: sandbox, [EXTERNAL_COMMANDS]: sandbox },
      fallback: sandbox,
    } as never
    expect(routedConsumer('lscpu', [], session, ws.registry, routing)[0]).toBe(Consumer.EXTERNAL)
  })
})

describe('a wrapper beside other layers', () => {
  it('lets a CLI of its name run as the CLI', () => {
    const { session, ws } = fixture()
    ws.registerCli(
      'nice',
      new CLI({
        spec: new CommandSpec({ name: 'nice', subcommands: [new CommandSpec({ name: 'run' })] }),
        handlers: { run: new CLIHandler({ fn: noopVerb }) },
      }),
    )
    expect(runsWrapper('nice', ['run'], session, ws.registry, undefined)).toBe(false)
    expect(runsWrapper('nohup', ['gcc'], session, ws.registry, undefined)).toBe(true)
  })

  it.each([
    [['nice', 'gcc', 'x.c']],
    [['nice', '/usr/bin/gcc', 'x.c']],
    [['nohup', 'nice', '/usr/bin/gcc', 'x.c']],
  ])("waits on its program's machine as a job: %j", async (words) => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new Box('docker', 'gcc')] },
    )
    try {
      const session = ws.getSession(ws.defaultSessionId)
      const routing = { bindings: ws.registry.runtimeBindings, fallback: null } as never
      expect(runsOnMachine(ws.registry, words, session, routing)).toBe(true)
    } finally {
      await ws.close()
    }
  })
})
