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

import { makeVar, VarAttr, withValue } from '../../shell/variable.ts'
import { seedVar, setAttr } from './state.ts'
import { varsFromEntries, varsFromEnv, varsFromFields, varsToFields } from './session.ts'
import { describe, expect, it } from 'vitest'
import { SessionState } from './session.ts'
import { MountMode, PathSpec } from '../../types.ts'
import type { Decision } from '../../policy/types.ts'
import { trees } from '../../test-utils.ts'
import { Outcome, Scope } from '../../policy/types.ts'
import { makeArray } from '../../shell/array.ts'
import { Channel } from '../../shell/console/index.ts'
import { DEFAULT_PATH, FD_STDERR, FD_STDOUT } from '../../shell/constants.ts'
import { type Descriptor, FileDescription, Inherited } from '../../shell/descriptors.ts'

describe('SessionState', () => {
  it('defaults cwd=/ and an env holding only the seeded $PWD', () => {
    const s = new SessionState({ sessionId: 'x' })
    expect(s.cwd).toBe('/')
    // bash exports $PWD from startup, so even a session that never ran
    // `cd` has one, a PATH when the environment gives none, and IFS.
    expect(s.env).toEqual({ PWD: '/', PATH: DEFAULT_PATH, IFS: ' \t\n', OPTIND: '1', OPTERR: '1' })
    expect(s.functions).toEqual({})
    expect(s.lastExitCode).toBe(0)
  })

  it('cwd and env are mutable', () => {
    const s = new SessionState({ sessionId: 'x' })
    s.cwd = '/data'
    seedVar(s, 'FOO', 'bar')
    expect(s.cwd).toBe('/data')
    expect(s.env.FOO).toBe('bar')
  })

  it('toJSON includes only the serializable fields, snake_case like Python', () => {
    const s = new SessionState({ sessionId: 'x', cwd: '/a', vars: varsFromEnv({ K: 'V' }) })
    const json = s.toDict()
    expect(json).toEqual({
      session_id: 'x',
      cwd: '/a',
      env: { K: 'V', PWD: '/a', PATH: DEFAULT_PATH, IFS: ' \t\n', OPTIND: '1', OPTERR: '1' },
      // The attributes ride beside the values rather than being guessed
      // on the way back in: `varsFromEnv` exports what it seeds, so both
      // names carry `x` here, the seeded OPTIND its `i`, while the seeded
      // PATH, like a plain `Y=1`, carries no entry at all and restores
      // unexported.
      var_attrs: { K: 'x', PWD: 'x', OPTIND: 'i' },
      created_at: s.createdAt,
      generation: 0,
    })
    expect('functions' in json).toBe(false)
    expect('lastExitCode' in json).toBe(false)
  })

  it('fromJSON round-trips', () => {
    const original = new SessionState({ sessionId: 'x', cwd: '/a', vars: varsFromEnv({ K: 'V' }) })
    const restored = SessionState.fromDict(
      original.toDict() as {
        session_id: string
        cwd: string
        env: Record<string, string>
        created_at: number
      },
    )
    expect(restored.sessionId).toBe('x')
    expect(restored.cwd).toBe('/a')
    expect(restored.env).toEqual({
      K: 'V',
      PWD: '/a',
      PATH: DEFAULT_PATH,
      IFS: ' \t\n',
      OPTIND: '1',
      OPTERR: '1',
    })
  })

  it('round-trips mountModes through toJSON/fromJSON', () => {
    const original = new SessionState({
      sessionId: 'x',
      mountModes: new Map([
        ['/s3', MountMode.READ],
        ['/scratch', MountMode.WRITE],
      ]),
    })
    const json = original.toDict()
    expect(json.mount_modes).toEqual({ '/s3': 'read', '/scratch': 'write' })
    const restored = SessionState.fromDict(
      json as { session_id: string; mount_modes?: Record<string, MountMode> | null },
    )
    expect(restored.mountModes?.get('/s3')).toBe(MountMode.READ)
    expect(restored.mountModes?.get('/scratch')).toBe(MountMode.WRITE)
  })

  it('round-trips what the shell keeps between lines, and omits what a fresh one has', () => {
    const fresh = new SessionState({ sessionId: 'a' }).toDict()
    for (const key of ['aliases', 'shell_options', 'shopts', 'umask', 'logical_cwd', 'exit_trap'])
      expect(key in fresh).toBe(false)
    const original = new SessionState({ sessionId: 'rt', shellOptions: { pipefail: true } })
    original.aliases = { ll: 'ls -l' }
    original.shopts = { nullglob: true }
    original.umask = 0o077
    original.logicalCwd = '/link'
    original.exitTrap = 'echo bye'
    original.errTrap = ''
    const restored = SessionState.fromDict(
      original.toDict() as Parameters<typeof SessionState.fromDict>[0],
    )
    expect(restored.aliases).toEqual({ ll: 'ls -l' })
    expect(restored.shellOptions).toEqual({ pipefail: true })
    expect(restored.shopts).toEqual({ nullglob: true })
    expect(restored.umask).toBe(0o077)
    expect(restored.logicalCwd).toBe('/link')
    expect([restored.exitTrap, restored.errTrap, restored.returnTrap]).toEqual([
      'echo bye',
      '',
      null,
    ])
  })

  it('round-trips the profile name and omits it when none', () => {
    expect('profile' in new SessionState({ sessionId: 'a' }).toDict()).toBe(false)
    const original = new SessionState({ sessionId: 'rt', profile: 'admin' })
    const json = original.toDict()
    expect(json.profile).toBe('admin')
    expect(
      SessionState.fromDict(json as { session_id: string; profile?: string | null }).profile,
    ).toBe('admin')
    expect(original.fork().profile).toBe('admin')
  })

  it('toJSON omits mount_modes when unrestricted', () => {
    const s = new SessionState({ sessionId: 'x' })
    expect('mount_modes' in s.toDict()).toBe(false)
    expect(SessionState.fromDict({ session_id: 'x' }).mountModes).toBeNull()
  })

  it('round-trips the path axis through toJSON/fromJSON', () => {
    const original = new SessionState({
      sessionId: 'x',
      visibility: {
        shown: {
          entries: [
            { path: '/repo/public', mode: MountMode.READ },
            { path: '/repo/notes', mode: null },
          ],
        },
      },
      hideReasons: [{ patterns: ['/repo/vendor'], reason: 'licensing noise' }],
    })
    const json = original.toDict()
    expect(json.shown_paths).toEqual({
      entries: [{ path: '/repo/public', mode: 'read' }, { path: '/repo/notes' }],
    })
    expect(json.hide_reasons).toEqual([{ patterns: ['/repo/vendor'], reason: 'licensing noise' }])
    const restored = SessionState.fromDict(
      json as {
        session_id: string
        shown_paths?: { entries?: { path: string; mode?: MountMode }[] } | null
        hide_reasons?: { patterns?: string[]; reason?: string }[] | null
      },
    )
    expect(restored.visibility.shown).toEqual(original.visibility.shown)
    expect(restored.hideReasons).toEqual(original.hideReasons)
    const forked = restored.fork({ sessionId: 'y' })
    expect(forked.visibility.shown).toEqual(original.visibility.shown)
    expect(forked.hideReasons).toEqual(original.hideReasons)
  })

  it('toJSON omits the path axis when the document states none', () => {
    const s = new SessionState({ sessionId: 'x' })
    expect('shown_paths' in s.toDict()).toBe(false)
    expect('hide_reasons' in s.toDict()).toBe(false)
    expect(SessionState.fromDict({ session_id: 'x' }).visibility.shown).toBeNull()
    expect(SessionState.fromDict({ session_id: 'x' }).hideReasons).toEqual([])
  })
})

