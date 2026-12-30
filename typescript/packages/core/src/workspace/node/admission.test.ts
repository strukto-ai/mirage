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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { voicedStderr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { command } from '../../commands/registry.ts'
import { SPECS } from '../../commands/spec/index.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { IOResult, materialize } from '../../io/types.ts'
import type { Action, AskHandler } from '../../policy/index.ts'
import { Outcome, PolicyDenied, Scope } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import type { CommandContext } from '../../policy/types.ts'
import { ruleTable } from '../../rs/policy.ts'
import { Runtime } from '../../runtime/base.ts'
import { LINE_EXECUTOR, type LineExecutorMixin } from '../../runtime/mixin.ts'
import type { OutputFn, RunResult } from '../../runtime/types.ts'
import { trees } from '../../test-utils.ts'
import { parse } from '../../shell/parse/parse.ts'
import { Limit, MountMode, type PathSpec } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { classifyParts } from '../expand/classify/parts.ts'
import { Consumer } from '../lookup/types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { setProgramInvocation } from '../../context/session_context.ts'
import { admit, Admitted, commandsHeld, loopCommandGate, loopCommandHeld } from './admission.ts'
import { admitLine } from './prejudge.ts'
import type { CommandFn, Context } from '../../commands/types.ts'

const DEC = new TextDecoder()

function gateCtx(tokens: string[]): CommandContext {
  return {
    command: tokens[0] ?? '',
    paths: [],
    argv: tokens.slice(1),
    cwd: '/',
    tokens,
  }
}

const DOC = SessionProfile({
  commands: {
    '*': 'deny',
    cat: ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret*'] }],
    rm: 'allow',
    ls: ['allow', { decision: 'deny', reason: 'private', paths: ['/data/private'] }],
    ln: 'allow',
    echo: 'allow',
    head: 'allow',
    grep: ['allow', { decision: 'deny', reason: 'private', paths: ['/data/private'] }],
    rg: ['allow', { decision: 'deny', reason: 'private', paths: ['/data/private'] }],
    cd: 'allow',
    xargs: 'allow',
    sh: 'allow',
    mkdir: 'allow',
    eval: 'allow',
    source: 'allow',
  },
})

const open: Workspace[] = []
afterEach(async () => {
  for (const ws of open.splice(0)) await ws.close()
})

function ws(profile: SessionProfile | null = DOC): Workspace {
  const w = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      ...(profile !== null ? { profiles: { default: profile } } : {}),
    },
  )
  open.push(w)
  return w
}