describe('SessionState.fork', () => {
  it('copies every field, including mountModes and shellOptions', () => {
    const original = new SessionState({
      sessionId: 'orig',
      cwd: '/disk',
      mountModes: new Map([
        ['/s3', MountMode.READ],
        ['/dev', MountMode.EXEC],
        ['/', MountMode.EXEC],
      ]),
      shellOptions: { errexit: true },
      vars: {
        FOO: makeVar('bar'),
        HOME: makeVar(null, new Set([VarAttr.Readonly])),
        ARGV: makeVar(makeArray(['a', 'b'])),
      },
      positionalArgs: ['x'],
      lastExitCode: 7,
    })
    const forked = original.fork({})
    expect(forked.sessionId).toBe('orig')
    expect(forked.cwd).toBe('/disk')
    expect(forked.env).toEqual({
      FOO: 'bar',
      PWD: '/disk',
      PATH: DEFAULT_PATH,
      IFS: ' \t\n',
      OPTIND: '1',
      OPTERR: '1',
    })
    expect(forked.mountModes).toBe(original.mountModes)
    expect(forked.shellOptions).toEqual({ errexit: true })
    expect(forked.readonlyVars.has('HOME')).toBe(true)
    expect(forked.arrays).toEqual({ ARGV: makeArray(['a', 'b']) })
    expect(forked.positionalArgs).toEqual(['x'])
    expect(forked.lastExitCode).toBe(7)
  })

  it('applies overrides without mutating the original', () => {
    const original = new SessionState({
      sessionId: 'orig',
      cwd: '/disk',
      vars: varsFromEnv({ FOO: 'bar' }),
    })
    const forked = original.fork({ cwd: '/ram', vars: varsFromEnv({ BAZ: 'qux' }) })
    expect(forked.cwd).toBe('/ram')
    // $PWD follows the caller-supplied cwd rather than staying stale.
    expect(forked.env).toEqual({
      BAZ: 'qux',
      PWD: '/ram',
      PATH: DEFAULT_PATH,
      IFS: ' \t\n',
      OPTIND: '1',
      OPTERR: '1',
    })
    expect(original.cwd).toBe('/disk')
    expect(original.env).toEqual({
      FOO: 'bar',
      PWD: '/disk',
      PATH: DEFAULT_PATH,
      IFS: ' \t\n',
      OPTIND: '1',
      OPTERR: '1',
    })
  })

  // A caller-supplied cwd has no typed spelling behind it, so carrying the
  // source's logical name over would make the fork's pwd describe a
  // directory it is not in — the bug an `execute({cwd})` call hit.
  it('drops the logical cwd when the caller overrides cwd', () => {
    const original = new SessionState({
      sessionId: 'orig',
      cwd: '/data/deep/real',
      logicalCwd: '/data/lk',
    })
    expect(original.fork({ cwd: '/ram' }).logicalCwd).toBeUndefined()
    expect(original.fork({}).logicalCwd).toBe('/data/lk')
  })

  it('keeps an explicitly supplied logical cwd alongside a cwd override', () => {
    const original = new SessionState({ sessionId: 'orig', cwd: '/a' })
    const forked = original.fork({ cwd: '/data/deep/real', logicalCwd: '/data/lk' })
    expect(forked.logicalCwd).toBe('/data/lk')
  })

  it('deep-copies mutable containers so mutations on the fork do not leak', () => {
    const original = new SessionState({
      sessionId: 'orig',
      vars: { FOO: makeVar('bar'), A: makeVar(makeArray(['1'])) },
    })
    const forked = original.fork({})
    seedVar(forked, 'NEW', 'leaked?')
    forked.arrays.A?.set(1, '2')
    expect('NEW' in original.env).toBe(false)
    expect(original.arrays.A).toEqual(makeArray(['1']))
  })

  it('round-trips function marks and keeps each fork its own', () => {
    const parent = new SessionState({
      sessionId: 's',
      functions: { f: 'f() { echo a; }' },
      readonlyFunctions: new Set(['f']),
      exportedFunctions: new Set(['f']),
    })
    const restored = SessionState.fromDict(
      parent.toDict() as Parameters<typeof SessionState.fromDict>[0],
    )
    expect(restored.readonlyFunctions).toEqual(new Set(['f']))
    expect(restored.exportedFunctions).toEqual(new Set(['f']))
    restored.fork().exportedFunctions.clear()
    expect(restored.exportedFunctions).toEqual(new Set(['f']))
  })
})