describe('admission', () => {
  it('cats 9000 long absolute operands with an unrelated path rule', async () => {
    const ram = new RAMVFS()
    const names = Array.from(
      { length: 9000 },
      (_, index) => String(index).padStart(6, '0') + 'x'.repeat(388),
    )
    for (const name of names) ram.store.files.set('/' + name, new Uint8Array([120]))
    const w = new Workspace(
      { '/data': ram },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({
            commands: { '*': { decision: 'deny', reason: 'elsewhere', paths: ['/secret'] } },
          }),
        },
      },
    )
    open.push(w)
    const result = await w.shell('cat ' + names.map((name) => '/data/' + name).join(' '))
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(await materialize(result.stdout))).toBe('x'.repeat(9000))
    expect(DEC.decode(await materialize(result.stderr))).toBe('')
  }, 30000)

  it('a bare listing reads the working directory', async () => {
    // `ls`, `find`, `du`, `tree` and `grep -r` typed bare read the cwd,
    // an operand the executor injects after the gate; a rule on that
    // directory has to see it here, as the operand typed `.`.
    const w = ws()
    await w.shell('mkdir -p /data/private && echo x > /data/private/f')
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const run = async (name: string, args: string[], stdin: Uint8Array | null = null) => {
      const words = await classifyParts([name, ...args], w.registry, session.cwd)
      const decision = await admit(
        name,
        args,
        words.slice(1),
        session,
        w.registry,
        w.namespace,
        stdin,
      )
      return decision instanceof Admitted ? null : [decision.exitCode, voicedStderr(decision)]
    }
    expect(await run('ls', [])).toBeNull()
    await w.shell('cd /data/private')
    expect(await run('ls', [])).toEqual([
      1,
      "ls: cannot access '.': Permission denied\npolicy denied: private\n",
    ])
    // A named operand replaces the implied one.
    expect(await run('ls', ['/data'])).toBeNull()
    // grep reads the cwd only under -r; rg yields to a piped stdin.
    expect(await run('grep', ['x'])).toBeNull()
    expect(await run('grep', ['-r', 'x'])).toEqual([
      1,
      'grep: /data/private: Permission denied\npolicy denied: private\n',
    ])
    expect(await run('rg', ['x'], new TextEncoder().encode('x\n'))).toBeNull()
    expect(await run('rg', ['x'])).toEqual([
      1,
      'rg: /data/private: Permission denied\npolicy denied: private\n',
    ])
  })

  it('a hidden path is no path to any policy', async () => {
    // A session that cannot see a path must not learn of it from a
    // rule: the gate drops the operand before any method, the rule does
    // not fire, and the line goes on to the dispatcher, which answers ENOENT.
    const w = ws()
    await w.shell('mkdir -p /data/private && echo s > /data/secret')
    const veiled = w.createSession('veiled', {
      profile: { paths: { hide: ['/data/secret', '/data/private'] } },
    })
    const plain = w.sessionManager.get(w.sessionManager.defaultId)
    const run = async (session: typeof plain, name: string, ...args: string[]) => {
      const words = await classifyParts([name, ...args], w.registry, session.cwd)
      const decision = await admit(name, args, words.slice(1), session, w.registry, w.namespace)
      return decision instanceof Admitted ? null : [decision.exitCode, voicedStderr(decision)]
    }
    expect(await run(plain, 'cat', '/data/secret')).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await run(veiled, 'cat', '/data/secret')).toBeNull()
    expect(await run(plain, 'ls', '/data/private')).toEqual([
      1,
      "ls: cannot access '/data/private': Permission denied\npolicy denied: private\n",
    ])
    expect(await run(veiled, 'ls', '/data/private')).toBeNull()
    // The followed target and the implied operand are dropped too.
    await w.shell('ln -s /data/secret /data/l')
    expect(await run(plain, 'cat', '/data/l')).toEqual([
      1,
      'cat: /data/l: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await run(veiled, 'cat', '/data/l')).toBeNull()
    // Whatever the session sees is still read as before.
    expect(await run(veiled, 'cat', '/data/a')).toBeNull()
    await w.shell('echo x > /data/private/f')
    expect(await run(plain, 'grep', '-r', 'x', '/data/private')).toEqual([
      1,
      'grep: /data/private: Permission denied\npolicy denied: private\n',
    ])
    expect(await run(veiled, 'grep', '-r', 'x', '/data/private')).toBeNull()
  })

  it('admitLine reads literal words and refuses the unreadable', async () => {
    const w = ws()
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const reparse = (text: string) => parse(text)
    const line = async (text: string) => {
      const decision = await admitLine(parse(text), session, w.registry, w.namespace, reparse)
      return decision === null ? null : [decision.exitCode, voicedStderr(decision)]
    }
    const unread = (raw: string) =>
      `Permission denied\npolicy denied: cannot read ${raw} before the runtime expands it\n`
    // Quotes and escapes read as the text they name: a quoted path is a
    // path, a quoted head is the command.
    expect(await line('\'cat\' "/data/secret"')).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await line('cat /data/sec\\ret')).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
    // A head only the runtime can expand is refused under any rule.
    expect(await line('$cmd /data/x')).toEqual([126, '$cmd: ' + unread('$cmd')])
    expect(await line('"$cmd" /data/x')).toEqual([126, '"$cmd": ' + unread('"$cmd"')])
    // An argument is refused only where a rule reads that command's
    // arguments: cat has a path rule, echo has none.
    expect(await line('cat "$f"')).toEqual([126, 'cat: ' + unread('"$f"')])
    expect(await line('cat /data/{a,secret}')).toEqual([126, 'cat: ' + unread('/data/{a,secret}')])
    expect(await line('echo "$HOME" $(ls /data)')).toBeNull()
    // What a word runs is admitted in turn.
    expect(await line("eval 'cat /data/secret'")).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await line('eval "$p"')).toEqual([126, '"$p": ' + unread('"$p"')])
    expect(await line('echo $(cat /data/secret)')).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await line('ls | xargs cat')).toEqual([
      126,
      'cat: Permission denied\npolicy denied: runs on operands the gate cannot read\n',
    ])
    expect(await line('ls | xargs echo')).toBeNull()
    expect(await line('source /data/env.sh')).toEqual([
      126,
      'source: Permission denied\npolicy denied: runs lines the gate cannot read\n',
    ])
    expect(await line('/data/run.sh')).toEqual([
      126,
      '/data/run.sh: Permission denied\npolicy denied: runs lines the gate cannot read\n',
    ])
    expect(await line("sh -c 'rm /data/x'; sh -c 'sort'")).toEqual([
      126,
      'sort: Permission denied\npolicy denied: sort is not allowed\n',
    ])
  })

  it('admitLine without rules admits the words as typed', async () => {
    // No command rule in force: nothing is refused for being unreadable,
    // which is what a coded policy always saw.
    const w = ws(null)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const reparse = (text: string) => parse(text)
    for (const text of ['$cmd /data/x', 'eval "$p"', 'source /data/env.sh', 'ls | xargs cat']) {
      expect(await admitLine(parse(text), session, w.registry, w.namespace, reparse)).toBeNull()
    }
  })

  it('admitLine refuses the first offending command', async () => {
    const w = ws()
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const line = (text: string) =>
      admitLine(parse(text), session, w.registry, w.namespace, (t) => parse(t))
    expect(await line('cat /data/a | head -n 1')).toBeNull()
    // An unlisted word anywhere in the line is the allow list's Deny.
    const unlisted = await line('cat /data/a | sort')
    expect(unlisted).not.toBeNull()
    expect([unlisted?.exitCode, DEC.decode(unlisted?.stderr)]).toEqual([
      126,
      'sort: Permission denied\n',
    ])
    // A rule reads the literal words, path-shaped ones as paths.
    const sealed = await line('ls /data && cat /data/secret')
    expect([sealed?.exitCode, DEC.decode(sealed?.stderr)]).toEqual([
      1,
      'cat: /data/secret: Permission denied\n',
    ])
    // The same gate, one command at a time.
    expect(await admit('rm', ['/data/x'], [], session, w.registry, w.namespace)).toBeInstanceOf(
      Admitted,
    )
  })

  it('admitLine classifies bare operands with the spec', async () => {
    // `cat secret` from /data names /data/secret only through cat's
    // spec: the bare word has no path shape for the heuristics, and the
    // runtime resolves it against the cwd exactly as the spec hints do.
    const w = ws()
    await w.shell('cd /data')
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const line = (text: string) =>
      admitLine(parse(text), session, w.registry, w.namespace, (t) => parse(t))
    const sealed = await line('cat secret')
    expect([sealed?.exitCode, DEC.decode(sealed?.stderr)]).toEqual([
      1,
      'cat: secret: Permission denied\n',
    ])
    expect(await line('cat open')).toBeNull()
  })

  it('admitLine reads an interpreter’s script as a path', async () => {
    // The runtime that takes the line runs the interpreter itself, where
    // no dispatcher follows the script read, so the gate types the script
    // slot from the interpreter's spec as it does a mount command's: a
    // bare name under the cwd is the file it names, and once -c or -e
    // names the program no operand is a path.
    const w = ws(
      SessionProfile({
        commands: { '*': { decision: 'deny', reason: 'sealed', paths: ['/data/secret*'] } },
      }),
    )
    await w.shell('cd /data')
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const line = (text: string) =>
      admitLine(parse(text), session, w.registry, w.namespace, (t) => parse(t))
    const sealed = await line('python3 secret.py')
    expect([sealed?.exitCode, DEC.decode(sealed?.stderr)]).toEqual([
      1,
      'python3: secret.py: Permission denied\n',
    ])
    const dashed = await line('node -- secret.js')
    expect([dashed?.exitCode, DEC.decode(dashed?.stderr)]).toEqual([
      1,
      'node: secret.js: Permission denied\n',
    ])
    expect(await line("python3 -c 'print(1)' secret.py")).toBeNull()
    expect(await line('node -e 1 secret.js')).toBeNull()
    expect(await line('python3 open.py')).toBeNull()
  })

  it('admitLine refuses a walk or a glob under a path rule', async () => {
    // Every line executor acts outside the entry gate (a sandbox's own
    // disk), so a command a path rule reads must not reach it with a
    // walk or a pattern in hand: the walk would read entries the gate
    // never judged, and only the runtime would see the matches.
    const w = ws()
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const line = async (text: string) => {
      const decision = await admitLine(parse(text), session, w.registry, w.namespace, (t) =>
        parse(t),
      )
      return decision === null ? null : [decision.exitCode, voicedStderr(decision)]
    }
    expect(await line('grep -r x /data')).toEqual([
      126,
      'grep: Permission denied\npolicy denied: walks a tree the gate cannot follow\n',
    ])
    expect(await line('rg x /data')).toEqual([
      126,
      'rg: Permission denied\npolicy denied: walks a tree the gate cannot follow\n',
    ])
    expect(await line('cat /data/se*')).toEqual([
      126,
      'cat: Permission denied\npolicy denied: expands a pattern only the runtime can read\n',
    ])
    // The judged words still pass: a named clean path, a command no
    // path rule reads, a walker the rules leave alone.
    expect(await line('grep x /data/open.txt')).toBeNull()
    expect(await line('echo /data/*')).toBeNull()
    expect(await line('head -n 1 /data/open.txt')).toBeNull()
  })

  it('admitLine reads redirect targets as words of the command', async () => {
    // The shell opens a redirect target on its own fds, outside the
    // admitted command's gate window, so the gate judges it with the
    // line: `cat < /data/secret` reads the file it protects, and a
    // target only the runtime can expand is unread like any word.
    const w = ws()
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const line = async (text: string) => {
      const decision = await admitLine(parse(text), session, w.registry, w.namespace, (t) =>
        parse(t),
      )
      return decision === null ? null : [decision.exitCode, voicedStderr(decision)]
    }
    expect(await line('cat < /data/secret')).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await line('head -c 1 /data/open > /data/secret2')).toBeNull()
    expect(await line('cat /data/open > /data/secret2')).toEqual([
      1,
      'cat: /data/secret2: Permission denied\npolicy denied: sealed\n',
    ])
    expect(await line('cat < $F')).toEqual([
      126,
      'cat: Permission denied\npolicy denied: cannot read $F before the runtime expands it\n',
    ])
    expect(await line('echo hi > $F')).toBeNull()
    expect(await line("cat /data/open <<< 'body'")).toBeNull()
  })

  // The parse hoists a trailing redirect over whatever precedes it, a `!`
  // included (`! cat < f` is redirected(negated(cat), < f)), and every
  // shape still names the command bash opens the file for.
  const HOISTED = [
    '! cat < /data/secret',
    'echo a && ! cat < /data/secret',
    '! cat < /data/secret | cat',
    'echo x | cat < /data/secret',
    'echo a && echo x | cat < /data/secret',
    'echo a && cat < /data/secret | cat',
    'time cat < /data/secret',
    '! { time cat < /data/secret; }',
  ]

  it.each(HOISTED)('admitLine binds a hoisted redirect to its command: %s', async (text) => {
    const w = ws()
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const decision = await admitLine(parse(text), session, w.registry, w.namespace, (t) => parse(t))
    expect(decision === null ? null : [decision.exitCode, voicedStderr(decision)]).toEqual([
      1,
      'cat: /data/secret: Permission denied\npolicy denied: sealed\n',
    ])
  })

  it.each(HOISTED)('the run judges a hoisted redirect with its command: %s', async (text) => {
    // The run hands a redirect's targets to the gate of the node it runs
    // under them, so a redirect left on a `!` (or a pipeline) never
    // reached `cat`'s gate and `! cat < /data/secret` printed the file.
    const w = ws()
    await w.shell('echo TOPSECRET > /data/secret')
    const io = await w.shell(text)
    expect(DEC.decode(io.stdout)).not.toContain('TOPSECRET')
    expect(DEC.decode(await materialize(io.stderr))).toContain(
      'cat: /data/secret: Permission denied',
    )
    expect(io.decision?.reason).toBe('sealed')
  })
  it('the admitted gate judges what the line did not name', () => {
    const rules = trees({
      grep: [
        { decision: 'deny', reason: 'sealed', paths: ['/data/sealed'] },
        { decision: 'ask', reason: 'nod', paths: ['/data/asked/*'] },
      ],
    })
    const ask = ruleTable(rules).find((r) => r.reason === 'nod')
    if (ask === undefined) throw new Error('no ask leaf')
    const gate = new Admitted({
      rules,
      ctx: gateCtx(['grep', '-r', 'x', '/data']),
      judged: new Set(['/data']),
      granted: [],
    })
    gate.check('/data')
    gate.check('/data/open/o')
    let thrown: unknown = null
    try {
      gate.check('/data/sealed/s')
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(PolicyDenied)
    expect((thrown as PolicyDenied).message).toBe('Permission denied')
    expect((thrown as PolicyDenied).decision?.reason).toBe('sealed')
    expect((thrown as PolicyDenied).virtualPath).toBe('/data/sealed/s')
    try {
      gate.check('/data/asked/a')
      thrown = null
    } catch (err) {
      thrown = err
    }
    expect((thrown as PolicyDenied | null)?.decision?.reason).toBe('nod')
    // An operand the gate judged passes whatever the rules say about it
    // (the line was admitted on it), and a grant under the asking rule
    // opens its scope to the walk.
    const judged = new Admitted({
      rules,
      ctx: gateCtx(['grep', 'x', '/data/asked/a']),
      judged: new Set(['/data/asked/a']),
      granted: [],
    })
    judged.check('/data/asked/a')
    const granted = new Admitted({
      rules,
      ctx: gateCtx(['grep', '-r', 'x', '/data/asked']),
      judged: new Set(['/data/asked']),
      granted: [ask],
    })
    granted.check('/data/asked/a')
  })

  it('the admitted gate scopes each start point on its own', () => {
    // A walk keeps its native op where no rule could reach: the gate of
    // `find /data /other` sets aside only the walk of /data.
    const rules = trees({ '*': { decision: 'deny', reason: 'sealed', paths: ['/data/sealed'] } })
    const gate = new Admitted({
      rules,
      ctx: gateCtx(['find', '/data', '/other']),
      judged: new Set(['/data', '/other']),
      granted: [],
    })
    expect(['/data', '/data/sealed/s', '/other'].map((p) => gate.scopes(p))).toEqual([
      true,
      true,
      false,
    ])
  })

  it('admit reports the grant the line runs under', async () => {
    const w = ws()
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const words = await classifyParts(['rm', '/data/x'], w.registry, session.cwd)
    const verdict = await admit('rm', ['/data/x'], words.slice(1), session, w.registry, w.namespace)
    expect(verdict).toBeInstanceOf(Admitted)
    const admitted = verdict as Admitted
    expect(admitted.ctx.tokens).toEqual(['rm', '/data/x'])
    expect([...admitted.judged]).toEqual(['/data/x'])
    expect(admitted.granted).toEqual([])
  })

  it('admits a command no policy sees unasked', async () => {
    // No rule and no policy can see the command, so no policy is asked and
    // nothing only a policy reads is built: the chain allows it whatever its
    // words. The paths its line names are still read, for the freshness probe
    // and the entries the gate let through.
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const answered = vi.spyOn(w.registry.policies, 'answers')
    const words = await classifyParts(['cat', '/data/x'], w.registry, session.cwd)
    const verdict = await admit(
      'cat',
      ['/data/x'],
      words.slice(1),
      session,
      w.registry,
      w.namespace,
    )
    expect(verdict).toBeInstanceOf(Admitted)
    const admitted = verdict as Admitted
    expect([...admitted.judged]).toEqual(['/data/x'])
    expect(admitted.ctx.paths.map((p) => p.virtual)).toEqual(['/data/x'])
    expect(admitted.ctx.words?.map((word) => word.text)).toEqual(['cat', '/data/x'])
    expect([admitted.ctx.program, admitted.ctx.session]).toEqual([['cat'], undefined])
    expect(answered).not.toHaveBeenCalled()
    await w.close()
  })

  it.each([
    ['pre_command', { preCommand: () => null }],
    ['post_command', { postCommand: () => null }],
  ])('asks a %s policy that can see a command about it', async (_, policy) => {
    // A policy that may answer for the command, or reads it after it runs, is
    // asked about it, with the session it runs in.
    const w = new Workspace(
      { '/data/': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [policy] },
    )
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const words = await classifyParts(['cat', '/data/x'], w.registry, session.cwd)
    const verdict = await admit(
      'cat',
      ['/data/x'],
      words.slice(1),
      session,
      w.registry,
      w.namespace,
    )
    expect(verdict).toBeInstanceOf(Admitted)
    const admitted = verdict as Admitted
    expect(admitted.ctx.paths.map((p) => p.virtual)).toEqual(['/data/x'])
    expect([...admitted.judged]).toEqual(['/data/x'])
    expect(admitted.ctx.session).toBeDefined()
    await w.close()
  })
})

describe('what the handler a command resolves to declares', () => {
  const noop: CommandFn = () => [null, new IOResult()]

  // --token is filled from the session's env; the gate's walk must read it too.
  const ISSUES = new CLI({
    spec: new CommandSpec({
      name: 'issues',
      arguments: [new Argument('--token', { env: 'TOKEN', required: true })],
      subcommands: [
        new CommandSpec({ name: 'list' }),
        new CommandSpec({ name: 'create', aliases: ['new'] }),
      ],
    }),
    handlers: {
      list: new CLIHandler({ fn: noop }),
      create: new CLIHandler({ write: true, fn: noop }),
    },
  })
  // A tree a mount serves; the gate reads its group path, a leaf path the
  // env fills and a leaf's file, behind the env-filled --token, as the walk
  // does.
  const NOTES = new CLI({
    spec: new CommandSpec({
      name: 'notes',
      arguments: [
        new Argument('--file', { type: 'path' }),
        new Argument('--token', { env: 'TOKEN', required: true }),
      ],
      subcommands: [
        new CommandSpec({
          name: 'show',
          arguments: [
            new Argument('-C', { type: 'path' }),
            new Argument('paths', { type: 'path', nargs: '*' }),
          ],
          operandBase: '-C',
        }),
        new CommandSpec({
          name: 'add',
          arguments: [new Argument('--out', { type: 'path', env: 'OUT' })],
        }),
      ],
    }),
    handlers: {
      show: new CLIHandler({ fn: noop }),
      add: new CLIHandler({ write: true, fn: noop }),
    },
  })
  // A flat tree: -e from the env takes the text slot, so the word is a file.
  const SCAN = new CLI({
    spec: new CommandSpec({
      name: 'scan',
      arguments: [
        new Argument('-e', { env: 'PATTERN' }),
        new Argument('text', { nargs: '?', providedBy: ['-e'] }),
        new Argument('paths', { type: 'path', nargs: '*' }),
      ],
    }),
    handlers: { '': new CLIHandler({ fn: noop }) },
  })
  const PATHS = new CommandSpec({
    arguments: [new Argument('paths', { type: 'path', nargs: '*' })],
  })
  const COMMANDS = [
    ...command({ name: 'peek', vfs: null, spec: new CommandSpec(), fn: noop }),
    ...command({ name: 'stamp', vfs: null, spec: new CommandSpec(), write: true, fn: noop }),
    ...command({ name: 'show', vfs: null, spec: PATHS, fn: noop }),
    ...command({ name: 'show', vfs: null, spec: PATHS, filetype: '.csv', write: true, fn: noop }),
  ]

  it('reads a command as writing when its handler says so', async () => {
    const seen: Record<string, boolean | undefined> = {}
    const programs: Record<string, readonly string[] | undefined> = {}
    const paths: Record<string, string[]> = {}
    const ws = new Workspace(
      { '/data/': new RAMVFS(), '/other/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [
          {
            preCommand: (ctx: CommandContext): Action | null => {
              seen[ctx.line ?? ''] = ctx.write
              programs[ctx.line ?? ''] = ctx.program
              paths[ctx.line ?? ''] = ctx.paths.map((p) => p.virtual)
              return ctx.write === true ? { kind: 'deny', reason: 'this session only reads' } : null
            },
          },
        ],
      },
    )
    open.push(ws)
    ws.registerCli('issues', ISSUES)
    ws.mount('/data/').registerCommands(COMMANDS)
    ws.mount('/data/').registerCommands([NOTES, SCAN])
    // /other/'s diff writes, and an attached path option routes there.
    const diff = SPECS.diff
    if (diff === undefined) throw new Error('no diff spec')
    ws.mount('/other/').registerCommands([
      ...command({ name: 'show', vfs: null, spec: PATHS, write: true, fn: noop }),
      ...command({ name: 'diff', vfs: null, spec: diff, write: true, fn: noop }),
    ])
    const lines = {
      'issues list': false,
      'issues create': true,
      'issues new': true,
      'issues nope': false,
      'notes show': false,
      'notes add': true,
      'notes --file /other/secret show': false,
      'notes show /other/note': false,
      'notes show -C /other note': false,
      'scan /other/s': false,
      peek: false,
      stamp: true,
      'show /data/a.txt': false,
      'show /data/a.csv': true,
      'show /data/a.txt /other/b.txt': true,
      'show /data/l.txt': true,
      'diff --exclude-from=/other/list - -': true,
      'cat /data/a.txt': false,
      'rm -f /data/a.txt': true,
      'sort -o /data/b.txt /data/a.txt': true,
      // A builtin that writes only under an option reads as a reader without it.
      'sort /data/a.txt': false,
      'sed -n p /data/a.txt': false,
      'sed -i s/a/b/ /data/a.txt': true,
      'tar -tf /data/a.tar': false,
      'uniq /data/a.txt /data/u.txt': true,
      // A pattern may expand to an output file too; a quoted name is no pattern.
      'uniq /data/a.*': true,
      "uniq '/data/a[1].txt'": false,
      'chmod 644 /data/a.txt': true,
      'ln -s /data/a.txt /data/l': true,
      'echo hi': false,
    }
    await ws.shell('export TOKEN=t OUT=/other/out PATTERN=p')
    // A run follows the link to the .csv, whose `show` writes.
    await ws.vfs.write('/data/f.csv', new TextEncoder().encode('x\n'))
    await ws.vfs.symlink('/data/l.txt', '/data/f.csv')
    for (const line of Object.keys(lines)) await ws.shell(line)
    expect(seen).toEqual(lines)
    expect(programs['issues new']).toEqual(['issues', 'create'])
    expect(paths['notes --file /other/secret show']).toEqual(['/other/secret'])
    expect(paths['notes add']).toEqual(['/other/out'])
    expect(paths['notes show /other/note']).toEqual(['/other/note'])
    expect(paths['notes show -C /other note']).toEqual(['/other', '/other/note'])
    expect(paths['scan /other/s']).toEqual(['/other/s'])
  })

  it.each(['flat', 'tree'])(
    'admits a %s fallback using every candidate write declaration',
    async (shape) => {
      const calls: string[] = []
      const w = new Workspace(
        { '/reader': new RAMVFS(), '/write': new RAMVFS() },
        {
          mode: MountMode.WRITE,
          policies: [
            {
              preCommand: (ctx): Action | null =>
                ctx.write === true ? { kind: 'deny', reason: 'no writes' } : null,
            },
          ],
        },
      )
      open.push(w)
      w.mount('/reader').registerCommands(
        command({
          name: 'remote',
          vfs: null,
          spec: new CommandSpec({ arguments: [new Argument('args', { nargs: '*' })] }),
          fn: () => {
            calls.push('read')
            return [null, new IOResult()]
          },
        }),
      )
      const write: CommandFn = () => {
        calls.push('write')
        return [null, new IOResult()]
      }
      w.mount('/write').registerCommands(
        shape === 'flat'
          ? command({ name: 'remote', vfs: null, spec: new CommandSpec(), fn: write, write: true })
          : [
              new CLI({
                spec: new CommandSpec({
                  name: 'remote',
                  subcommands: [new CommandSpec({ name: 'put' })],
                }),
                handlers: { put: new CLIHandler({ fn: write, write: true }) },
              }),
            ],
      )
      const result = await w.shell(shape === 'flat' ? 'remote' : 'remote put')
      expect(result.exitCode).toBe(126)
      expect(result.stderrText).toContain('Permission denied')
      expect(calls).toEqual([])
    },
  )

  it('keeps an explicitly bound flat reader independent of a writing fallback tree', async () => {
    const w = new Workspace(
      { '/reader': new RAMVFS(), '/write': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [
          {
            preCommand: (ctx): Action | null =>
              ctx.write === true ? { kind: 'deny', reason: 'no writes' } : null,
          },
        ],
      },
    )
    open.push(w)
    w.mount('/reader').registerCommands(
      command({
        name: 'remote',
        vfs: null,
        spec: new CommandSpec({ arguments: [new Argument('path', { type: 'path' })] }),
        fn: () => [new TextEncoder().encode('read\n'), new IOResult()],
      }),
    )
    w.mount('/write').registerCommands([
      new CLI({
        spec: new CommandSpec({
          name: 'remote',
          arguments: [new Argument('args', { nargs: '*' })],
        }),
        handlers: { '': new CLIHandler({ fn: noop, write: true }) },
      }),
    ])
    const result = await w.shell('remote /reader/item')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([0, 'read\n', ''])
  })

  it.each(['deny', 'ask'] as const)(
    'applies %s to a selected tree verb after its group options',
    async (decision) => {
      const calls: string[] = []
      const w = new Workspace(
        { '/reader': new RAMVFS(), '/write': new RAMVFS() },
        {
          mode: MountMode.WRITE,
          profiles: { default: SessionProfile({ commands: { remote: { send: decision } } }) },
        },
      )
      open.push(w)
      w.mount('/reader').registerCommands(
        command({
          name: 'remote',
          vfs: null,
          spec: new CommandSpec({ arguments: [new Argument('args', { nargs: '*' })] }),
          fn: () => {
            calls.push('reader')
            return [null, new IOResult()]
          },
        }),
      )
      w.mount('/write').registerCommands([
        new CLI({
          spec: new CommandSpec({
            name: 'remote',
            arguments: [new Argument('--account')],
            subcommands: [new CommandSpec({ name: 'send', aliases: ['deliver'] })],
          }),
          handlers: {
            send: new CLIHandler({
              write: true,
              fn: () => {
                calls.push('writer')
                return [null, new IOResult()]
              },
            }),
          },
        }),
      ])
      const result = await w.shell('remote --account team deliver')
      expect(result.exitCode).not.toBe(0)
      expect(result.decision).not.toBeNull()
      expect(calls).toEqual([])
    },
  )

  it('does not classify an unreachable read-only writer as the selected reader', async () => {
    const w = new Workspace(
      { '/reader': new RAMVFS(), '/write': [new RAMVFS(), MountMode.READ] },
      {
        mode: MountMode.WRITE,
        policies: [
          {
            preCommand: (ctx): Action | null =>
              ctx.write ? { kind: 'deny', reason: 'no writes' } : null,
          },
        ],
      },
    )
    open.push(w)
    for (const [prefix, write] of [
      ['/reader', false],
      ['/write', true],
    ] as const) {
      w.mount(prefix).registerCommands(
        command({
          name: 'remote',
          vfs: null,
          spec: new CommandSpec(),
          write,
          fn: () => [new TextEncoder().encode(`${prefix}\n`), new IOResult()],
        }),
      )
    }
    const result = await w.shell('remote')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([0, '/reader\n', ''])
  })
})