describe('SessionState.fromJSON', () => {
  it('keeps the startup vars a recorded session unset', () => {
    const s = new SessionState({ sessionId: 's' })
    for (const name of ['OPTIND', 'OPTERR', 'IFS']) s.vars.delete(name)
    const back = SessionState.fromDict(s.toDict() as Parameters<typeof SessionState.fromDict>[0])
    expect(['OPTIND', 'OPTERR', 'IFS'].filter((name) => back.vars.has(name))).toEqual([])
    const bare = SessionState.fromDict({ session_id: 's', env: { A: '1' } })
    expect(bare.vars.get('OPTIND')).toEqual(makeVar('1', new Set([VarAttr.Integer])))
  })

  it('keeps the names declared and never assigned', () => {
    const record = {
      session_id: 'rt',
      env: {},
      arrays: { y: {}, w: { 0: '1' } },
      assocs: { m: {} },
      var_attrs: { z: 'i' },
      unassigned: ['m', 'x', 'y', 'z'],
    }
    const restored = SessionState.fromDict(
      SessionState.fromDict(record).toDict() as Parameters<typeof SessionState.fromDict>[0],
    )
    expect(['m', 'w', 'x', 'y', 'z'].map((name) => restored.vars.shell.declaration(name))).toEqual([
      'declare -A m',
      'declare -a w=([0]="1")',
      'declare -- x',
      'declare -a y',
      'declare -i z',
    ])
    expect(restored.toDict().unassigned).toEqual(['m', 'x', 'y', 'z'])
  })
})