// One test in the spelling a name gives it: `test e`, `[ e ]` or `[[ e ]]`.
function spell(name: string, expr: string): string {
  return name === 'test' ? `test ${expr}` : `${name} ${expr} ${name === '[' ? ']' : ']]'}`
}

// The answer to one test spelled under a name, on fresh files, in a session
// under `profile`: exit, stdout, stderr.
async function tested(profile: SessionProfile, name: string, prefix: string, expr: string) {
  const w = ws(null)
  await w.shell('echo a > /data/a.txt; echo s > /data/secret.txt')
  w.createSession('s', { profile })
  const r = await w.shell(`${prefix}${spell(name, expr)}; echo $?`, { sessionId: 's' })
  return [r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]
}

// `[ ]` and `[[ ]]` are the shell's own tests, which no command gate sees,
// so each is admitted by its own name on what it tests, as `test` is: a path
// rule reads a file operand however it is spelled, and an allow list answers
// each name for itself.
describe("the shell's own tests", () => {
  const DENY: SessionProfile = SessionProfile({
    commands: { '*': { decision: 'deny', reason: 'secret', paths: ['/data/secret.txt'] } },
  })

  it.each(['test', '[', '[['])('%s reads a file operand as a path rule does', async (name) => {
    expect(await tested(DENY, name, 'cd /data && ', '-e secret.txt')).toEqual([
      1,
      '',
      `${name}: secret.txt: Permission denied\n`,
    ])
    expect(await tested(DENY, name, '', '-e /data/secret.txt')).toEqual([
      1,
      '',
      `${name}: /data/secret.txt: Permission denied\n`,
    ])
    expect(await tested(DENY, name, 'cd /data && ', 'a.txt -nt secret.txt')).toEqual([
      1,
      '',
      `${name}: secret.txt: Permission denied\n`,
    ])
    expect(await tested(DENY, name, 'cd /data && ', '-e a.txt')).toEqual([0, '0\n', ''])
  })

  it.each(['test', '['])('%s compares a file operator on the left as a string', async (name) => {
    expect(await tested(DENY, name, 'cd /data && ', '-e = secret.txt')).toEqual([0, '1\n', ''])
  })

  it('[[ admits each leaf', async () => {
    // The line's reader sees every literal leaf, so a ruled one holds the line
    // as `test -e a -o -e b` would.
    for (const expr of ['-e a.txt || -e secret.txt', '-e nope || -e secret.txt']) {
      expect(await tested(DENY, '[[', 'cd /data && ', expr)).toEqual([
        1,
        '',
        '[[: secret.txt: Permission denied\n',
      ])
    }
    // A leaf only the run can expand is admitted where it is reached, and a
    // branch never reached is never admitted.
    expect(await tested(DENY, '[[', 'cd /data && x=secret.txt && ', '-e nope || -e $x')).toEqual([
      0,
      '1\n',
      '[[: secret.txt: Permission denied\n',
    ])
    expect(await tested(DENY, '[[', 'cd /data && x=secret.txt && ', '-e a.txt || -e $x')).toEqual([
      0,
      '0\n',
      '',
    ])
  })

  it.each(['test', '[', '[['])('%s is answered by its own name in a closed tree', async (name) => {
    const without = SessionProfile({ commands: { '*': 'deny', echo: 'allow', cd: 'allow' } })
    expect(await tested(without, name, 'cd /data && ', '-e a.txt')).toEqual([
      0,
      '126\n',
      `${name}: Permission denied\n`,
    ])
    const listed = SessionProfile({
      commands: { '*': 'deny', echo: 'allow', cd: 'allow', [name]: 'allow' },
    })
    expect(await tested(listed, name, 'cd /data && ', '-e a.txt')).toEqual([0, '0\n', ''])
  })
})

// Mirrors python's test_an_alias_definition_names_no_path. bash globs no
// assignment, so `alias k=*` names no file for a rule to cover, on the run
// and on the dry run alike; the same word handed to echo is a pattern under
// the working directory, which it covers.
it('an alias definition names no path', async () => {
  const assigned = SessionProfile({
    commands: { '*': { decision: 'deny', reason: 'secret', paths: ['/data/k=*'] } },
  })
  const defined = 'cd /data && alias k=*'
  const echoed = 'cd /data && echo k=*'
  const ran = async (line: string) => {
    const w = ws(null)
    w.createSession('s', { profile: assigned })
    const r = await w.shell(`${line}; echo $?`, { sessionId: 's' })
    return [r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]
  }
  expect(await ran(defined)).toEqual([0, '0\n', ''])
  expect(await ran(echoed)).toEqual([1, '', 'echo: k=*: Permission denied\n'])
  const w = ws(null)
  w.createSession('s', { profile: assigned })
  expect((await w.explain(defined, 's')).outcome).toBe(Outcome.ALLOW)
  expect((await w.explain(echoed, 's')).outcome).toBe(Outcome.DENY)
})

describe('a rule over the working directory', () => {
  const UNDER_DATA = SessionProfile({
    commands: { '*': { decision: 'deny', reason: 'secret', paths: ['/data/*'] } },
  })
  const ran = async (line: string) => {
    const w = ws(null)
    await w.shell('echo a > /data/a.txt; echo s > /data/secret.txt')
    w.createSession('s', { profile: UNDER_DATA })
    const r = await w.shell(`${line}; echo $?`, { sessionId: 's' })
    return [r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]
  }
  const said = async (line: string) => {
    const w = ws(null)
    w.createSession('s', { profile: UNDER_DATA })
    return (await w.explain(line, 's')).outcome
  }

  // Mirrors python's test_a_quoted_glob_character_names_no_path. The rule
  // covers what a live pattern there may match, and nothing in a word
  // quoting made literal: bash hands that word over as text, so the run and
  // the dry run both let it by.
  it.each([
    ["cd /data && echo 'x = y * 2'", 'x = y * 2\n0\n'],
    ['cd /data && echo "total: *"', 'total: *\n0\n'],
    ["cd /data && echo 'what?' 'a*b' k\\=\\*", 'what? a*b k=*\n0\n'],
    ["cd /data && printf '%s\\n' 'x * y'", 'x * y\n0\n'],
    ["cd /data && [ 'a * b' = 'a * b' ]", '0\n'],
    ["cd /data && x='a * b'; [[ $x == 'a * b' ]]", '0\n'],
    ["cd /data && alias 'k=*' && alias k=*", '0\n'],
  ])('lets a quoted glob character by: %s', async (line, out) => {
    expect(await ran(line)).toEqual([0, out, ''])
    expect(await said(line)).toBe(Outcome.ALLOW)
  })

  // Mirrors python's test_a_live_pattern_and_a_quoted_path_meet_the_rule.
  // The same rule holds a word with a live glob character, whatever stands
  // beside it, and the one file a quoted name is handed to a command that
  // opens it.
  it.each([
    ['cd /data && echo a*b', 'echo: a*b: Permission denied\n'],
    ['cd /data && echo x=* y=?', 'echo: x=*: Permission denied\n'],
    ["cd /data && echo *' '*", 'echo: * *: Permission denied\n'],
    ['cd /data && \\alias k=*', 'alias: k=*: Permission denied\n'],
    ["cd /data && cat 'a*b'", "cat: 'a*b': Permission denied\n"],
  ])('holds a live pattern and a quoted path: %s', async (line, refusal) => {
    expect(await ran(line)).toEqual([1, '', refusal])
    expect(await said(line)).toBe(Outcome.DENY)
  })
})