describe('SessionState.newShell', () => {
  it('starts from the environment', () => {
    const exported = new Set([VarAttr.Export])
    const token = { source: 'env', ref: '', key: 'TOKEN', eager: false }
    const parent = new SessionState({
      sessionId: 's',
      cwd: '/w',
      vars: {
        PLAIN: makeVar('p'),
        OUT: makeVar('o', new Set([VarAttr.Export, VarAttr.Readonly])),
        ARR: makeVar(makeArray(['a']), exported),
        UNSET: makeVar(null, exported),
        IFS: makeVar(',', exported),
        TOKEN: { value: null, attrs: exported, managed: token },
        OPTIND: makeVar('5', exported),
        RANDOM: makeVar('42', exported),
      },
      functions: { f: 'f() { :; }', g: 'g() { :; }' },
      exportedFunctions: new Set(['f']),
      readonlyFunctions: new Set(['f']),
      shellOptions: { errexit: true },
      lastExitCode: 1,
    })
    parent.aliases = { a: 'echo' }
    parent.umask = 0o077
    parent.getoptsPos = 2
    parent.getoptsOptind = 1
    const child = parent.newShell()
    expect(Object.fromEntries(child.vars.records())).toEqual({
      OUT: makeVar('o', exported),
      TOKEN: { value: null, attrs: exported, managed: token },
      OPTIND: makeVar('1', new Set([VarAttr.Integer, VarAttr.Export])),
      OPTERR: makeVar('1'),
      RANDOM: makeVar('42', exported),
      PWD: makeVar('/w', exported),
      PATH: makeVar(DEFAULT_PATH),
      IFS: makeVar(' \t\n'),
    })
    expect(child.functions).toEqual({ f: 'f() { :; }' })
    expect(child.exportedFunctions).toEqual(new Set(['f']))
    expect(child.readonlyFunctions).toEqual(new Set())
    expect([child.aliases, child.shellOptions]).toEqual([{}, {}])
    expect([child.lastExitCode, child.cwd, child.umask]).toEqual([0, '/w', 0o077])
    expect([child.getoptsPos, child.getoptsOptind]).toEqual([0, null])
    expect(Object.keys(parent.functions)).toEqual(['f', 'g'])
    expect(parent.vars.get('PLAIN')).toEqual(makeVar('p'))
  })
})

describe('ownRecord', () => {
  it('session records treat prototype-colliding names as ordinary keys', () => {
    const session = new SessionState({ sessionId: 's' })
    seedVar(session, '__proto__', '5')
    expect(session.env.__proto__).toBe('5')
    expect(Object.getPrototypeOf(session.env)).toBe(null)
    // A helper defeats TS resolving `.toString` to the Object method.
    const read = (record: Record<string, string>, name: string): string | undefined => record[name]
    expect(read(session.env, 'toString')).toBeUndefined()
    expect('toString' in session.functions).toBe(false)
  })

  it('fork keeps the null prototype and copies prototype-named entries', () => {
    const session = new SessionState({ sessionId: 's' })
    seedVar(session, '__proto__', '5')
    const forked = session.fork()
    expect(forked.env.__proto__).toBe('5')
    expect(Object.getPrototypeOf(forked.env)).toBe(null)
    seedVar(forked, '__proto__', '6')
    expect(session.env.__proto__).toBe('5')
  })
})

describe('a stored session keeps its attributes', () => {
  it('round-trips without promoting anything', () => {
    // The bug this replaced: `toJSON` wrote every scalar under `env` and
    // `fromJSON` read `env` as a process environment, so one flush and
    // reload turned a plain `X=hello` into an exported one and shipped it
    // to every child runtime.
    const s = new SessionState({ sessionId: 's1' })
    seedVar(s, 'PLAIN', 'hello')
    s.vars.set('EXPO', makeVar('world', new Set([VarAttr.Export])))
    s.vars.set('MARKED', makeVar(null, new Set([VarAttr.Readonly])))
    const back = SessionState.fromDict(s.toDict() as Parameters<typeof SessionState.fromDict>[0])
    expect(back.vars.get('PLAIN')?.attrs.size).toBe(0)
    expect(back.vars.get('PLAIN')?.value).toBe('hello')
    expect([...(back.vars.get('EXPO')?.attrs ?? [])]).toEqual([VarAttr.Export])
    expect(back.vars.get('MARKED')?.value).toBe(null)
    expect([...(back.vars.get('MARKED')?.attrs ?? [])]).toEqual([VarAttr.Readonly])
  })

  it('reads a payload with no attributes as a process environment', () => {
    // An embedder's record, or one another writer hand-built, carries
    // values and no letters. That shape *is* a process environment, so
    // every name in it is exported -- which is what `ws.env = {...}` and
    // a cross-language handoff both mean.
    const back = SessionState.fromDict({ session_id: 'x', env: { A: '1' } })
    expect([...(back.vars.get('A')?.attrs ?? [])]).toEqual([VarAttr.Export])
  })

  it('writes var_attrs even when empty', () => {
    // Its *presence* is the discriminator, so it has to be there even
    // with nothing in it. Written only when non-empty, a session whose
    // last attribute had been cleared serialized as a bare process
    // environment, and the reload re-exported everything it held.
    const s = new SessionState({ sessionId: 's1' })
    seedVar(s, 'X', 'secret')
    // `export -n PWD` and `unset OPTIND` clear the attributes a fresh
    // session carries.
    setAttr(s, 'PWD', VarAttr.Export, false)
    s.vars.delete('OPTIND')
    const json = s.toDict() as { var_attrs: Record<string, string> }
    expect(json.var_attrs).toEqual({})
    const back = SessionState.fromDict(json as never)
    expect(back.vars.get('X')?.attrs.has(VarAttr.Export)).toBe(false)
  })

  it('carries an unset marked name through with no value', () => {
    const s = new SessionState({ sessionId: 's1' })
    s.vars.set('Z', makeVar(null, new Set([VarAttr.Export])))
    const json = s.toDict() as { env: Record<string, string>; var_attrs: Record<string, string> }
    expect('Z' in json.env).toBe(false)
    expect(json.var_attrs.Z).toBe('x')
  })
})

describe('the command trees round-trip through the record', () => {
  it('writes the Python spelling and reads it back', () => {
    const own = trees({ rm: 'deny' }, { '/repo': { git: { push: 'ask' } } })
    const s = new SessionState({ sessionId: 's1', commands: own })
    const d = s.toDict()
    expect(d.command_trees).toEqual([
      { mount: '', commands: { rm: 'deny' } },
      { mount: '/repo', commands: { git: { push: 'ask' } } },
    ])
    expect('commands' in d).toBe(false)
    const back = SessionState.fromDict(d as Parameters<typeof SessionState.fromDict>[0])
    expect(back.commands).toEqual(own)
    expect('command_trees' in new SessionState({ sessionId: 's2' }).toDict()).toBe(false)
    expect(s.fork().commands).toBe(s.commands)
  })
})