// Mirrors python's test_a_policy_reads_a_word_that_does_not_glob_as_typed. A
// word bash does not glob reaches a policy as its text, on the dry run as on
// the run: the marks its glob characters are classified under never leave
// the classifier.
it.each(['alias k=*', "alias 'k=*'", "echo 'k=*'"])(
  'a policy reads a word that does not glob as typed: %s',
  async (line) => {
    const seen: (readonly string[])[] = []
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [
          {
            preCommand: (ctx: CommandContext): Action | null => {
              seen.push([...ctx.argv])
              return ctx.argv.length === 1 && ctx.argv[0] === 'k=*'
                ? { kind: 'deny', reason: 'no star' }
                : null
            },
          },
        ],
      },
    )
    open.push(w)
    expect((await w.explain(line)).outcome).toBe(Outcome.DENY)
    expect(seen).toEqual([['k=*']])
    const r = await w.shell(line)
    expect(r.exitCode).toBe(126)
    expect(seen.at(-1)).toEqual(['k=*'])
  },
)

const SEALED = SessionProfile({
  commands: {
    '*': ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret.txt'] }],
  },
})

describe('a redirect no command owns', () => {
  it.each([
    '{ cat; } < /data/secret.txt',
    'while read -r l; do echo "$l"; done < /data/secret.txt',
    '(cat) < /data/secret.txt',
    'if true; then cat; fi < /data/secret.txt',
    '> /data/secret.txt',
    'x=1 > /data/secret.txt',
    'exec > /data/secret.txt',
    '{ cat; } < /data/link',
  ])('meets the root path leaf: %s', async (line) => {
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, profiles: { sealed: SEALED } },
    )
    open.push(w)
    await w.shell('echo top > /data/secret.txt; ln -s /data/secret.txt /data/link')
    w.createSession('s', { profile: 'sealed' })
    const io = await w.shell(line, { sessionId: 's' })
    const named = line.includes('link') ? '/data/link' : '/data/secret.txt'
    expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([1, ''])
    expect(io.stderrText).toBe(`bash: line 1: ${named}: Permission denied\n`)
    expect([io.decision?.kind, io.decision?.reason]).toEqual(['deny', 'sealed'])
    const kept = await w.shell('cat /data/secret.txt')
    expect(new TextDecoder().decode(kept.stdout)).toBe('top\n')
  })

  it('meets no leaf about commands', async () => {
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: {
          closed: SessionProfile({ commands: { '*': 'deny', ls: 'allow', cat: 'allow' } }),
          named: SessionProfile({
            commands: { cat: { decision: 'deny', paths: ['/data/secret.txt'] } },
          }),
        },
      },
    )
    open.push(w)
    await w.shell('echo top > /data/secret.txt')
    w.createSession('closed', { profile: 'closed' })
    w.createSession('named', { profile: 'named' })
    expect((await w.shell('{ ls /data; } > /data/out', { sessionId: 'closed' })).exitCode).toBe(0)
    const io = await w.shell('{ cat; } < /data/secret.txt', { sessionId: 'named' })
    expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, 'top\n'])
  })

  it.each([
    ['{ cat; } < /data/a/f', []],
    ['if true; then cat; fi < /data/a/f', []],
    ['cat < /data/a/f', ['/data/a/f']],
  ])('stats its input only when a command owns it: %s', async (line, stats) => {
    const vfs = new RAMVFS()
    const w = new Workspace(
      { '/data': vfs },
      { mode: MountMode.WRITE, profiles: { sealed: SEALED } },
    )
    open.push(w)
    await w.shell('mkdir /data/a; echo top > /data/a/f')
    w.createSession('s', { profile: 'sealed' })
    const seen: string[] = []
    const stat = vfs.stat.bind(vfs)
    vfs.stat = (path: PathSpec) => {
      seen.push(path.virtual)
      return stat(path)
    }
    const io = await w.shell(line, { sessionId: 's' })
    expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, 'top\n'])
    expect(seen).toEqual(stats)
  })

  it('is judged by admitLine', async () => {
    const w = ws(SEALED)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const reparse = (text: string) => parse(text)
    for (const text of [
      '{ cat; } < /data/secret.txt',
      '> /data/secret.txt',
      'exec 3< /data/secret.txt',
      'exec > /data/secret.txt',
      'echo a; exec 3< /data/secret.txt',
    ]) {
      const refused = await admitLine(parse(text), session, w.registry, w.namespace, reparse)
      expect(refused?.exitCode).toBe(1)
      expect(new TextDecoder().decode(refused?.stderr)).toMatch(
        /: \/data\/secret\.txt: Permission denied\n$/,
      )
    }
    for (const text of [
      '{ cat; } < /data/other',
      'cat < /data/other',
      'exec 3< /data/other',
      'exec 3>&1',
    ]) {
      expect(await admitLine(parse(text), session, w.registry, w.namespace, reparse)).toBeNull()
    }
  })
})