describe('decision records round-trip through the record', () => {
  it('writes the Python spelling and reads it back', () => {
    const rule = {
      reason: 'sign-off',
      decision: Outcome.ASK,
      at: '',
      commands: ['git push'],
      paths: [],
      mount: '',
    }
    const base = {
      sessionId: 's1',
      command: 'git',
      cwd: '/repo',
      paths: [],
      reason: 'sign-off',
      rule,
      note: '',
    }
    const records: Decision[] = [
      { ...base, id: 'd1', argv: ['push'], outcome: Outcome.ALLOW, scope: Scope.SESSION },
      { ...base, id: 'd2', argv: ['push', '--force'], outcome: Outcome.DENY, scope: Scope.ONCE },
    ]
    const s = new SessionState({ sessionId: 's1', decisions: records })
    const d = s.toDict() as { decisions?: { id: string; outcome: string; scope: string }[] }
    expect(d.decisions?.map((r) => [r.id, r.outcome, r.scope])).toEqual([
      ['d1', 'allow', 'session'],
      ['d2', 'deny', 'once'],
    ])
    const back = SessionState.fromDict(d as Parameters<typeof SessionState.fromDict>[0])
    expect(back.decisions).toEqual(records)
    // Nothing held writes nothing, and a fork carries what is held.
    expect('decisions' in new SessionState({ sessionId: 's2' }).toDict()).toBe(false)
    expect(s.fork().decisions).toEqual(records)
  })
})

describe('varsFromEntries', () => {
  it('a bare string is the exported literal short form', () => {
    const vars = varsFromEntries({ APP: 'integ' })
    expect(vars.APP?.value).toBe('integ')
    expect(vars.APP?.attrs).toEqual(new Set([VarAttr.Export]))
    expect(vars.APP?.managed).toBeUndefined()
  })

  it('a literal entry compiles readonly and export attrs', () => {
    const vars = varsFromEntries({ EDITOR: { value: 'vi', readonly: true, export: false } })
    expect(vars.EDITOR?.value).toBe('vi')
    expect(vars.EDITOR?.attrs).toEqual(new Set([VarAttr.Readonly]))
  })

  it('a managed entry is exported, unset, and carries the pointer', () => {
    const vars = varsFromEntries({ TOKEN: { from: 'aws-sm', ref: 'prod/tokens', key: 'api' } })
    const v = vars.TOKEN
    expect(v?.value).toBeNull()
    expect(v?.attrs).toEqual(new Set([VarAttr.Export]))
    expect(v?.managed).toEqual({ source: 'aws-sm', ref: 'prod/tokens', key: 'api', eager: false })
  })

  it('key defaults to the variable name and eager parses', () => {
    const vars = varsFromEntries({ TOKEN: { from: 'env', fetch: 'eager' } })
    expect(vars.TOKEN?.managed).toEqual({ source: 'env', ref: '', key: 'TOKEN', eager: true })
  })

  it('an already-parsed entry passes back through', () => {
    const entry = { from: 'env', ref: '', fetch: 'lazy' as const }
    expect(varsFromEntries({ T: entry }).T?.managed?.source).toBe('env')
  })

  it('a bad entry throws naming the rule', () => {
    expect(() => varsFromEntries({ X: { value: 'v', from: 'env' } })).toThrow(/not both/)
  })
})

describe('managed serialization', () => {
  function managedSession(value: string | null): SessionState {
    const session = new SessionState({ sessionId: 's', cwd: '/' })
    session.vars.set('TOKEN', {
      value,
      attrs: new Set([VarAttr.Export]),
      managed: { source: 'aws-sm', ref: 'prod/tokens', key: 'api', eager: false },
    })
    return session
  }

  it('serializes the pointer, never the value', () => {
    const session = managedSession('s3cr3t')
    const data = session.toDict()
    expect(JSON.parse(JSON.stringify(session))).toEqual(data)
    expect(JSON.stringify(session)).not.toContain('s3cr3t')
    expect(JSON.stringify(data)).not.toContain('s3cr3t')
    expect((data.env as Record<string, string>).TOKEN).toBeUndefined()
    expect((data.var_attrs as Record<string, string>).TOKEN).toBe('x')
    expect(data.managed).toEqual({
      TOKEN: { from: 'aws-sm', ref: 'prod/tokens', key: 'api' },
    })
  })

  it('serializes only the pointer for managed arrays', () => {
    const managed = { source: 'env', ref: '', key: 'TOKEN', eager: false }
    const session = new SessionState({
      sessionId: 's',
      vars: {
        INDEXED: { ...makeVar(makeArray(['sensitive'])), managed },
        KEYED: { ...makeVar({ key: 'sensitive' }), managed },
        PLAIN: makeVar(makeArray(['public'])),
        MAP: makeVar({ key: 'public' }),
      },
    })
    const data = session.toDict()
    expect(JSON.stringify(data)).not.toContain('sensitive')
    const pointer = { from: 'env', ref: '', key: 'TOKEN' }
    expect(data.managed).toEqual({ INDEXED: pointer, KEYED: pointer })
    expect(data.arrays).toEqual({ PLAIN: { '0': 'public' } })
    expect(data.assocs).toEqual({ MAP: { key: 'public' } })
  })

  it('writes fetch only when eager', () => {
    const session = new SessionState({ sessionId: 's', cwd: '/' })
    session.vars.set('E', {
      value: null,
      attrs: new Set([VarAttr.Export]),
      managed: { source: 'env', ref: '', key: 'E', eager: true },
    })
    const data = session.toDict()
    expect(data.managed).toEqual({ E: { from: 'env', ref: '', key: 'E', fetch: 'eager' } })
  })

  it('round-trips as declared-but-unfetched', () => {
    const data = managedSession('s3cr3t').toDict()
    const restored = SessionState.fromDict(data as Parameters<typeof SessionState.fromDict>[0])
    const v = restored.vars.get('TOKEN')
    expect(v?.value).toBeNull()
    expect(v?.attrs).toEqual(new Set([VarAttr.Export]))
    expect(v?.managed).toEqual({ source: 'aws-sm', ref: 'prod/tokens', key: 'api', eager: false })
  })

  it('discards a value a tampered payload smuggles into env', () => {
    const data = managedSession(null).toDict()
    ;(data.env as Record<string, string>).TOKEN = 'smuggled'
    const restored = SessionState.fromDict(data as Parameters<typeof SessionState.fromDict>[0])
    expect(restored.vars.get('TOKEN')?.value).toBeNull()
    expect(restored.vars.get('TOKEN')?.managed).not.toBeUndefined()
  })

  it('restores managed pointers over stored array values', () => {
    const data = managedSession('s3cr3t').toDict()
    for (const extra of [
      { arrays: { TOKEN: { '0': 'planted' } } },
      { assocs: { TOKEN: { key: 'planted' } } },
    ]) {
      const restored = SessionState.fromDict({ ...data, session_id: 's', ...extra })
      expect(restored.vars.get('TOKEN')?.value).toBeNull()
      expect(restored.vars.get('TOKEN')?.managed).toBeDefined()
      expect(JSON.stringify(restored.toDict())).not.toContain('planted')
    }
  })
})

describe('varsToFields / varsFromFields', () => {
  it('round trips the pointer, never a value', () => {
    const table = varsFromEntries({
      TOKEN: { from: 'aws-sm', ref: 'prod', key: 'api' },
      MODE: 'prod',
    })
    const fields = varsToFields(table)
    expect(fields.env).toEqual({ MODE: 'prod' })
    expect(fields.managed).toEqual({ TOKEN: { from: 'aws-sm', ref: 'prod', key: 'api' } })
    const restored = varsFromFields(fields)
    expect(restored.TOKEN?.value).toBeNull()
    expect(restored.TOKEN?.managed).toEqual({
      source: 'aws-sm',
      ref: 'prod',
      key: 'api',
      eager: false,
    })
    expect(restored.MODE).toEqual(table.MODE)
  })

  it('round trips eager', () => {
    const table = varsFromEntries({ E: { from: 'aws-sm', ref: 'prod', fetch: 'eager' } })
    const restored = varsFromFields(varsToFields(table))
    expect(restored.E?.managed?.eager).toBe(true)
  })

  it('never writes a fetched value', () => {
    const table = varsFromEntries({ T: { from: 'aws-sm', ref: 'prod' } })
    const seeded = table.T
    if (seeded === undefined) throw new Error('seeded var missing')
    table.T = withValue(seeded, 'plain')
    const fields = varsToFields(table)
    expect(fields.env).toEqual({})
    expect(varsFromFields(fields).T?.value).toBeNull()
  })
})