const ASKS = SessionProfile({
  commands: {
    '*': ['allow', { decision: 'ask', reason: 'nod', paths: ['/data/f'] }],
  },
})

class LineBox extends Runtime implements LineExecutorMixin {
  readonly [LINE_EXECUTOR] = true as const
  readonly name = 'box'

  constructor() {
    super({ captures: ['@line'] })
  }

  async runLine(
    _e: unknown,
    _p: PathSpec[],
    _t: string[],
    _ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    await output(new TextEncoder().encode('ran\n'))
    return { exitCode: 0 }
  }
}

describe('each redirect no command owns', () => {
  it.each([
    '{ cat; } < /data/f; > /data/f',
    '{ cat; } < /data/f > /data/f',
    "eval '> /data/f'; eval '> /data/f'",
    "sh -c '> /data/f'; sh -c '> /data/f'",
    ': $(> /data/f) $(> /data/f)',
    'for i in 1 2; do > /data/f; done; > /data/f',
  ])('needs a nod of its own: %s', async (line) => {
    const asked: string[] = []
    const allowsOnce: AskHandler = (record) => {
      asked.push(record.id)
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW, scope: Scope.ONCE })
    }
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, profiles: { asks: ASKS }, onAsk: allowsOnce },
    )
    open.push(w)
    await w.shell('echo top > /data/f')
    w.createSession('s', { profile: 'asks' })
    const io = await w.shell(line, { sessionId: 's' })
    expect(io.exitCode).toBe(0)
    expect(asked).toHaveLength(2)
    const kept = await w.shell('cat /data/f')
    expect(new TextDecoder().decode(kept.stdout)).toBe('')
  })

  it.each(['{ cat; } < /data/f; > /data/f', '{ cat; } < /data/f > /data/f'])(
    'needs a nod of its own on a line run whole: %s',
    async (line) => {
      const asked: string[] = []
      const allowsOnce: AskHandler = (record) => {
        asked.push(record.id)
        return Promise.resolve({ ...record, outcome: Outcome.ALLOW, scope: Scope.ONCE })
      }
      const w = new Workspace(
        { '/data': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          machines: [new LineBox()],
          profiles: { asks: ASKS },
          onAsk: allowsOnce,
        },
      )
      open.push(w)
      w.createSession('s', { profile: 'asks' })
      const io = await w.shell(line, { sessionId: 's' })
      expect(io.exitCode).toBe(0)
      expect(new TextDecoder().decode(io.stdout)).toBe('ran\n')
      expect(asked).toHaveLength(2)
    },
  )
})

/** Refuses a test with a `2` among its words, and keeps every test's words it was asked about. */
function refuseTwos(seen: string[][]) {
  return {
    preCommand: (ctx: CommandContext): Action | null => {
      if (ctx.command !== '[' && ctx.command !== 'test') return null
      seen.push([...ctx.argv])
      return ctx.argv.includes('2') ? { kind: 'deny', reason: 'no twos' } : null
    },
  }
}