describe('a profile network', () => {
  it('survives the record', () => {
    const session = new SessionState({ sessionId: 's' })
    session.network = { allowed_domains: ['*.github.com'] }
    const data = JSON.parse(JSON.stringify(session.toDict())) as Parameters<
      typeof SessionState.fromDict
    >[0]
    expect(SessionState.fromDict(data).network).toEqual({ allowed_domains: ['*.github.com'] })
    expect(new SessionState({ sessionId: 't' }).toDict()).not.toHaveProperty('network')
  })
})

describe('SessionState.newShell HOME', () => {
  it('carries HOME as a login exports it', () => {
    const parent = new SessionState({ sessionId: 's', vars: { HOME: makeVar('/root') } })
    expect(parent.newShell().vars.get('HOME')).toEqual(makeVar('/root'))
    expect(new SessionState({ sessionId: 's' }).newShell().vars.has('HOME')).toBe(false)
  })
})

describe('the streams an exec moved', () => {
  /** Point a session's stdout at a file, as `exec > path` does. */
  const execStdout = (session: SessionState, path: string): Descriptor => {
    const file = new FileDescription(PathSpec.fromStrPath(path))
    const bound: Descriptor = { identity: path, append: false, source: null, file }
    session.execStdout = path
    session.descriptors.set(FD_STDOUT, bound)
    return bound
  }

  it('moved is where an exec put a stream beneath the redirects run', () => {
    const session = new SessionState({ sessionId: 't' })
    expect(session.moved(FD_STDOUT)).toBeNull()
    const log = execStdout(session, '/data/log')
    expect(session.moved(FD_STDOUT)).toBe(log)
    expect(session.moved(FD_STDERR)).toBeNull()
    // `cmd >f` takes fd 1 over: what runs under it finds it as given, and an
    // asker around it still finds the log.
    const held = new Inherited(session.terminal, Channel.STDOUT)
    const given: Descriptor = { identity: '/data/f', append: false, source: null, file: null }
    session.levels.push({
      shadowed: new Map([[FD_STDOUT, { held, moved: log, given }]]),
      began: new Map(),
      before: new Map(),
    })
    session.execStdout = null
    session.descriptors.set(FD_STDOUT, given)
    expect(session.moved(FD_STDOUT)).toBeNull()
    expect(session.moved(FD_STDOUT, 0)).toBe(log)
    expect(session.rebound(FD_STDOUT)).toBeNull()
    const inner = execStdout(session, '/data/g')
    expect(session.moved(FD_STDOUT)).toBe(inner)
    expect(session.moved(FD_STDOUT, 0)).toBe(log)
    expect(session.rebound(FD_STDOUT)).toBe(inner)
  })

  it('rebound starts from the innermost redirect', () => {
    const session = new SessionState({ sessionId: 't' })
    const log = execStdout(session, '/data/log')
    expect(session.rebound(FD_STDOUT)).toBe(log)
    session.levels.push({
      shadowed: new Map(),
      began: new Map([[FD_STDOUT, log]]),
      before: new Map(),
    })
    expect(session.rebound(FD_STDOUT)).toBeNull()
    const stream = new Inherited(session.terminal, Channel.STDOUT)
    const back: Descriptor = { identity: '&1', append: false, source: null, file: null, stream }
    session.execStdout = null
    session.descriptors.set(FD_STDOUT, back)
    expect(session.rebound(FD_STDOUT)).toBe(back)
  })

  it('gives a child shell the streams its parent moved', () => {
    const session = new SessionState({ sessionId: 't' })
    const log = execStdout(session, '/data/log')
    for (const child of [session.subshell(), session.newShell()]) {
      // It passes them up to the parent, which sends them on to the log.
      expect(child.descriptors.get(FD_STDOUT)).toBe(log)
      expect(child.moved(FD_STDOUT)).toBeNull()
      expect(child.rebound(FD_STDOUT)).toBeNull()
      const inner = execStdout(child, '/data/inner')
      expect(child.moved(FD_STDOUT)).toBe(inner)
    }
    expect(session.moved(FD_STDOUT)).toBe(log)
  })
})