describe("a loop's test", () => {
  it('needs no command when the gate answers nothing', async () => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const [ctx, asked, answers] = await loopCommandGate(
      '[',
      ['1', '-lt', '3', ']'],
      session,
      w.registry,
      w.namespace,
      null,
    )
    expect([ctx.command, ctx.argv, asked, answers]).toEqual(['[', ['1', '-lt', '3', ']'], null, []])
  })

  it('carries the answer of a policy that answers it', async () => {
    const seen: string[][] = []
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [refuseTwos(seen)] },
    )
    open.push(w)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const answer = await loopCommandGate('test', ['2', '=', '2'], session, w.registry, null, null)
    expect(answer[1]?.kind).toBe('deny')
    expect(answer[2]).toEqual([answer[1]])
    expect(seen).toEqual([['2', '=', '2']])
  })

  it('is held for the command path where it must run it', async () => {
    // A function shadowing the name, a post method watching a command's run,
    // a machine named for the line, a stdout an `exec` bound, a limit on the
    // command's output and a shell ignoring PIPE each take the command path,
    // whatever the gate would say.
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const watched = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [{ postCommand: () => null }] },
    )
    const capped = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, commandLimits: { printf: new Limit({ maxBytes: 4 }) } },
    )
    open.push(w, watched, capped)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    for (const name of ['[', 'test', 'echo', 'printf', ':', 'true', 'false']) {
      expect(await loopCommandHeld(name, session, w.registry, undefined)).toBe(false)
    }
    session.execStdout = '/data/out'
    expect(await loopCommandHeld('echo', session, w.registry, undefined)).toBe(true)
    session.execStdout = null
    await w.shell("trap '' PIPE")
    expect(await loopCommandHeld('echo', session, w.registry, undefined)).toBe(true)
    await w.shell('trap - PIPE')
    expect(await loopCommandHeld('echo', session, w.registry, undefined)).toBe(false)
    await w.shell('test() { :; }')
    expect(await loopCommandHeld('test', session, w.registry, undefined)).toBe(true)
    expect(
      await loopCommandHeld('[', session, w.registry, {
        bindings: {},
        fallback: null,
        machine: 'm',
      }),
    ).toBe(true)
    const other = watched.sessionManager.get(watched.sessionManager.defaultId)
    expect(await loopCommandHeld('[', other, watched.registry, undefined)).toBe(true)
    const limited = capped.sessionManager.get(capped.sessionManager.defaultId)
    expect(await loopCommandHeld('printf', limited, capped.registry, undefined)).toBe(true)
    expect(await loopCommandHeld('echo', limited, capped.registry, undefined)).toBe(false)
    const looped = await capped.shell("for i in 1; do printf '%s' abcdefgh; done")
    const plain = await capped.shell("printf '%s' abcdefgh")
    expect(plain.stdoutText).toBe('abcd')
    expect([looped.stdoutText, looped.stderrText, looped.exitCode]).toEqual([
      plain.stdoutText,
      plain.stderrText,
      plain.exitCode,
    ])
  })

  it('holds a call the shell cannot frame for the command path', async () => {
    // A call runs in the loop only while its name is a function there and no
    // RETURN action or FUNCNEST asks for the frame the command path builds.
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    await w.shell('f() { :; }')
    const held = (name: string): Promise<boolean> =>
      loopCommandHeld(name, session, w.registry, undefined, Consumer.FUNCTION)
    expect(await held('f')).toBe(false)
    expect(await held('echo')).toBe(true)
    await w.shell("trap 'x=1' RETURN")
    expect(await held('f')).toBe(true)
    await w.shell('trap - RETURN; FUNCNEST=5')
    expect(await held('f')).toBe(true)
    await w.shell('unset FUNCNEST')
    expect(await held('f')).toBe(false)
  })

  it('is admitted on the answer a dry gate handed over', async () => {
    const seen: string[][] = []
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [refuseTwos(seen)] },
    )
    open.push(w)
    const session = w.sessionManager.get(w.sessionManager.defaultId)
    const words = ['2', '-lt', '3', ']']
    const answer = await loopCommandGate('[', words, session, w.registry, null, null)
    const verdict = await admit(
      '[',
      words,
      words,
      session,
      w.registry,
      null,
      null,
      [],
      undefined,
      null,
      false,
      new Set(),
      false,
      answer,
    )
    expect(verdict).not.toBeInstanceOf(Admitted)
    if (verdict instanceof Admitted) return
    expect([verdict.exitCode, DEC.decode(verdict.stderr)]).toEqual([126, '[: Permission denied\n'])
    expect(seen).toEqual([words])
  })

  // bash rewrites `test` and `[` an alias names, inside a loop as anywhere:
  // the loop leaves them to the command path.
  it('runs an aliased test as its alias', async () => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('shopt -s expand_aliases; alias test=false; alias [=false')
    const ran = await w.shell(
      'for i in 1; do test x; done; echo "test:$?"; ' +
        'for i in 1; do [ x ]; done; echo "bracket:$?"; ' +
        'i=0; while test $i -lt 2; do i=$((i+1)); done; echo "loop:$i"',
    )
    expect(DEC.decode(await materialize(ran.stdout))).toBe('test:1\nbracket:1\nloop:0\n')
  })

  it('asks a policy once about each test a loop runs', async () => {
    // The loop evaluates a test the gate answers nothing; one it refuses runs
    // as a command, whose gate reads the answer the loop got.
    const seen: string[][] = []
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [refuseTwos(seen)] },
    )
    open.push(w)
    const ran = await w.shell('i=0; while [ $i -lt 4 ]; do i=$((i+1)); done; echo i=$i')
    expect([
      DEC.decode(await materialize(ran.stdout)),
      DEC.decode(await materialize(ran.stderr)),
      ran.exitCode,
    ]).toEqual(['i=2\n', '[: Permission denied\n', 0])
    expect(seen).toEqual([
      ['0', '-lt', '4', ']'],
      ['1', '-lt', '4', ']'],
      ['2', '-lt', '4', ']'],
    ])
  })

  it('runs unread where no policy watches its command', async () => {
    // With no policy judging `[`, the loop asks once, and again only after
    // it has let the host run something; the gate never reads a test.
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    const policies = w.registry.policies
    const watched = vi.spyOn(policies, 'watchesCommand')
    const answered = vi.spyOn(policies, 'answers')
    const ran = await w.shell('i=0; while [ $i -lt 200 ]; do i=$((i+1)); done; echo i=$i')
    expect([DEC.decode(await materialize(ran.stdout)), ran.exitCode]).toEqual(['i=200\n', 0])
    expect(watched.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(watched.mock.calls.length).toBeLessThanOrEqual(30)
    const tests = answered.mock.calls.filter(
      ([method, ctx]) => method === 'preCommand' && 'command' in ctx && ctx.command === '[',
    )
    expect(tests.length).toBeLessThanOrEqual(1)
  })

  it('runs unread under a profile whose rules name other commands', async () => {
    // A profile tree that refuses only rm watches no test, so the loop's gate
    // never reads one, while rm itself is still refused.
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    w.createSession('p', { profile: SessionProfile({ commands: { rm: 'deny' } }) })
    const answered = vi.spyOn(w.registry.policies, 'answers')
    const ran = await w.shell('i=0; while [ $i -lt 3 ]; do i=$((i+1)); done; echo i=$i', {
      sessionId: 'p',
    })
    expect([DEC.decode(await materialize(ran.stdout)), ran.exitCode]).toEqual(['i=3\n', 0])
    const tests = answered.mock.calls.filter(
      ([method, ctx]) => method === 'preCommand' && 'command' in ctx && ctx.command === '[',
    )
    expect(tests.length).toBeLessThanOrEqual(1)
    const refused = await w.shell('rm -f /data/x', { sessionId: 'p' })
    expect([DEC.decode(await materialize(refused.stderr)), refused.exitCode]).toEqual([
      'rm: Permission denied\n',
      126,
    ])
  })
})

describe('a line run as a program', () => {
  it('holds every command it runs for the command path', async () => {
    // `env`, `xargs` and `find -exec` exec their command: the line's head is
    // the program, never the builtin the shell would run itself.
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const session = w.sessionManager.get(w.sessionManager.defaultId)
      expect(await commandsHeld(session, w.registry, undefined)).toBe(false)
      expect(
        await setProgramInvocation(session, () => commandsHeld(session, w.registry, undefined)),
      ).toBe(true)
      await w.shell('alias l=ls')
      expect(await commandsHeld(session, w.registry, undefined)).toBe(true)
    } finally {
      await w.close()
    }
  })
})
