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

import type { ByteSource } from '../io/types.ts'
import type { Handed } from '../vfs/types.ts'
import { describe, expect, it, vi } from 'vitest'
import { Composition } from './composition.ts'

import { RAMVFS } from '../vfs/ram/ram.ts'
import { record, startOp } from '../observe/context.ts'
import { norm } from '../utils/path.ts'
import { captureLogs, onLog } from '../test-utils.ts'
import { type FileStat, Limit, MountMode, OnExceed, PathSpec, type VfsCall } from '../types.ts'
import { MountRegistry } from '../workspace/mount/registry.ts'
import { EvaluationContext } from '../workspace/evaluation.ts'
import { Channel } from '../shell/console/types.ts'
import { SessionState } from '../workspace/session/session.ts'
import { setCurrentEvaluation } from '../context/session_context.ts'
import { Session, Workspace } from '../workspace/workspace/workspace.ts'
import type { Policy } from './base.ts'
import type { Runtime } from '../runtime/base.ts'
import { MontyRuntime } from '../runtime/python/monty/index.ts'
import { ebusy } from '../errors/fs.ts'
import { MountRootPolicy } from './builtin/mount_root.ts'
import { PolicyDenied } from './errors.ts'
import {
  Policies,
  agreed,
  settled,
  postExecuteGate,
  postVfsGate,
  preVfsGate,
  decisionOf,
  renderDeny,
} from './policies.ts'
import { SessionProfile } from './profile.ts'
import { scriptContext } from './script.ts'
import { Outcome, type PolicyCaller, type RouteContext } from './types.ts'
import type {
  Action,
  Ask,
  CommandContext,
  CommandResultContext,
  Deny,
  ExecuteResultContext,
  LineSelector,
  CommandRule,
  VfsContext,
  VfsResultContext,
  Route,
} from './types.ts'
import {
  COMMAND_SCOPED,
  type CommandScopedMixin,
  SESSION_SCOPED,
  type SessionScopedMixin,
} from './mixin.ts'
import { CALLS } from '../workspace/dispatcher/constants.ts'
import { Files } from '../workspace/files.ts'
import { ScriptSource } from '../runtime/types.ts'

function callOf(name: string): VfsCall {
  const call = CALLS.get(name)
  if (call === undefined) throw new Error(`no call ${name}`)
  return call
}

class SeePrefix implements Policy {
  routed: [string, string | null][] = []
  commanded: [string, string | null][] = []

  constructor(private readonly name = 'GPU') {}

  preExecute(ctx: RouteContext): Action | null {
    for (const c of ctx.commands) this.routed.push([c.command, c.session?.get(this.name) ?? null])
    return null
  }

  preCommand(ctx: CommandContext): Action | null {
    this.commanded.push([ctx.command, ctx.session?.get(this.name) ?? null])
    return null
  }
}

class DenyWeird implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command === 'weird') return { kind: 'deny', reason: 'nope' }
    return null
  }
}

class Raising implements Policy {
  preCommand(_ctx: CommandContext): Action | null {
    throw new Error('boom')
  }
}

class IllegalReturn implements Policy {
  preCommand(_ctx: CommandContext): Action | null {
    return 'not an action' as unknown as Action
  }
}

const silent: Policy = {}

class DenyReadOps implements Policy {
  preVfs(ctx: VfsContext): Action | null {
    if (ctx.call.name === 'read') return { kind: 'deny', reason: 'no reads' }
    return null
  }
}

class AskRm implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command === 'rm') return { kind: 'ask', reason: 'sign-off' }
    return null
  }
}

class AskAll implements Policy {
  preCommand(_ctx: CommandContext): Action | null {
    return { kind: 'ask', reason: 'second opinion' }
  }
}

class DenyRm implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command === 'rm') return { kind: 'deny', reason: 'no' }
    return null
  }
}

class OnlyRm implements Policy, CommandScopedMixin {
  readonly [COMMAND_SCOPED] = true as const
  preCommand(ctx: CommandContext): Action | null {
    return ctx.command === 'rm' ? { kind: 'deny', reason: 'no rm' } : null
  }
  watchesCommand(command: string): boolean {
    return command === 'rm'
  }
}

class CommandsForSomeSessions implements Policy, SessionScopedMixin {
  readonly [SESSION_SCOPED] = true as const
  preCommand(): Action | null {
    return null
  }
  wantsFor(_method: string, sessionId: string): Promise<boolean> {
    return Promise.resolve(sessionId === 'a')
  }
}

class AskOnOps implements Policy {
  preVfs(_ctx: VfsContext): Action | null {
    return { kind: 'ask', reason: 'cannot wait here' }
  }
}

class DenyBigResults implements Policy {
  postVfs(ctx: VfsResultContext): Action | null {
    if (ctx.result instanceof Uint8Array && ctx.result.length > 8) {
      return { kind: 'deny', reason: 'result too large' }
    }
    return null
  }
}

class SuppressCapacity implements Policy {
  postVfs(ctx: VfsResultContext): Action | null {
    return ctx.call.name === 'statfs' ? { kind: 'deny', reason: 'no capacity' } : null
  }
}

class NoInterpreters implements Policy {
  async preCommand(ctx: CommandContext): Promise<Action | null> {
    await Promise.resolve()
    if (ctx.command === 'python3') {
      return { kind: 'deny', reason: 'interpreters are off' }
    }
    return null
  }
}

/**
 * A RAM mount whose stat of `slow` waits, once armed, until opened, counting
 * the stats that start once `cancelled` is set.
 */
class StallingStat extends RAMVFS {
  armed = false
  cancelled = false
  late = 0
  open = (): void => undefined
  reached: Promise<void>
  private reach = (): void => undefined
  private readonly gate: Promise<void>

  constructor() {
    super()
    this.reached = new Promise((resolve) => {
      this.reach = resolve
    })
    this.gate = new Promise((resolve) => {
      this.open = resolve
    })
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    if (this.cancelled) this.late += 1
    if (this.armed && path.virtual.endsWith('/slow')) {
      this.reach()
      await this.gate
    }
    return super.stat(path)
  }
}

function registry(): MountRegistry {
  return new MountRegistry({ '/data': new RAMVFS() }, MountMode.WRITE, {})
}

function path(virtual: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual,
    vfsPath: '',
    rawPath: virtual,
    resolved: true,
  })
}

function ctx(command: string, paths: PathSpec[] = []): CommandContext {
  return { command, paths, argv: [], cwd: '/' }
}

function leaves(node: Record<string, unknown>): [string, number][] {
  const children = (node.children ?? []) as Record<string, unknown>[]
  if (children.length === 0) {
    return [[typeof node.command === 'string' ? node.command : '', Number(node.exitCode)]]
  }
  return children.flatMap(leaves)
}

function recordPaths(node: Record<string, unknown>): unknown[] {
  const mine = ((node.records ?? []) as Record<string, unknown>[]).map((r) => r.path)
  const children = (node.children ?? []) as Record<string, unknown>[]
  return [...mine, ...children.flatMap(recordPaths)]
}

function executableWorkspace(
  commands?: Record<string, unknown>,
  policies?: readonly Policy[],
  machines?: Runtime[],
): Workspace {
  const ram = new RAMVFS()
  return new Workspace(
    { '/data/': ram },
    {
      mode: MountMode.WRITE,
      ...(commands ? { profiles: { default: SessionProfile({ commands }) } } : {}),
      ...(policies ? { policies } : {}),
      ...(machines ? { machines } : {}),
    },
  )
}

/** A user policy refusing every rm. */
class UserRule implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    return ctx.command === 'rm' ? { kind: 'deny', reason: 'user rule' } : null
  }
}

describe('Policies', () => {
  it('carries no rules by default', async () => {
    expect(await new Policies().preCommand(ctx('rm', [path('/data')]))).toBeNull()
  })

  it('registry seeds the mount-root policy', async () => {
    const reg = registry()
    const deny = await reg.policies.preCommand(ctx('rm', [path('/data')]))
    expect(deny?.reason).toContain("cannot remove '/data'")
  })

  it('builtin runs first, then user policies in order', async () => {
    const policies = new Policies([], new MountRootPolicy(registry()))
    policies.add(new UserRule())
    // Both match `rm /data`; the built-in GNU message wins by order.
    let deny = await policies.preCommand(ctx('rm', [path('/data')]))
    expect(deny?.reason).toContain('Is a directory')
    // Only the user rule matches `rm /data/x`.
    deny = await policies.preCommand(ctx('rm', [path('/data/x')]))
    expect(deny).toEqual({ kind: 'deny', reason: 'user rule', policy: 'UserRule' })
    // The command plane renders a whole-command refusal at 126, one about
    // a path in the GNU voice at 1, and one carrying an error as the
    // command's own line, whoever produced it.
    const text = (r: [Uint8Array, number]) => [new TextDecoder().decode(r[0]), r[1]]
    expect(text(renderDeny('rm', deny as Deny))).toEqual(['rm: Permission denied\n', 126])
    expect(text(renderDeny('cat', { kind: 'deny', reason: 'sealed', path: '/k' }))).toEqual([
      'cat: /k: Permission denied\n',
      1,
    ])
    const busy = ebusy('/x')
    expect(
      text(renderDeny('rm', { kind: 'deny', reason: "cannot remove 'x'", error: busy })),
    ).toEqual(["rm: cannot remove 'x'\n", 1])
    expect(
      text(renderDeny('tar', { kind: 'deny', reason: 'x: Cannot open', error: busy })),
    ).toEqual(['tar: x: Cannot open\n', 2])
  })

  it('reads a refused cp or mv operand as GNU reports it', async () => {
    // GNU (coreutils 9.7) names the step the operand's role takes: cp opens
    // a source, reads a source directory and creates each copy, mv moves a
    // source onto its target. A link cp copies as a link, or a source named
    // "dir/.", keeps the plain line. The wording's own stats are a deciding
    // read, so a coded policy never changes them.
    const refusesTargetStat: Policy = {
      preVfs: (ctx: VfsContext): Action | null =>
        ctx.call.name === 'stat' && ctx.path.virtual === '/data/sec/sub'
          ? { kind: 'deny', reason: 'no looking' }
          : null,
    }
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [refusesTargetStat] },
    )
    const rule = { decision: 'deny', reason: 'sealed', paths: ['/data/sec/*'] }
    ws.createSession('agent', { profile: SessionProfile({ commands: { '*': rule } }) })
    try {
      await ws.shell(
        'mkdir -p /data/sec/sub /data/sec/dir /data/out /data/tree; ' +
          'echo k > /data/sec/k; echo o > /data/open; echo b > /data/b; ' +
          'echo t > /data/tree/t; ln -s /data/open /data/sec/lnk',
      )
      const cases: [string, string][] = [
        [
          'cp /data/sec/k /data/out/',
          "cp: cannot open '/data/sec/k' for reading: Permission denied\n",
        ],
        [
          'cp /data/open /data/sec/sub',
          "cp: cannot create regular file '/data/sec/sub/open': Permission denied\n",
        ],
        [
          'cp -T /data/open /data/sec/sub',
          "cp: cannot create regular file '/data/sec/sub': Permission denied\n",
        ],
        [
          'cp -t /data/sec/sub /data/open /data/b',
          "cp: cannot create regular file '/data/sec/sub/open': Permission denied\n" +
            "cp: cannot create regular file '/data/sec/sub/b': Permission denied\n",
        ],
        [
          'cp /data/sec/dir /data/out/d',
          "cp: -r not specified; omitting directory '/data/sec/dir'\n",
        ],
        [
          'cp -r /data/sec/dir /data/out/d',
          "cp: cannot access '/data/sec/dir': Permission denied\n",
        ],
        [
          'cp -r /data/tree /data/sec/sub',
          "cp: cannot create directory '/data/sec/sub/tree': Permission denied\n",
        ],
        [
          'mv /data/sec/k /data/out',
          "mv: cannot move '/data/sec/k' to '/data/out/k': Permission denied\n",
        ],
        [
          'mv --exchange -T /data/sec/k /data/b',
          "mv: cannot exchange '/data/sec/k' and '/data/b': Permission denied\n",
        ],
        [
          'mv --exchange /data/open /data/sec/sub',
          "mv: cannot exchange '/data/open' and '/data/sec/sub/open': Permission denied\n",
        ],
        [
          'mv --exchange -t /data/sec/sub /data/open',
          "mv: cannot exchange '/data/open' and '/data/sec/sub/open': Permission denied\n",
        ],
        [
          'cp /data/sec/lnk /data/out/l',
          "cp: cannot open '/data/sec/lnk' for reading: Permission denied\n",
        ],
        ['cp -P /data/sec/lnk /data/out/l', 'cp: /data/sec/lnk: Permission denied\n'],
        ['cp -r /data/sec/dir/. /data/out/d', 'cp: /data/sec/dir/.: Permission denied\n'],
        ['cat /data/sec/k', 'cat: /data/sec/k: Permission denied\n'],
        [
          'cp -r /data/tree /data/sec/new/',
          "cp: cannot create directory '/data/sec/new/': Permission denied\n",
        ],
        [
          'cd /data && cp --target-directory=sec/sub open',
          "cp: cannot create regular file 'sec/sub/open': Permission denied\n",
        ],
        [
          'cd /data && cp -tsec/sub open',
          "cp: cannot create regular file 'sec/sub/open': Permission denied\n",
        ],
      ]
      for (const [line, stderr] of cases) {
        const run = await ws.shell(line, { sessionId: 'agent' })
        const judged = await ws.explain(line, 'agent')
        expect([line, run.exitCode, run.stderrText]).toEqual([line, 1, stderr])
        expect([line, judged.exitCode, judged.stderr]).toEqual([line, 1, stderr])
      }
    } finally {
      await ws.close()
    }
  })

  it('cancels a refused cp whose operand stat stalls', async () => {
    // The wording's stats run while the line is judged, before the tree's
    // cancellation guard, so one still waiting ends the line when it stops,
    // and no other operand is read.
    const ram = new StallingStat()
    const ws = new Workspace({ '/data/': ram }, { mode: MountMode.WRITE })
    const rule = { decision: 'deny', reason: 'sealed', paths: ['/data/sec/*'] }
    ws.createSession('agent', { profile: SessionProfile({ commands: { '*': rule } }) })
    try {
      await ws.shell('mkdir -p /data/sec/sub; echo s > /data/slow; echo b > /data/b')
      ram.armed = true
      const line = ws.shell('cp -r /data/slow /data/b /data/sec/sub', { sessionId: 'agent' })
      void line.catch(() => undefined)
      await ram.reached
      ram.cancelled = true
      const late = new Promise((resolve) => setTimeout(resolve, 2000, 'still waiting'))
      expect(await Promise.race([ws.cancel('agent'), late])).toBe(1)
      await expect(line).rejects.toMatchObject({ name: 'AbortError' })
      expect(ram.late).toBe(0)
    } finally {
      ram.open()
      await ws.close()
    }
  })

  it('skips undefined methods and honors policy instances', async () => {
    const policies = new Policies()
    policies.add(silent)
    policies.add(new DenyWeird())
    expect(await policies.preCommand(ctx('weird'))).toEqual({
      kind: 'deny',
      reason: 'nope',
      policy: 'DenyWeird',
    })
    expect(await policies.preCommand(ctx('normal'))).toBeNull()
  })

  it('a throwing policy fails closed', async () => {
    const messages: string[] = []
    const stop = onLog('mirage.policy.policies', 'error', (message) => messages.push(message))
    try {
      const policies = new Policies()
      policies.add(new Raising())
      const deny = await policies.preCommand(ctx('ls'))
      expect(deny?.kind).toBe('deny')
      expect(deny).not.toHaveProperty('path')
      expect(deny?.reason).toBe('Raising failed')
      expect((deny as Deny).policy).toBe('Raising')
      expect((deny as Deny).failed).toBe(true)
    } finally {
      stop()
    }
    // The error's type, not its message, which can quote what was judged.
    expect(messages).toEqual(['preCommand policy Raising raised Error'])
  })

  it('names what a policy threw by its class, not by a name it set', async () => {
    class Refused extends RangeError {}
    class Trap extends Error {}
    Object.defineProperty(Trap.prototype, 'constructor', {
      get: () => {
        throw new Error('SECRET')
      },
    })
    const named = Object.assign(new Refused('SECRET'), { name: 'SECRET' })
    const throws = Object.defineProperty(new TypeError('SECRET'), 'name', {
      get: () => {
        throw new Error('SECRET')
      },
    })
    const logs = captureLogs()
    try {
      for (const thrown of [named, throws, new Trap('SECRET')]) {
        const policies = new Policies()
        policies.add({
          preCommand: () => {
            throw thrown
          },
        })
        expect((await policies.preCommand(ctx('ls')))?.kind).toBe('deny')
      }
    } finally {
      logs.restore()
    }
    expect(
      logs.records.map(({ level, message, error }) => [
        level,
        message.split(' raised ').at(-1),
        error,
      ]),
    ).toEqual([
      ['error', 'Refused', undefined],
      ['error', 'TypeError', undefined],
      ['debug', "the class of a policy's error could not be read", undefined],
      ['error', 'Error', undefined],
    ])
  })

  it('an illegal return throws PolicyError', async () => {
    const policies = new Policies()
    policies.add(new IllegalReturn())
    await expect(policies.preCommand(ctx('ls'))).rejects.toThrow(
      /^preCommand of IllegalReturn returned string; legal kinds here: deny, ask, route$/,
    )
  })

  it('preVfs first deny wins and wants() gates', async () => {
    const policies = new Policies()
    expect(policies.wants('preVfs')).toBe(false)
    policies.add(new DenyReadOps())
    expect(policies.wants('preVfs')).toBe(true)
    expect(policies.wants('postVfs')).toBe(false)
    const deny = await policies.preVfs({
      call: callOf('read'),
      path: path('/data/x'),
      write: false,
      prefix: '/data/',
    })
    expect(deny).toEqual({ kind: 'deny', reason: 'no reads', policy: 'DenyReadOps' })
    expect(
      await policies.preVfs({
        call: callOf('write'),
        path: path('/data/x'),
        write: true,
        prefix: '/data/',
      }),
    ).toBeNull()
  })

  it('preVfsGate throws PolicyDenied with the EACCES stamp', async () => {
    const policies = new Policies()
    policies.add(new DenyReadOps())
    await expect(
      preVfsGate(policies, callOf('read'), path('/data/x'), false, '/data/'),
    ).rejects.toThrow(PolicyDenied)
    try {
      await preVfsGate(policies, callOf('read'), path('/data/x'), false, '/data/')
    } catch (err) {
      expect((err as PolicyDenied).code).toBe('EACCES')
      expect((err as PolicyDenied).virtualPath).toBe('/data/x')
      expect((err as PolicyDenied).message).toBe('Permission denied')
      expect((err as PolicyDenied).decision?.reason).toBe('no reads')
    }
    // No opinion on writes: the gate passes silently.
    await preVfsGate(policies, callOf('write'), path('/data/x'), true, '/data/')
  })

  it('postVfsGate suppresses the result', async () => {
    const policies = new Policies()
    policies.add(new DenyBigResults())
    await postVfsGate(policies, callOf('read'), path('/data/x'), false, '/data/', new Uint8Array(4))
    await expect(
      postVfsGate(policies, callOf('read'), path('/data/x'), false, '/data/', new Uint8Array(64)),
    ).rejects.toMatchObject({ decision: { reason: 'result too large' } })
  })

  it('add takes code only: a policy that also carries a reason field is just a policy', async () => {
    const policies = new Policies()
    const entry: Policy & { reason: string } = {
      reason: 'looks like a rule',
      preCommand: (c: CommandContext) =>
        c.command === 'weird' ? { kind: 'deny', reason: 'nope' } : null,
    }
    policies.add(entry)
    expect(await policies.preCommand(ctx('ls'))).toBeNull()
    expect(await policies.preCommand(ctx('weird'))).toEqual({
      kind: 'deny',
      reason: 'nope',
      policy: 'Object',
    })
  })
})

describe('workspace policies', () => {
  it('a postVfs deny suppresses a capacity reply', async () => {
    const ws = executableWorkspace()
    try {
      await ws.shell('touch /data/f')
      ws.policies.add(new SuppressCapacity())
      await expect(ws.dispatch('statfs', '/data/f')).rejects.toThrow(PolicyDenied)
      const result = await ws.shell('stat -f -c %b /data/f')
      expect(result.exitCode).toBe(1)
      expect(result.stdoutText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('guards refuse before backend I/O and leave other paths open', async () => {
    const ws = executableWorkspace({
      rm: { decision: 'deny', reason: 'production data is protected', paths: ['/data/prod/*'] },
    })
    try {
      await ws.shell('mkdir -p /data/prod && echo keep > /data/prod/x.txt')
      const refused = await ws.shell('rm /data/prod/x.txt')
      expect(refused.exitCode).toBe(1)
      expect(new TextDecoder().decode(refused.stderr)).toBe(
        "rm: cannot remove '/data/prod/x.txt': Permission denied\n",
      )
      const intact = await ws.shell('cat /data/prod/x.txt')
      expect(new TextDecoder().decode(intact.stdout)).toBe('keep\n')
    } finally {
      await ws.close()
    }
  })

  it('ws.policies.add wins over runtime placement', async () => {
    // python3 is bound to monty; the preCommand method fires ahead of
    // runtime resolution, so the refusal wins.
    const ws = executableWorkspace(undefined, undefined, [new MontyRuntime()])
    try {
      ws.policies.add(new NoInterpreters())
      const refused = await ws.shell("python3 -c 'print(1)'")
      // A whole-command refusal is bash's "found but may not run".
      expect(refused.exitCode).toBe(126)
      expect(new TextDecoder().decode(refused.stderr)).toBe('python3: Permission denied\n')
      expect(refused.decision).toEqual({
        kind: 'deny',
        reason: 'interpreters are off',
        policy: 'NoInterpreters',
        askId: null,
      })
    } finally {
      await ws.close()
    }
  })

  it('the policies option accepts instances', async () => {
    const ws = executableWorkspace(undefined, [new NoInterpreters()])
    try {
      const refused = await ws.shell("python3 -c 'print(1)'")
      expect(refused.exitCode).toBe(126)
      expect(new TextDecoder().decode(refused.stderr)).toBe('python3: Permission denied\n')
      expect(refused.decision).toEqual({
        kind: 'deny',
        reason: 'interpreters are off',
        policy: 'NoInterpreters',
        askId: null,
      })
    } finally {
      await ws.close()
    }
  })

  it('guards cover shell builtins and namespace routes', async () => {
    // source is a dispatch-level shell builtin and touch is
    // namespace-routed; neither reaches handleCommand, so this pins
    // the method at the dispatch chokepoint.
    const ws = executableWorkspace({
      source: { decision: 'deny', reason: 'disabled' },
      touch: { decision: 'deny', reason: 'frozen', paths: ['/data/prod/*'] },
    })
    try {
      const refused = await ws.shell('source /data/setup.sh')
      expect(refused.exitCode).toBe(126)
      expect(new TextDecoder().decode(refused.stderr)).toBe('source: Permission denied\n')
      expect(refused.decision).toEqual({
        kind: 'deny',
        reason: 'disabled',
        policy: 'PermissionsPolicy',
        askId: null,
        matched: { command: ['source'], flags: [], keys: [] },
      })
      const frozen = await ws.shell('touch /data/prod/x')
      expect(frozen.exitCode).toBe(1)
      expect(new TextDecoder().decode(frozen.stderr)).toBe(
        "touch: cannot touch '/data/prod/x': Permission denied\n",
      )
      expect(frozen.decision?.reason).toBe('frozen')
      const ok = await ws.shell('touch /data/dev-x && echo done')
      expect(new TextDecoder().decode(ok.stdout)).toContain('done')
    } finally {
      await ws.close()
    }
  })

  it('guards cover path-valued flags', async () => {
    // shuf discovers its output path from -o, not a positional
    // operand; the policy context must include flag-valued paths.
    const ws = executableWorkspace({
      shuf: { decision: 'deny', reason: 'prod is protected', paths: ['/data/prod/*'] },
    })
    try {
      await ws.shell('mkdir -p /data/prod')
      const refused = await ws.shell('shuf -e a -o /data/prod/out')
      expect(refused.exitCode).toBe(1)
      expect(refused.decision?.reason).toBe('prod is protected')
      const listing = await ws.shell('ls /data/prod')
      expect(new TextDecoder().decode(listing.stdout)).not.toContain('out')
    } finally {
      await ws.close()
    }
  })

  it('touch on an existing file is a write at the dispatcher', async () => {
    // touch on an existing file mutates via setattr, not create; the
    // write classification must cover that op too, so the mount's mode
    // refuses it.
    const ram = new RAMVFS()
    const seed = new Workspace({ '/data/': ram }, { mode: MountMode.WRITE })
    await seed.shell('mkdir -p /data/prod && echo keep > /data/prod/x.txt')
    const ws = new Workspace({ '/data/': ram }, { mode: MountMode.READ })
    try {
      const refused = await ws.shell('touch /data/prod/x.txt')
      expect(refused.exitCode).not.toBe(0)
      expect(new TextDecoder().decode(refused.stderr)).toContain('Read-only file system')
    } finally {
      await ws.close()
      await seed.close()
    }
  })
})

class CapFour implements Policy {
  postVfs(_ctx: VfsResultContext): Action | null {
    return new Limit({ maxBytes: 4 })
  }
}

class LimitOnPre implements Policy {
  preCommand(_ctx: CommandContext): Action | null {
    return new Limit({ maxBytes: 1 })
  }
}

class CapLines implements Policy {
  postExecute(_ctx: ExecuteResultContext): Action | null {
    return new Limit({ maxLines: 2 })
  }
}

describe('Limit', () => {
  const opsCtx = (): VfsResultContext => ({
    call: callOf('read'),
    path: path('/data/x'),
    write: false,
    prefix: '/data/',
    result: new TextEncoder().encode('payload'),
  })

  it('a limit is illegal on postVfs', async () => {
    const policies = new Policies()
    policies.add(new CapFour())
    await expect(policies.postVfs(opsCtx())).rejects.toThrow(/CapFour/)
  })

  it('a limit is illegal on preCommand', async () => {
    const policies = new Policies()
    policies.add(new LimitOnPre())
    await expect(policies.preCommand(ctx('ls', []))).rejects.toThrow(/LimitOnPre/)
  })

  it('postExecuteGate merges user limits', async () => {
    const policies = new Policies()
    policies.add(new CapLines())
    const [deny, bound] = await postExecuteGate(policies, {
      line: 'echo',
      commands: [],
      sessionId: '',
      producer: { command: 'echo', prefixes: [], declared: null },
      exitCode: 0,
      output: new Uint8Array(),
      stderr: new Uint8Array(),
      results: {},
    })
    expect(deny).toBeNull()
    expect(bound?.maxLines).toBe(2)
  })

  it('a user limit policy caps line output', async () => {
    const ws = executableWorkspace()
    try {
      ws.policies.add(new CapLines())
      await ws.dispatch('write', '/data/big.txt', [new TextEncoder().encode('1\n2\n3\n4\n5\n')])
      const r = await ws.shell('cat /data/big.txt')
      const out = new TextDecoder().decode(r.stdout)
      expect(out.split('\n').filter((l) => l !== '').length).toBe(2)
      expect(new TextDecoder().decode(r.stderr)).toContain('output truncated')
    } finally {
      await ws.close()
    }
  })

  it('a postVfs limit fails the call: a file call is never cut', async () => {
    const ws = executableWorkspace()
    try {
      await ws.dispatch('write', '/data/f.txt', [new TextEncoder().encode('hello world')])
      ws.policies.add(new CapFour())
      await expect(ws.dispatch('read', '/data/f.txt')).rejects.toThrow(/CapFour/)
    } finally {
      await ws.close()
    }
  })
})

class CapThree implements Policy {
  postExecute(_ctx: ExecuteResultContext): Action | null {
    return new Limit({ maxLines: 3 })
  }
}

class CapBytesHard implements Policy {
  postExecute(_ctx: ExecuteResultContext): Action | null {
    return new Limit({ maxBytes: 4, onExceed: OnExceed.ERROR })
  }
}

class Boom implements Policy {
  postExecute(_ctx: ExecuteResultContext): Action | null {
    throw new Error('boom')
  }
}

class SeeProducer implements Policy {
  readonly seen: string[] = []
  postExecute(ctx: ExecuteResultContext): Action | null {
    this.seen.push(ctx.producer.command)
    return null
  }
}

describe('Limit end to end', () => {
  it.each([
    {
      name: 'truncate',
      policy: CapLines,
      command: "printf '1\\n2\\n3\\n'; echo fourth",
      stdout: '1\n2\n',
      stderr: 'output truncated',
      exitCode: 0,
      failed: false,
    },
    {
      name: 'hard limit',
      policy: CapBytesHard,
      command: 'echo secret; echo more',
      stdout: '',
      stderr: 'output truncated',
      exitCode: 1,
      failed: false,
    },
    {
      name: 'failed policy',
      policy: Boom,
      command: 'echo secret; echo forbidden >&2',
      stdout: '',
      stderr: 'echo: Permission denied\n',
      exitCode: 126,
      failed: true,
    },
  ])('stream exposes only approved output: $name', async (test) => {
    const ws = executableWorkspace()
    try {
      ws.policies.add(new test.policy())
      const execution = await ws.shell(test.command, { stream: true })
      const output = { stdout: '', stderr: '' }
      try {
        for await (const event of execution.events)
          output[event.stream] += new TextDecoder().decode(event.data)
        const result = await execution.wait()
        expect(output.stdout).toBe(test.stdout)
        expect(output.stderr).toContain(test.stderr)
        expect(result.exitCode).toBe(test.exitCode)
        expect(result.stdout.byteLength).toBe(0)
        expect(result.stderr.byteLength).toBe(0)
        if (test.failed) {
          expect(output.stderr).toBe(test.stderr)
          expect(result.decision).toMatchObject({
            kind: 'failed',
            reason: 'Boom failed',
            policy: 'Boom',
          })
        } else expect(result.decision).toBeNull()
      } finally {
        await execution.close()
      }
    } finally {
      await ws.close()
    }
  })

  it('two limit policies merge to the tightest', async () => {
    const ws = executableWorkspace()
    try {
      ws.policies.add(new CapLines())
      ws.policies.add(new CapThree())
      await ws.dispatch('write', '/data/big.txt', [new TextEncoder().encode('1\n2\n3\n4\n5\n')])
      const r = await ws.shell('cat /data/big.txt')
      const out = new TextDecoder().decode(r.stdout)
      expect(out.split('\n').filter((l) => l !== '').length).toBe(2)
    } finally {
      await ws.close()
    }
  })

  it('an error-mode limit fails the line', async () => {
    const ws = executableWorkspace()
    try {
      ws.policies.add(new CapBytesHard())
      await ws.dispatch('write', '/data/f.txt', [new TextEncoder().encode('hello world\n')])
      const r = await ws.shell('cat /data/f.txt')
      expect(r.exitCode).toBe(1)
      expect(new TextDecoder().decode(r.stderr)).toContain('output truncated')
      const ok = await ws.shell('echo ok')
      expect(ok.exitCode).toBe(0)
      expect(new TextDecoder().decode(ok.stdout)).toBe('ok\n')
    } finally {
      await ws.close()
    }
  })

  it('a throwing postExecute policy fails the line closed', async () => {
    const ws = executableWorkspace()
    try {
      ws.policies.add(new Boom())
      const r = await ws.shell('echo hi')
      expect(r.exitCode).toBe(126)
      const err = new TextDecoder().decode(r.stderr)
      expect(err).toBe('echo: Permission denied\n')
      expect(r.decision).toEqual({
        kind: 'failed',
        reason: 'Boom failed',
        policy: 'Boom',
        askId: null,
      })
    } finally {
      await ws.close()
    }
  })

  it('postExecute sees the rightmost producer', async () => {
    const ws = executableWorkspace()
    try {
      const spy = new SeeProducer()
      ws.policies.add(spy)
      await ws.dispatch('write', '/data/f.txt', [new TextEncoder().encode('a\nb\n')])
      await ws.shell('cat /data/f.txt | wc -l')
      await ws.shell('cat /data/f.txt ; head -n 1 /data/f.txt')
      await ws.shell('false || cat /data/f.txt')
      // Builtins carry provenance too: a policy keyed on echo sees it.
      await ws.shell('echo hi')
      await ws.shell('cat /data/f.txt ; echo done')
      expect(spy.seen).toEqual(['wc', 'head', 'cat', 'echo', 'echo'])
    } finally {
      await ws.close()
    }
  })
})

describe('postExecute line selection', () => {
  function choose(select: LineSelector): Policy {
    return {
      postExecute(ctx) {
        ctx.selectLines?.(select)
        return null
      },
    }
  }

  it('selects only matching paths in a terminal while pipes and redirects keep the command output', async () => {
    const ws = executableWorkspace()
    try {
      await ws.shell('echo hit > /data/a; echo hit > /data/b; echo other > /data/c')
      const cmd = 'rg -l hit /data'
      const native = (await ws.shell(cmd)).stdoutText
      expect(native.trim().split('\n').sort()).toEqual(['/data/a', '/data/b'])
      const seen: string[] = []
      const selector: Policy = {
        postExecute(ctx) {
          if (ctx.producer.command !== 'rg') return null
          ctx.selectLines?.((output) => {
            seen.push(new TextDecoder().decode(output))
            return Promise.resolve([1])
          })
          return null
        },
      }
      ws.policies.add(selector)
      expect(ws.policies.wants('postExecute')).toBe(true)
      const match = await ws.shell(cmd, { record: false })
      expect(match.exitCode).toBe(0)
      expect(match.stdoutText).toBe(native.split('\n').slice(1).join('\n'))
      expect((await ws.shell(cmd + ' | cat')).stdoutText).toBe(native)
      expect((await ws.shell('echo hit | rg hit')).stdoutText).toBe('hit\n')
      expect((await ws.shell('echo first; ' + cmd)).stdoutText).toBe('first\n' + native)
      expect((await ws.shell('echo "$(' + cmd + ')"')).stdoutText).toBe(native)
      expect((await ws.shell(cmd + ' > /data/paths')).stdoutText).toBe('')
      expect((await ws.shell('cat /data/paths')).stdoutText).toBe(native)
      expect((await ws.shell(cmd + ' 2>/data/errors')).stdoutText).toBe(native)
      expect(seen).toEqual([native])
      ws.policies.remove(selector)
      expect(await ws.policies.wantsFor('postExecute', '')).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('skips selection on stdout shared with a background job', async () => {
    const select = vi.fn(() => [1])
    const ws = executableWorkspace(undefined, [choose(select), new CapLines()])
    try {
      const { jobs } = ws.getSession(ws.defaultSessionId).tty
      await jobs.emit(Channel.STDOUT, new TextEncoder().encode('job\n'))
      const mixed = await ws.shell('seq 2')
      expect(mixed.stdoutText).toBe('job\n1\n')
      expect(mixed.stderrText).toContain('output truncated')
      expect(select).not.toHaveBeenCalled()

      await jobs.emit(Channel.STDERR, new TextEncoder().encode('warning\n'))
      const own = await ws.shell('seq 2')
      expect(own.stdoutText).toBe('2\n')
      expect(own.stderrText).toBe('warning\n')
    } finally {
      await ws.close()
    }
  })

  it('skips dynamic substitutions and redirects but accepts environment prefixes', async () => {
    const select = vi.fn(() => [1])
    const ws = executableWorkspace(undefined, [choose(select)])
    try {
      await ws.shell('cmd=seq')
      expect((await ws.shell('echo "$($cmd 2)"')).stdoutText).toBe('1\n2\n')
      expect((await ws.shell('seq 2 2>&1')).stdoutText).toBe('1\n2\n')
      expect((await ws.shell("cat <<< $'a\\nb'")).stdoutText).toBe('a\nb\n')
      expect((await ws.shell('seq 2 2> "/data/$cmd"')).stdoutText).toBe('1\n2\n')
      expect(select).not.toHaveBeenCalled()
      for (const line of ['LC_ALL=C seq 2', "'se'q 2", '\\seq 2']) {
        expect((await ws.shell(line)).stdoutText).toBe('2\n')
      }
      const literal = await ws.shell("printf '%s\\n' first '$(seq 2) 2>&1'")
      expect(literal.stdoutText).toBe('$(seq 2) 2>&1\n')
    } finally {
      await ws.close()
    }
  })

  it('uses the selector session scope even when a second policy sees every line', async () => {
    class Scoped implements Policy, SessionScopedMixin {
      readonly [SESSION_SCOPED] = true as const
      wantsFor(method: string, sessionId: string) {
        return Promise.resolve(method === 'postExecute' && sessionId === 'a')
      }
      postExecute(ctx: ExecuteResultContext) {
        ctx.selectLines?.(() => [1])
        return null
      }
    }
    const ws = executableWorkspace(undefined, [new Scoped()])
    try {
      expect(await ws.policies.wantsFor('postExecute', 'a')).toBe(true)
      expect(await ws.policies.wantsFor('postExecute', 'b')).toBe(false)
      ws.policies.add(new CapLines())
      const a = await ws.session('a')
      const b = await ws.session('b')
      expect((await a.shell('seq 2')).stdoutText).toBe('2\n')
      expect((await b.shell('seq 2')).stdoutText).toBe('1\n2\n')
    } finally {
      await ws.close()
    }
  })

  it.each(['rg -l', 'grep -rl'])('selects cross-mount %s results in a stream', async (command) => {
    const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo hit > /a/one; echo hit > /b/two')
      const cmd = command + ' hit /a /b'
      const native = (await ws.shell(cmd)).stdoutText
      expect(native.trim().split('\n').sort()).toEqual(['/a/one', '/b/two'])
      ws.policies.add(choose(() => [1]))
      const execution = await ws.shell(cmd, { stream: true })
      try {
        const result = await execution.collect()
        expect(result.stdoutText).toBe(native.split('\n').slice(1).join('\n'))
        expect(result.exitCode).toBe(0)
      } finally {
        await execution.close()
      }
    } finally {
      await ws.close()
    }
  })

  it('applies selectors after limits in order, keeping the original bytes', async () => {
    const seen: string[] = []
    const ws = executableWorkspace(undefined, [
      {
        postExecute(ctx) {
          expect(ctx.vfs).toBeDefined()
          expect(ctx.session).toBeDefined()
          expect(scriptContext(ctx)).not.toHaveProperty('select_lines')
          ctx.output.fill(65)
          ctx.selectLines?.((output) => {
            seen.push(new TextDecoder().decode(output))
            output.fill(65)
            return [1, 0]
          })
          return null
        },
      },
      new CapLines(),
      choose((output) => {
        seen.push(new TextDecoder().decode(output))
        return [0]
      }),
    ])
    try {
      const r = await ws.shell("printf 'a\\r\\nb\\nc\\n'")
      expect(r.exitCode).toBe(0)
      expect(r.stdoutText).toBe('b\n')
      expect(r.stderrText).toContain('output truncated')
      expect(seen).toEqual(['a\r\nb\n', 'b\na\r\n'])
    } finally {
      await ws.close()
    }
  })

  it('skips binary, incomplete and refused output and can remove all lines', async () => {
    const selectLines = vi.fn(() => [] as number[])
    const ws = executableWorkspace(undefined, [choose(selectLines)])
    try {
      expect((await ws.shell("printf 'a\\0b\\n'")).stdoutText).toBe('a\0b\n')
      expect((await ws.shell("printf 'a\\nb'")).stdoutText).toBe('a\nb')
      expect((await ws.shell('echo ok')).stdoutText).toBe('')
      ws.policies.add(new CapBytesHard())
      expect((await ws.shell('echo abcdef')).exitCode).toBe(1)
      ws.policies.add({ postExecute: () => ({ kind: 'deny', reason: 'blocked' }) })
      expect((await ws.shell('echo hidden')).exitCode).toBe(126)
      expect(selectLines).toHaveBeenCalledTimes(1)
    } finally {
      await ws.close()
    }
  })

  it.each([[1, 1], [-1], [2], [0.5]])(
    'fails closed for an invalid line selection %#',
    async (...indices) => {
      const ws = executableWorkspace(undefined, [choose(() => indices)])
      try {
        const r = await ws.shell("printf 'a\\nb\\n'")
        expect(r.exitCode).toBe(126)
        expect(r.stdoutText).toBe('')
        expect(r.decision?.kind).toBe('failed')
      } finally {
        await ws.close()
      }
    },
  )

  it('fails closed without logging the selector error contents', async () => {
    const messages: string[] = []
    const stop = onLog('mirage.policy.policies', 'error', (message) => messages.push(message))
    const ws = executableWorkspace(undefined, [
      choose(() => {
        throw new Error('private')
      }),
    ])
    try {
      const r = await ws.shell('echo secret')
      expect(r.exitCode).toBe(126)
      expect(r.stdoutText).toBe('')
      expect(r.decision?.kind).toBe('failed')
      expect(messages).toEqual(['post_execute line selection failed (Error)'])
    } finally {
      stop()
      await ws.close()
    }
  })
})

describe('Ask in the chain', () => {
  it('a deny anywhere in the chain outranks an ask', async () => {
    // The loop keeps looking past an Ask for a Deny, whichever order the
    // two policies were registered in, so an approval can never re-open
    // a refusal.
    for (const order of [
      [new AskRm(), new DenyRm()],
      [new DenyRm(), new AskRm()],
    ]) {
      const policies = new Policies(order)
      expect(await policies.preCommand(ctx('rm'))).toEqual({
        kind: 'deny',
        reason: 'no',
        policy: 'DenyRm',
      })
    }
    // With nothing refusing, every Ask is the answer: the first one's
    // voice, with each policy's rule for the host to grant.
    const policies = new Policies([new AskRm(), new AskAll()])
    expect(await policies.preCommand(ctx('rm'))).toEqual({
      kind: 'ask',
      reason: 'sign-off',
      policy: 'AskRm',
      rules: [
        { reason: 'sign-off', commands: ['rm'] },
        { reason: 'second opinion', commands: ['rm'] },
      ],
    })
    expect(await policies.preCommand(ctx('ls'))).toEqual({
      kind: 'ask',
      reason: 'second opinion',
      policy: 'AskAll',
    })
  })

  it('an op ask with no decisions refuses like a deny', async () => {
    // An entry point that cannot put the question (no decisions) refuses it, in the
    // deny voice, with the reason on the record.
    const policies = new Policies([new AskOnOps()])
    const refused = await preVfsGate(
      policies,
      callOf('write'),
      path('/data/x'),
      true,
      '/data/',
    ).catch((err: unknown) => err)
    expect(refused).toBeInstanceOf(PolicyDenied)
    expect((refused as PolicyDenied).decision?.kind).toBe('deny')
  })

  it('preExecute routes agree and an ask holds the line', async () => {
    class OnBeta implements Policy {
      preExecute(): Route {
        return { kind: 'route', machine: 'beta' }
      }
    }
    class AskToPlace implements Policy {
      preExecute(): Ask {
        return { kind: 'ask', reason: 'where?' }
      }
    }
    const line: RouteContext = {
      line: 'python3 x',
      commands: [],
      sessionId: '',
    }
    // Two policies naming one machine agree; the first names the line.
    expect(await new Policies([new OnBeta(), new OnBeta()]).preExecute(line)).toEqual([
      null,
      { kind: 'route', machine: 'beta', policy: 'OnBeta' },
    ])
    // An Ask comes back beside the Route, for the entry point to put.
    expect(await new Policies([new AskToPlace(), new OnBeta()]).preExecute(line)).toEqual([
      { kind: 'ask', reason: 'where?', policy: 'AskToPlace' },
      { kind: 'route', machine: 'beta', policy: 'OnBeta' },
    ])
  })

  it('renderDeny words an open question as a deny', () => {
    const [err, code] = renderDeny('git', { kind: 'pending', id: 'abc123', reason: 'sign-off' })
    expect(new TextDecoder().decode(err)).toBe('git: Permission denied\n')
    expect(code).toBe(126)
  })

  it('decisionOf records kind, policy and ask', () => {
    expect(decisionOf({ kind: 'deny', reason: 'user rule', policy: 'RulePolicy' })).toEqual({
      kind: 'deny',
      reason: 'user rule',
      policy: 'RulePolicy',
      askId: null,
    })
    // The filesystem's own error is no policy refusal: nothing recorded.
    expect(
      decisionOf({
        kind: 'deny',
        reason: "cannot remove 'x'",
        policy: 'MountRootPolicy',
        error: ebusy('/x'),
      }),
    ).toBeNull()
    expect(
      decisionOf({ kind: 'deny', reason: 'Raising failed', policy: 'Raising', failed: true }),
    ).toEqual({
      kind: 'failed',
      reason: 'Raising failed',
      policy: 'Raising',
      askId: null,
    })
    expect(decisionOf({ kind: 'pending', id: 'abc123', reason: 'sign-off' })).toEqual({
      kind: 'pending',
      reason: 'sign-off',
      policy: '',
      askId: 'abc123',
    })
  })
})

it('removes by identity, refreshes methods and preserves an admission in progress', async () => {
  const policies = new Policies()
  const first: Policy = {
    preCommand: () => {
      expect(policies.remove(first)).toBe(true)
      return null
    },
  }
  const last = new DenyWeird()
  policies.add(first)
  policies.add(last)
  expect(policies.remove(new DenyWeird())).toBe(false)
  expect(await policies.preCommand(ctx('weird'))).toMatchObject({ kind: 'deny', reason: 'nope' })
  expect(policies.wants('preCommand')).toBe(true)
  expect(policies.remove(last)).toBe(true)
  expect(policies.wants('preCommand')).toBe(false)
  expect(policies.remove(first)).toBe(false)
  expect(await policies.preCommand(ctx('weird'))).toBeNull()
})

describe('every method answers Deny and Ask', () => {
  class AskReads implements Policy {
    readonly seen: [VfsContext, VfsResultContext][] = []
    private readonly pre: VfsContext[] = []

    preVfs(ctx: VfsContext): Action | null {
      this.pre.push(ctx)
      return null
    }

    postVfs(ctx: VfsResultContext): Action | null {
      const pre = this.pre.at(-1)
      if (pre !== undefined) this.seen.push([pre, ctx])
      return ctx.call.name === 'read' ? { kind: 'ask', reason: 'read sign-off' } : null
    }
  }

  it('a postVfs ask holds the result back until approved', async () => {
    // The call ran; what came back waits on the host, and the approved
    // retry runs it again. The method saw what preVfs saw.
    const policy = new AskReads()
    const ws = executableWorkspace()
    try {
      await ws.shell('echo x > /data/x')
      ws.policies.add(policy)
      const refused = await ws.vfs.read('/data/x').catch((err: unknown) => err)
      expect(refused).toBeInstanceOf(PolicyDenied)
      const decision = (refused as PolicyDenied).decision
      expect(decision?.kind).toBe('pending')
      const last = policy.seen.at(-1)
      expect(last).toBeDefined()
      const [pre, post] = last ?? []
      for (const field of ['call', 'path', 'write', 'prefix', 'sessionId', 'mode'] as const) {
        expect(post?.[field]).toEqual(pre?.[field])
      }
      expect(new TextDecoder().decode(post?.result as Uint8Array)).toBe('x\n')
      await ws.decisions.answer(decision?.askId ?? '', Outcome.ALLOW)
      expect(new TextDecoder().decode(await ws.vfs.read('/data/x'))).toBe('x\n')
    } finally {
      await ws.close()
    }
  })

  class AskRemovals implements Policy {
    preCommand(ctx: CommandContext): Action | null {
      return ctx.command === 'rm' ? { kind: 'ask', reason: 'removal' } : null
    }
  }

  class AskEverything implements Policy {
    preCommand(): Action | null {
      return { kind: 'ask', reason: 'anything' }
    }
  }

  it('every ask in a chain is put to the host', async () => {
    // Two policies ask about one command: the host approves each, one
    // question at a time, and the command runs once both are approved.
    const ws = executableWorkspace(undefined, [new AskRemovals(), new AskEverything()])
    try {
      const reasons: string[] = []
      for (let i = 0; i < 2; i++) {
        const held = await ws.shell('rm -f /data/x')
        expect(held.decision?.kind).toBe('pending')
        const pending = ws.decisions.pending()
        expect(pending).toHaveLength(1)
        const [record] = pending
        reasons.push(record?.reason ?? '')
        await ws.decisions.answer(record?.id ?? '', Outcome.ALLOW)
      }
      expect(reasons).toEqual(['removal', 'anything'])
      expect((await ws.shell('rm -f /data/x')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })
})

describe('postCommand', () => {
  class AfterCommands implements Policy {
    readonly seen: CommandResultContext[] = []

    postCommand(ctx: CommandResultContext): Action | null {
      this.seen.push(ctx)
      return null
    }
  }

  it('postCommand sees each command once with its result', async () => {
    // Once per command, after it ran: the exit code is final even for a
    // command whose status settles as its output drains (grep).
    const policy = new AfterCommands()
    const ws = executableWorkspace()
    try {
      await ws.shell('echo hit > /data/x')
      ws.policies.add(policy)
      await ws.shell('grep miss /data/x; cat /data/none')
      expect(policy.seen.map((c) => [c.command, c.exitCode])).toEqual([
        ['grep', 1],
        ['cat', 1],
      ])
      expect(policy.seen[1]?.stderr).toContain('No such file or directory')
    } finally {
      await ws.close()
    }
  })

  it('postCommand hears the errors a reader took from printf', async () => {
    // A reader keeping errors among the output takes printf's as they
    // come; the policy still hears every one.
    const policy = new AfterCommands()
    const ws = executableWorkspace()
    try {
      ws.policies.add(policy)
      await ws.shell("printf '%d\\n' bad 2>&1 | cat")
      const said = policy.seen.filter((c) => c.command === 'printf').map((c) => c.stderr)
      expect(said).toHaveLength(1)
      expect(said[0]?.split('invalid number')).toHaveLength(2)
    } finally {
      await ws.close()
    }
  })

  class NoGrepShown implements Policy {
    postCommand(ctx: CommandResultContext): Action | null {
      return ctx.command === 'grep' ? { kind: 'deny', reason: 'not today' } : null
    }
  }

  it('postCommand refuses after what the command said', async () => {
    const ws = executableWorkspace()
    try {
      await ws.shell('cd /data && echo hit > x')
      ws.policies.add(new NoGrepShown())
      const out = await ws.shell('grep hit x none 2>&1')
      expect([out.exitCode, out.stderrText]).toEqual([126, ''])
      expect(out.stdoutText).toBe(
        'x:hit\ngrep: none: No such file or directory\ngrep: Permission denied\n',
      )
    } finally {
      await ws.close()
    }
  })

  class NoVaultShown implements Policy {
    postCommand(ctx: CommandResultContext): Action | null {
      const vault = ctx.records.some(
        (r) => typeof r.path === 'string' && r.path.startsWith('/data/vault/'),
      )
      return vault ? { kind: 'deny', reason: 'vault reads need an operator' } : null
    }
  }

  it('postCommand reads the files its command read', async () => {
    // cat reads as its output is pulled, after it returned: the records are
    // its own all the same, and the command reading them is not charged
    // with them.
    const ws = executableWorkspace()
    try {
      await ws.shell('mkdir -p /data/vault && echo k > /data/vault/k')
      ws.policies.add(new NoVaultShown())
      const out = await ws.shell('cat /data/vault/k && echo next')
      expect([out.exitCode, out.stdoutText]).toEqual([126, 'k\n'])
      const piped = await ws.shell('cat /data/vault/k | cat')
      expect([piped.exitCode, piped.stderrText]).toEqual([0, 'cat: Permission denied\n'])
    } finally {
      await ws.close()
    }
  })

  /**
   * Streams a file a little at a time and records what a read moved when
   * its stream closes, as a backend that learns it at the end does.
   */
  class AccountsAtClose extends RAMVFS {
    override readonly cachesReads = false

    override read(
      path: PathSpec,
      handed?: Handed,
      offset = 0,
      size: number | null = null,
    ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
      if (offset !== 0 || size !== null) return super.read(path, handed, offset, size)
      const data = this.client.store.files.get(norm(path.mountPath)) ?? new Uint8Array()
      return chunksRecordedAtClose(path, data)
    }
  }

  async function* chunksRecordedAtClose(
    path: PathSpec,
    data: Uint8Array,
  ): AsyncGenerator<Uint8Array> {
    const timer = startOp()
    let sent = 0
    try {
      for (let start = 0; start < data.byteLength; start += 1024) {
        const chunk = data.subarray(start, start + 1024)
        sent += chunk.byteLength
        await Promise.resolve()
        yield chunk
      }
    } finally {
      record('read', path.virtual, 's3', sent, timer)
    }
  }

  class RecordsByCommand implements Policy {
    readonly seen = new Map<string, readonly Record<string, unknown>[]>()

    postCommand(ctx: CommandResultContext): Action | null {
      this.seen.set(ctx.command, [...ctx.records])
      return null
    }
  }

  it('a stream its reader stops early closes as its command', async () => {
    // head pulls cat's output after cat returned and stops after a line:
    // the read is cat's, and so is the record its backend makes as the
    // stream closes, so head is charged with nothing.
    const ws = new Workspace({ '/data/': new AccountsAtClose() }, { mode: MountMode.WRITE })
    try {
      const big = Array.from({ length: 20000 }, (_, i) => `line ${String(i)}\n`).join('')
      await ws.vfs.write('/data/big', big)
      const policy = new RecordsByCommand()
      ws.policies.add(policy)
      const out = await ws.shell('cat /data/big | head -1')
      expect([out.exitCode, out.stdoutText]).toEqual([0, 'line 0\n'])
      const reads = policy.seen.get('cat') ?? []
      expect(reads.map((r) => [r.op, r.path])).toEqual([['read', '/data/big']])
      const bytes = reads[0]?.bytes as number
      expect(bytes).toBeGreaterThan(0)
      expect(bytes).toBeLessThan(big.length)
      expect(policy.seen.get('head')).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a once nod lasts while the line streams and no longer', async () => {
    // The approved retry opens /data/b only once /data/a is drained, after
    // the line returned its output: the nod still covers it. The run after
    // asks again.
    const ws = executableWorkspace()
    try {
      await ws.vfs.write('/data/a', 'a\n'.repeat(50000))
      await ws.vfs.write('/data/b', 'b\n'.repeat(3))
      ws.createSession('agent', {
        profile: SessionProfile({
          commands: { cat: { decision: 'ask', reason: 'b', paths: ['/data/b'] } },
        }),
      })
      const line = 'cat /data/a /data/b | tail -c 4'
      const held = await ws.shell(line, { sessionId: 'agent' })
      expect(held.decision?.kind).toBe('pending')
      const [nod] = ws.decisions.pending()
      await ws.decisions.answer(nod?.id ?? '', Outcome.ALLOW)
      const out = await ws.shell(line, { sessionId: 'agent' })
      expect([out.exitCode, out.stdoutText]).toEqual([0, 'b\nb\n'])
      const again = await ws.shell(line, { sessionId: 'agent' })
      expect(again.decision?.kind).toBe('pending')
    } finally {
      await ws.close()
    }
  })

  class AskBigReads implements Policy {
    preVfs(ctx: VfsContext): Action | null {
      return ctx.call.name === 'read' && ctx.path.virtual === '/data/big'
        ? { kind: 'ask', reason: 'big read' }
        : null
    }
  }

  it('a once nod covers one streamed read however far it is pulled', async () => {
    const ws = new Workspace({ '/data/': new AccountsAtClose() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/data/big', 'x'.repeat(10000))
      ws.policies.add(new AskBigReads())
      const held = await ws.vfs.read('/data/big', { stream: true }).catch((err: unknown) => err)
      expect(held).toBeInstanceOf(PolicyDenied)
      await ws.decisions.answer((held as PolicyDenied).decision?.askId ?? '', Outcome.ALLOW)
      const stream = (await ws.vfs.read('/data/big', { stream: true }))[Symbol.asyncIterator]()
      expect((await stream.next()).value).toHaveLength(1024)
      await stream.return?.()
      const again = await ws.vfs.read('/data/big', { stream: true }).catch((err: unknown) => err)
      expect((again as PolicyDenied).decision?.kind).toBe('pending')
    } finally {
      await ws.close()
    }
  })
})

describe('what a method sees', () => {
  class ReadsAround implements Policy {
    readonly seen: [string, string | null, string, boolean][] = []
    readonly refused: string[] = []

    async preCommand(ctx: CommandContext): Promise<Action | null> {
      if (ctx.command !== 'echo') return null
      const { session, vfs } = ctx
      if (session === undefined || vfs === undefined) {
        throw new Error('a method was asked without its handles')
      }
      this.seen.push([
        session.cwd(),
        session.get('TEAM'),
        new TextDecoder().decode(await vfs.read('/data/owner.txt')),
        vfs.isMount('/data'),
      ])
      for (const write of [
        () => vfs.write('/data/owner.txt', 'me\n'),
        () => session.set('TEAM', 'me'),
      ]) {
        try {
          await write()
        } catch (err) {
          this.refused.push((err as { code?: string }).code ?? '')
        }
      }
      return null
    }
  }

  class OpRecorder implements Policy {
    readonly asked: string[] = []

    preVfs(ctx: VfsContext): Action | null {
      this.asked.push(ctx.path.virtual)
      return null
    }
  }

  it('reads the session and its files and writes nothing', async () => {
    const reader = new ReadsAround()
    const recorder = new OpRecorder()
    const ws = executableWorkspace(undefined, [reader, recorder])
    try {
      await ws.vfs.write('/data/owner.txt', 'core\n')
      await ws.shell('cd /data; export TEAM=core')
      recorder.asked.length = 0
      expect((await ws.shell('echo hi')).stdoutText).toBe('hi\n')
      expect(reader.seen).toEqual([['/data', 'core', 'core\n', true]])
      expect(reader.refused).toEqual(['EROFS', 'EACCES'])
      // The method's own read is judged by the rules alone: no user preVfs
      // runs again for it.
      expect(recorder.asked).toEqual([])
      expect(new TextDecoder().decode(await ws.vfs.read('/data/owner.txt'))).toBe('core\n')
      expect((await ws.shell('echo $TEAM')).stdoutText).toBe('core\n')
      // explain walks the `cd` on a copy, and the method reads that copy.
      await ws.explain('cd /; echo hi')
      expect(reader.seen.at(-1)?.[0]).toBe('/')
    } finally {
      await ws.close()
    }
  })

  class SeesCaller implements Policy {
    readonly seen: [string, string, string][] = []

    private note(method: string, ctx: { caller?: PolicyCaller }): void {
      const session = ctx.caller?.session
      if (session === undefined || session === null) throw new Error('no caller')
      this.seen.push([method, session.sessionId, session.cwd])
    }

    preCommand(ctx: CommandContext): Action | null {
      if (ctx.command === 'cat') this.note('preCommand', ctx)
      return null
    }

    preVfs(ctx: VfsContext): Action | null {
      if (ctx.path.virtual === '/data/owner.txt') this.note('preVfs', ctx)
      return null
    }
  }

  it('sees who makes the call', async () => {
    const seer = new SeesCaller()
    const ws = executableWorkspace(undefined, [seer])
    try {
      await ws.vfs.write('/data/owner.txt', 'core\n')
      seer.seen.length = 0
      ws.createSession('agent')
      await ws.shell('cd /data', { sessionId: 'agent' })
      await ws.shell('cat /data/owner.txt', { sessionId: 'agent' })
      await new Session(ws, 'agent').vfs.read('/data/owner.txt')
      expect(seer.seen).toEqual([
        ['preCommand', 'agent', '/data'],
        ['preVfs', 'agent', '/data'],
        ['preVfs', 'agent', '/data'],
        ['preVfs', 'agent', '/data'],
      ])
      await ws.explain('cat /data/owner.txt', 'agent')
      expect(seer.seen.at(-1)).toEqual(['preCommand', 'agent', '/data'])
    } finally {
      await ws.close()
    }
  })

  class TouchesCaller implements Policy {
    readonly refused: string[] = []
    keys: string[] = []

    preCommand(ctx: CommandContext): Action | null {
      if (ctx.command !== 'cat') return null
      const session = ctx.caller?.session
      if (session === undefined || session === null) throw new Error('no caller')
      try {
        ;(session as { cwd: string }).cwd = '/'
      } catch (err) {
        if (err instanceof TypeError) this.refused.push('cwd')
      }
      this.keys = Object.keys(ctx.caller ?? {})
      return null
    }
  }

  it('cannot change the session through its caller', async () => {
    const toucher = new TouchesCaller()
    const ws = executableWorkspace(undefined, [toucher])
    try {
      await ws.vfs.write('/data/owner.txt', 'core\n')
      ws.createSession('agent')
      await ws.shell('cd /data', { sessionId: 'agent' })
      await ws.shell('cat /data/owner.txt', { sessionId: 'agent' })
      expect(toucher.refused).toEqual(['cwd'])
      expect(toucher.keys).toEqual(['session', 'account'])
      expect((await ws.shell('pwd', { sessionId: 'agent' })).stdoutText).toBe('/data\n')
    } finally {
      await ws.close()
    }
  })

  class SeeLine implements Policy {
    readonly seen: ExecuteResultContext[] = []

    postExecute(ctx: ExecuteResultContext): Action | null {
      this.seen.push(ctx)
      return null
    }
  }

  it('postExecute sees the line, its output and each result', async () => {
    // A function hands back its last command's node, and grep's status
    // settles as its output drains: each node keeps its read and status.
    const spy = new SeeLine()
    const ws = executableWorkspace(undefined, [spy])
    try {
      await ws.shell('cd /data; echo hi | cat; false')
      const ctx = spy.seen.at(-1)
      expect(ctx?.line).toBe('cd /data; echo hi | cat; false')
      expect(ctx?.commands.map((c) => c.command)).toEqual(['cd', 'echo', 'cat', 'false'])
      expect(new TextDecoder().decode(ctx?.output)).toBe('hi\n')
      expect(ctx?.exitCode).toBe(1)
      expect(ctx?.session?.cwd()).toBe('/data')
      const ran = leaves(ctx?.results ?? {})
      expect(ran.map(([name]) => name.split(' ')[0])).toEqual(['cd', 'echo', 'cat', 'false'])
      expect(ran.at(-1)?.[1]).toBe(1)
      await ws.shell('echo hit > /data/x')
      await ws.shell('f() { cat /data/x; }; f')
      expect(recordPaths(spy.seen.at(-1)?.results ?? {})).toContain('/data/x')
      await ws.shell('grep hit /data/x; true')
      const [grep] = (spy.seen.at(-1)?.results.children ?? []) as Record<string, unknown>[]
      expect(grep?.exitCode).toBe(0)
      const records = (grep?.records ?? []) as Record<string, unknown>[]
      expect(records.map((r) => r.path)).toEqual(['/data/x'])
    } finally {
      await ws.close()
    }
  })

  it('postExecute sees the stderr bc writes as its output drains', async () => {
    // bc reports a runtime error and goes on, so the line exits 0 and
    // only bc's node says the division failed.
    const spy = new SeeLine()
    const ws = executableWorkspace(undefined, [spy])
    try {
      const run = await ws.shell("printf '1/0\\n2\\n' | bc")
      expect(run.stdoutText).toBe('2\n')
      expect(run.exitCode).toBe(0)
      const [, bc] = (spy.seen.at(-1)?.results.children ?? []) as Record<string, unknown>[]
      expect(bc?.command).toBe('bc')
      expect(bc?.exitCode).toBe(0)
      expect(bc?.stderr).toBe('Runtime error (func=(main), adr=3): Divide by zero\n')
    } finally {
      await ws.close()
    }
  })

  class SeeRoute implements Policy {
    readonly seen: [string, string, string | undefined][][] = []

    preExecute(ctx: RouteContext): Action | null {
      this.seen.push(ctx.commands.map((c) => [c.command, c.cwd, c.session?.cwd()]))
      return null
    }
  }

  it('preExecute shows a nested command in the session it runs in', async () => {
    // eval's line runs after its own cd: the command in it stands in
    // /data, while eval itself stands where the line was typed.
    const spy = new SeeRoute()
    const ws = executableWorkspace(undefined, [spy])
    try {
      await ws.shell("eval 'cd /data; cat x'")
      expect(spy.seen.at(-1)).toEqual([
        ['eval', '/', '/'],
        ['cd', '/', '/'],
        ['cat', '/data', '/data'],
      ])
    } finally {
      await ws.close()
    }
  })

  it('a route policy reads the session as data', async () => {
    const seen: Record<string, unknown>[] = []
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        routePolicy: (ctx: RouteContext) => {
          seen.push(scriptContext(ctx))
          return null
        },
      },
    )
    try {
      await ws.shell('cd /data; export TEAM=core')
      await ws.shell('echo hi')
      const payload = seen.at(-1) as { cwd: string; env: Record<string, string> }
      expect(payload.cwd).toBe('/data')
      expect(payload.env.TEAM).toBe('core')
      expect(seen.at(-1)?.mounts).toContain('/data')
    } finally {
      await ws.close()
    }
  })

  it("preExecute reads a command's own prefix as preCommand will", async () => {
    // GPU=1 is the environment of echo alone: cat beside it and the
    // line's session never hold it.
    const spy = new SeePrefix()
    const seen: Record<string, unknown>[] = []
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [spy],
        routePolicy: (ctx: RouteContext) => {
          seen.push(scriptContext(ctx))
          return null
        },
      },
    )
    try {
      await ws.shell("GPU=1 MODEL='a b' echo hi | cat")
      expect(spy.routed).toEqual([
        ['echo', '1'],
        ['cat', null],
      ])
      expect([...spy.commanded].sort()).toEqual([...spy.routed].sort())
      const payload = seen.at(-1) as {
        commands: { env: Record<string, string> }[]
        env: Record<string, string>
      }
      const [echo, cat] = payload.commands
      expect([echo?.env.GPU, echo?.env.MODEL]).toEqual(['1', 'a b'])
      expect(cat?.env).not.toHaveProperty('GPU')
      expect(payload.env).not.toHaveProperty('GPU')
    } finally {
      await ws.close()
    }
  })

  it("env's command is read in the environment env gives it", async () => {
    const spy = new SeePrefix()
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE, policies: [spy] })
    try {
      await ws.shell('GPU=1 env -u GPU echo a; env GPU=2 echo b; GPU=3 env -i echo c')
      expect(spy.routed).toEqual([
        ['env', '1'],
        ['echo', null],
        ['env', null],
        ['echo', '2'],
        ['env', '3'],
        ['echo', null],
      ])
      const key = (pair: [string, string | null]): string => JSON.stringify(pair)
      expect(spy.commanded.map(key).sort()).toEqual(spy.routed.map(key).sort())
    } finally {
      await ws.close()
    }
  })

  it('env -i brings no startup variable back', async () => {
    const spy = new SeePrefix('PWD')
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE, policies: [spy] })
    try {
      await ws.shell('env -i echo c')
      expect(spy.routed).toEqual([
        ['env', '/'],
        ['echo', null],
      ])
      const key = (pair: [string, string | null]): string => JSON.stringify(pair)
      expect(spy.commanded.map(key).sort()).toEqual(spy.routed.map(key).sort())
    } finally {
      await ws.close()
    }
  })

  it("a nested shell's line is read in a new shell", async () => {
    const pwd = new SeePrefix('PWD')
    const gpu = new SeePrefix()
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [pwd, gpu] },
    )
    try {
      await ws.shell("env -i bash -c 'echo a'")
      expect(pwd.routed).toEqual([
        ['env', '/'],
        ['bash', null],
        ['echo', '/'],
      ])
      await ws.shell('GPU=1')
      await ws.shell("bash -c 'echo b'")
      expect(gpu.routed.slice(-2)).toEqual([
        ['bash', '1'],
        ['echo', null],
      ])
      const key = (pair: [string, string | null]): string => JSON.stringify(pair)
      for (const spy of [pwd, gpu]) {
        expect(spy.commanded.map(key).sort()).toEqual(spy.routed.map(key).sort())
      }
    } finally {
      await ws.close()
    }
  })

  it('a prefix leaves a readonly name and the next command alone', async () => {
    const spy = new SeePrefix()
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE, policies: [spy] })
    try {
      await ws.shell('readonly GPU=0')
      await ws.shell('GPU=1 cd /data; echo $GPU')
      expect(spy.routed.slice(-2)).toEqual([
        ['cd', '0'],
        ['echo', '0'],
      ])
      expect(spy.commanded.slice(-2)).toEqual(spy.routed.slice(-2))
    } finally {
      await ws.close()
    }
  })
})

it.each(['preCommand', 'postCommand', 'preExecute', 'postExecute', 'preVfs', 'postVfs'] as const)(
  'composition stops before an invalid later action at %s',
  async (method) => {
    const policy: Policy = {
      [method]: () => [{ kind: 'deny', reason: 'first refusal' }, 'invalid later action'],
    }
    const policies = new Policies([policy])
    const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
    const answers = await policies.answers(method, ctx, false)
    expect(answers).toHaveLength(1)
    expect(answers[0]?.reason).toBe('first refusal')
    await expect(policies.answers(method, ctx, true)).rejects.toThrow(' returned string; ')
  },
)

it('composition keeps registration snapshot during suspension', async () => {
  let enter: () => void = () => {
    throw new Error('enter not initialized')
  }
  let release: () => void = () => {
    throw new Error('release not initialized')
  }
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const policies = new Policies([
    {
      async preCommand() {
        enter()
        await released
        return null
      },
    },
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  const running = policies.preCommand(ctx)
  await entered
  policies.add({ preCommand: () => ({ kind: 'deny', reason: 'added during suspension' }) })
  release()
  expect(await running).toBeNull()
  expect(await policies.preCommand(ctx)).toMatchObject({
    kind: 'deny',
    reason: 'added during suspension',
  })
})

it('composition does not inspect unreachable action fields', async () => {
  let reads = 0
  const later: Ask = {
    reason: 'later ask',
    get kind(): 'ask' {
      reads += 1
      throw new Error('unreachable getter')
    },
  }
  const policies = new Policies([
    {
      preCommand: () => [{ kind: 'deny', reason: 'first refusal' }, later],
    },
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toMatchObject({ kind: 'deny' })
  expect(reads).toBe(0)
  await expect(policies.answers('preCommand', ctx)).rejects.toThrow('unreachable getter')
  expect(reads).toBe(1)
})

it('standalone composition keeps first agreed route and ask precedence', () => {
  const first: Route = { kind: 'route', machine: 'node', reason: 'first placement' }
  const same: Route = { kind: 'route', machine: 'node', reason: 'second placement' }
  const other: Route = { kind: 'route', machine: 'python', reason: 'other placement' }
  const question: Ask = { kind: 'ask', reason: 'review' }
  const decision: Deny = { kind: 'deny', reason: 'refused' }
  expect(agreed([first])).toBe(first)
  expect(settled([first])).toBe(first)
  expect(settled([question, decision, first, other])).toBe(decision)
  expect(agreed([first, same])).toBe(first)
  expect(settled([first, same])).toBe(first)
  expect(agreed([first, other])).toMatchObject({ kind: 'deny' })
  expect(settled([first, other])).toMatchObject({ kind: 'deny' })
  expect(settled([first, question, other])).toBe(question)
  expect(agreed([])).toBeNull()
  expect(settled([])).toBeNull()
})

it('composition reads hook getters only when Rust requests their policy', async () => {
  let reads = 0
  const later: Policy = {
    get preCommand(): NonNullable<Policy['preCommand']> {
      reads += 1
      throw new Error('unreachable hook getter')
    },
  }
  const policies = new Policies([
    { preCommand: () => ({ kind: 'deny', reason: 'first refusal' }) },
    later,
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  const close = vi.spyOn(Composition.prototype, 'close')
  try {
    expect(await policies.preCommand(ctx)).toMatchObject({ reason: 'first refusal' })
    expect(reads).toBe(0)
    expect(close).toHaveBeenCalledTimes(1)
    await expect(policies.answers('preCommand', ctx)).rejects.toThrow('unreachable hook getter')
    expect(reads).toBe(1)
    expect(close).toHaveBeenCalledTimes(2)
  } finally {
    close.mockRestore()
  }
})

it('composition leaves singleton ask rules unread', async () => {
  const question: Ask = {
    kind: 'ask',
    reason: 'review',
    policy: 'First',
    get rules(): CommandRule[] {
      throw new Error('singleton rules read')
    },
  }
  const policies = new Policies([{ preCommand: () => question }])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toBe(question)
  expect(settled([question])).toBe(question)
})

it('composition merges ask rules from their current values', async () => {
  const rules: CommandRule[] = [{ reason: 'first', commands: ['rm'] }]
  const question: Ask = { kind: 'ask', reason: 'one', policy: 'First', rules }
  const policies = new Policies([
    { preCommand: () => question },
    {
      preCommand() {
        rules.push({ reason: 'added', commands: ['cp'] })
        return { kind: 'ask', reason: 'two', rules: [{ reason: 'second', commands: ['mv'] }] }
      },
    },
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toMatchObject({
    rules: [
      { reason: 'first', commands: ['rm'] },
      { reason: 'added', commands: ['cp'] },
      { reason: 'second', commands: ['mv'] },
    ],
  })
})

it('composition reconciles routes after later callbacks mutate them', async () => {
  const first: Route = { kind: 'route', machine: 'node', policy: 'First' }
  const policies = new Policies([
    { preExecute: () => first },
    {
      preExecute() {
        first.machine = 'ssh'
        return { kind: 'route', machine: 'node', policy: 'Second' }
      },
    },
  ])
  const ctx: RouteContext = { line: 'true', commands: [], sessionId: '' }
  const [answer] = await policies.preExecute(ctx)
  expect(answer).toMatchObject({ kind: 'deny' })
})

it('pure settlement does not read route values after a question', () => {
  const question: Ask = { kind: 'ask', reason: 'review' }
  const route: Route = {
    kind: 'route',
    get machine(): string {
      throw new Error('suppressed route read')
    },
  }
  expect(settled([question, route])).toBe(question)
})

it('composition keeps the ask copy made before a later mutation', async () => {
  const rules: CommandRule[] = [{ reason: 'first', commands: ['rm'] }]
  const first: Ask = { kind: 'ask', reason: 'one', policy: 'First', rules }
  const policies = new Policies([
    { preCommand: () => first },
    {
      preCommand: () => ({
        kind: 'ask',
        reason: 'two',
        rules: [{ reason: 'second', commands: ['mv'] }],
      }),
    },
    {
      preCommand() {
        rules.push({ reason: 'late', commands: ['cp'] })
        return null
      },
    },
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toMatchObject({
    rules: [
      { reason: 'first', commands: ['rm'] },
      { reason: 'second', commands: ['mv'] },
    ],
  })
})

it('composition answers leave route values unread', async () => {
  const route: Route = {
    kind: 'route',
    policy: 'Named',
    get machine(): string {
      throw new Error('answers route read')
    },
  }
  const policies = new Policies([{ preExecute: () => route }])
  const ctx: RouteContext = { line: 'true', commands: [], sessionId: '' }
  const answers = await policies.answers('preExecute', ctx)
  expect(answers).toHaveLength(1)
  expect(answers[0]).toBe(route)
})

it('composition compares current nested rules at each ask merge', async () => {
  const rule: CommandRule = { reason: 'same', commands: ['rm'] }
  const policies = new Policies([
    { preCommand: () => ({ kind: 'ask', reason: 'one', rules: [rule] }) },
    {
      preCommand: () => ({
        kind: 'ask',
        reason: 'two',
        rules: [{ reason: 'second', commands: ['mv'] }],
      }),
    },
    {
      preCommand() {
        rule.commands = ['cp']
        return { kind: 'ask', reason: 'three', rules: [{ reason: 'same', commands: ['cp'] }] }
      },
    },
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toMatchObject({
    rules: [
      { reason: 'same', commands: ['cp'] },
      { reason: 'second', commands: ['mv'] },
    ],
  })
})

it('pure route agreement leaves diagnostic policy names unread', () => {
  const route: Route = {
    kind: 'route',
    machine: 'node',
    get policy(): string {
      throw new Error('unused policy name')
    },
  }
  expect(agreed([route])).toBe(route)
  expect(settled([route])).toBe(route)
})

it('pure settlement reads a winning denial kind once', () => {
  let reads = 0
  const decision: Deny = {
    reason: 'refused',
    get kind(): 'deny' {
      reads += 1
      if (reads > 1) throw new Error('repeated kind read')
      return 'deny'
    },
  }
  expect(settled([decision])).toBe(decision)
  expect(reads).toBe(1)
})

it('pure agreement leaves route kinds unread', () => {
  const route: Route = {
    machine: 'node',
    get kind(): 'route' {
      throw new Error('unused route kind')
    },
  }
  expect(agreed([route])).toBe(route)
})

it('composition reads the original next ask rules after naming its copy', async () => {
  let reads = 0
  const next: Ask = {
    kind: 'ask',
    reason: 'second',
    get rules(): CommandRule[] {
      reads += 1
      return [{ reason: reads === 1 ? 'copied' : 'original', commands: ['cp'] }]
    },
  }
  const policies = new Policies([
    { preCommand: () => ({ kind: 'ask', reason: 'first', rules: [{ reason: 'first' }] }) },
    { preCommand: () => next },
  ])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toMatchObject({
    rules: [{ reason: 'first' }, { reason: 'original', commands: ['cp'] }],
  })
  expect(reads).toBe(2)
})

it('composition merges many asks without recounting prior rules', async () => {
  const rules: CommandRule[] = Array.from({ length: 362 }, (_, index) => ({
    reason: `rule ${String(index)}`,
  }))
  const questions: Ask[] = rules.map((rule) => ({ kind: 'ask', reason: 'review', rules: [rule] }))
  const policies = new Policies([{ preCommand: () => questions }])
  const ctx: CommandContext = { command: 'true', argv: [], cwd: '/', paths: [] }
  expect(await policies.preCommand(ctx)).toMatchObject({ rules })
})

class RouteOnPython implements Policy {
  preExecute(ctx: RouteContext): Action | null {
    return ctx.line.startsWith('python3') ? { kind: 'route', machine: 'beta' } : null
  }
}

class CapOnSeq implements Policy {
  postExecute(ctx: ExecuteResultContext): Action | null {
    return ctx.line.startsWith('seq') ? new Limit({ maxLines: 2 }) : null
  }
}

class SyncDeny implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command === 'rm') return { kind: 'deny', reason: 'sync no' }
    return null
  }
}

function routed(line: string): RouteContext {
  return { line, commands: [], sessionId: '' }
}

function ran(line: string): ExecuteResultContext {
  return {
    line,
    commands: [],
    sessionId: '',
    producer: { command: line, prefixes: [], declared: null },
    exitCode: 0,
    output: new Uint8Array(),
    stderr: new Uint8Array(),
    results: {},
  }
}

// A check that follows a quiet one asks the policies in the order mirage-rs
// left and replays their answers to it, so it settles as a chain that never
// saw the quiet check.
describe('a check after a quiet one', () => {
  const cases: [
    string,
    () => Policy[],
    (policies: Policies) => Promise<unknown>,
    (policies: Policies) => Promise<unknown>,
  ][] = [
    [
      'asks merge',
      () => [new AskRm(), new AskRm()],
      (p) => p.preCommand(ctx('ls')),
      (p) => p.preCommand(ctx('rm')),
    ],
    [
      'a deny outranks an ask',
      () => [new AskRm(), new DenyRm()],
      (p) => p.preCommand(ctx('ls')),
      (p) => p.preCommand(ctx('rm')),
    ],
    [
      'a silent policy is passed over',
      () => [silent, new SyncDeny(), new AskRm()],
      (p) => p.preCommand(ctx('ls')),
      (p) => p.preCommand(ctx('rm')),
    ],
    [
      'routes agree',
      () => [new RouteOnPython(), new RouteOnPython()],
      (p) => p.preExecute(routed('ls')),
      (p) => p.preExecute(routed('python3 x')),
    ],
    [
      'limits merge',
      () => [new CapOnSeq(), new CapOnSeq()],
      (p) => p.postExecute(ran('ls')),
      (p) => p.postExecute(ran('seq 9')),
    ],
  ]
  it.each(cases)('settles like a fresh chain: %s', async (_name, chain, quiet, loud) => {
    const warmed = new Policies(chain())
    await quiet(warmed)
    expect(await loud(warmed)).toEqual(await loud(new Policies(chain())))
  })
})

it('a repeated quiet check opens no composition', async () => {
  const close = vi.spyOn(Composition.prototype, 'close')
  try {
    const policies = new Policies([new DenyRm(), new AskRm()])
    for (let i = 0; i < 3; i++) expect(await policies.preCommand(ctx('ls'))).toBeNull()
    expect(close).toHaveBeenCalledTimes(1)
    expect(await policies.preCommand(ctx('rm'))).toMatchObject({ kind: 'deny' })
    expect(close).toHaveBeenCalledTimes(2)
  } finally {
    close.mockRestore()
  }
})

it('a replayed check runs each policy once', async () => {
  const calls: string[] = []
  const note: Policy = {
    preCommand: (seen: CommandContext) => {
      calls.push(seen.command)
      return null
    },
  }
  const policies = new Policies([note, new DenyRm(), note])
  expect(await policies.preCommand(ctx('ls'))).toBeNull()
  expect(await policies.preCommand(ctx('rm'))).toMatchObject({ kind: 'deny' })
  expect(calls).toEqual(['ls', 'ls', 'rm'])
})

it('a policy added after a quiet check is asked', async () => {
  const policies = new Policies([silent, new AskRm()])
  expect(await policies.preCommand(ctx('weird'))).toBeNull()
  policies.add(new DenyWeird())
  expect(await policies.preCommand(ctx('weird'))).toMatchObject({ kind: 'deny', reason: 'nope' })
})

it('a quiet preNetwork passes the same policies again', async () => {
  class Open implements Policy {
    preNetwork(): Action | null {
      return null
    }
  }
  const policies = new Policies([new Open(), silent, new Open()])
  const seen = { host: 'example.com', address: '192.0.2.1', port: 443 }
  const first: Policy[] = []
  const second: Policy[] = []
  expect(await policies.preNetwork(seen, first)).toEqual([null, null])
  expect(await policies.preNetwork(seen, second)).toEqual([null, null])
  expect(first.map((policy) => policy.constructor.name)).toEqual([
    'Object',
    'MountModePolicy',
    'Open',
    'Open',
  ])
  expect(second).toEqual(first)
})

it('a cancelled check after a quiet one keeps who passed', async () => {
  let hold = false
  let entered = (): void => undefined
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  class Open implements Policy {
    preNetwork(): Action | null {
      return null
    }
  }
  class Wait implements Policy {
    async preNetwork(): Promise<Action | null> {
      if (hold) {
        entered()
        await new Promise(() => undefined)
      }
      return null
    }
  }
  const policies = new Policies([new Open(), new Wait()])
  const seen = { host: 'example.com', address: '192.0.2.1', port: 443 }
  expect(await policies.preNetwork(seen, [])).toEqual([null, null])
  hold = true
  const passed: Policy[] = []
  const controller = new AbortController()
  const evaluation = new EvaluationContext(new SessionState({ sessionId: 's' }))
  evaluation.frame.abortSignal = controller.signal
  const running = setCurrentEvaluation(evaluation, () => policies.preNetwork(seen, passed))
  void running.catch(() => undefined)
  await reached
  controller.abort()
  await expect(running).rejects.toMatchObject({ name: 'AbortError' })
  expect(passed.map((policy) => policy.constructor.name)).toEqual(['MountModePolicy', 'Open'])
})

it('a check among some policies leaves no order', async () => {
  class Closing implements Policy {
    postNetwork(): null {
      return null
    }
  }
  const first = new Closing()
  const second = new Closing()
  const policies = new Policies([first, second])
  const seen = {
    host: 'example.com',
    address: '192.0.2.1',
    port: 443,
    bytesSent: 0,
    bytesReceived: 0,
    seconds: 0,
    ended: 'closed' as const,
  }
  const close = vi.spyOn(Composition.prototype, 'close')
  try {
    for (const among of [[first], [second], [first], [first, second]])
      await policies.postNetwork(seen, among)
    expect(close).toHaveBeenCalledTimes(4)
  } finally {
    close.mockRestore()
  }
})

function tree(): RAMVFS {
  const vfs = new RAMVFS()
  vfs.store.dirs.add('/tree')
  for (let i = 0; i < 10; i++)
    vfs.store.files.set(`/tree/f${String(i)}.txt`, new TextEncoder().encode('needle\n'))
  return vfs
}

function withA(): RAMVFS {
  const vfs = new RAMVFS()
  vfs.store.files.set('/a', new TextEncoder().encode('a\n'))
  vfs.store.files.set('/b', new TextEncoder().encode('b\n'))
  return vfs
}

const NO_READ_OF_A = `
def pre_vfs(ctx):
    if not ctx['write'] and ctx['path'] == '/m/a':
        return {'kind': 'deny', 'reason': 'guarded'}
`

describe('preVfsGate asks per session', () => {
  it('preVfsGate fast path skips evaluate and caches Files per session', async () => {
    const ws = new Workspace({ '/m': tree() }, { mode: MountMode.WRITE })
    const evalSpy = vi.spyOn(Policies.prototype, 'preVfs')
    const filesSpy = vi.spyOn(Files.prototype, 'forSession')
    try {
      const entries = await ws.vfs.readdir('/m/tree')
      expect(entries).toHaveLength(10)
      for (let i = 0; i < 10; i++) await ws.vfs.read(`/m/tree/f${String(i)}.txt`)
      expect(evalSpy).not.toHaveBeenCalled()
      expect(filesSpy).not.toHaveBeenCalled()
      const res = await ws.shell('grep -r needle /m/tree')
      expect(res.exitCode).toBe(0)
      expect(evalSpy).not.toHaveBeenCalled()
      expect(filesSpy.mock.calls.length).toBeLessThanOrEqual(1)
      filesSpy.mockClear()
      const res2 = await ws.shell('grep -r needle /m/tree')
      expect(res2.exitCode).toBe(0)
      expect(evalSpy).not.toHaveBeenCalled()
      expect(filesSpy).not.toHaveBeenCalled()
    } finally {
      evalSpy.mockRestore()
      filesSpy.mockRestore()
      await ws.close()
    }
    const passes: Policy = { preVfs: () => null }
    const ws2 = new Workspace({ '/m': tree() }, { mode: MountMode.WRITE, policies: [passes] })
    const evalSpy2 = vi.spyOn(Policies.prototype, 'preVfs')
    const filesSpy2 = vi.spyOn(Files.prototype, 'forSession')
    try {
      const res = await ws2.shell('grep -r needle /m/tree')
      expect(res.exitCode).toBe(0)
      expect(evalSpy2).toHaveBeenCalled()
      expect(filesSpy2.mock.calls.length).toBeLessThanOrEqual(1)
    } finally {
      evalSpy2.mockRestore()
      filesSpy2.mockRestore()
      await ws2.close()
    }
  })

  it('refuses a write on a read-only mount when no policy wants preVfs', async () => {
    const policies = new Policies()
    expect(await policies.wantsFor('preVfs', '')).toBe(false)
    await expect(
      preVfsGate(policies, callOf('write'), path('/data/x'), true, '/data/', '', undefined, {
        mode: MountMode.READ,
      }),
    ).rejects.toMatchObject({ code: 'EROFS' })
    await preVfsGate(policies, callOf('write'), path('/data/x'), true, '/data/')
    const vfs = withA()
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.READ })
    try {
      expect(await ws.policies.wantsFor('preVfs', '')).toBe(false)
      const echoed = await ws.shell('echo x > /m/new')
      expect(echoed.exitCode).toBe(1)
      expect(echoed.stderrText).toContain('Read-only file system')
      const removed = await ws.shell('rm /m/a')
      expect(removed.exitCode).toBe(1)
      expect(removed.stderrText).toContain('Read-only file system')
      expect([...vfs.store.files.keys()].sort()).toEqual(['/a', '/b'])
    } finally {
      await ws.close()
    }
  })

  it('judges a policy added after the first op', async () => {
    const policies = new Policies()
    await preVfsGate(policies, callOf('read'), path('/data/x'), false, '')
    policies.add(new DenyReadOps())
    await expect(preVfsGate(policies, callOf('read'), path('/data/x'), false, '')).rejects.toThrow(
      PolicyDenied,
    )
    const ws = new Workspace({ '/m': withA() }, { mode: MountMode.WRITE })
    try {
      expect((await ws.shell('cat /m/a')).exitCode).toBe(0)
      ws.policies.add({
        preVfs: (ctx: VfsContext): Action | null =>
          ctx.path.virtual === '/m/a' && !ctx.write
            ? { kind: 'deny', reason: 'policy says no' }
            : null,
      })
      const ran = await ws.shell('cat /m/a')
      expect([ran.exitCode, ran.stderrText]).toEqual([1, 'cat: /m/a: Permission denied\n'])
      expect((await ws.shell('cat /m/b')).stdoutText).toBe('b\n')
      await expect(ws.vfs.read('/m/a')).rejects.toThrow(PolicyDenied)
    } finally {
      await ws.close()
    }
  })

  it('judges a session whose program came after the first op', async () => {
    const ws = new Workspace(
      { '/m': withA() },
      {
        mode: MountMode.WRITE,
        profiles: {
          guard: {
            policy: {
              preVfs: [{ script: new ScriptSource(NO_READ_OF_A, 'python'), runtime: 'monty' }],
            },
          },
        } as never,
      },
    )
    try {
      expect((await ws.shell('cat /m/a')).exitCode).toBe(0)
      expect(new TextDecoder().decode(await ws.vfs.read('/m/a'))).toBe('a\n')
      ws.createSession('s', { profile: 'guard' })
      expect(await ws.policies.wantsFor('preVfs', 's')).toBe(true)
      expect(await ws.policies.wantsFor('preVfs', '')).toBe(false)
      const ran = await ws.shell('cat /m/a', { sessionId: 's' })
      expect([ran.exitCode, ran.stderrText]).toEqual([1, 'cat: /m/a: Permission denied\n'])
      await expect(ws.vfs.read('/m/a', {}, 's')).rejects.toThrow(PolicyDenied)
      expect((await ws.shell('cat /m/a')).stdoutText).toBe('a\n')
      expect(new TextDecoder().decode(await ws.vfs.read('/m/a'))).toBe('a\n')
    } finally {
      await ws.close()
    }
  }, 120000)

  it("refuses a deciding policy's write where no policy wants preVfs", async () => {
    const vfs = withA()
    const errors: (string | undefined)[] = []
    const writer: Policy = {
      async preCommand(ctx: CommandContext): Promise<null> {
        if (ctx.command === 'cat' && ctx.vfs !== undefined) {
          await ctx.vfs.write('/m/stamp', 'x').catch((err: unknown) => {
            errors.push((err as { code?: string }).code)
          })
        }
        return null
      },
    }
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE, policies: [writer] })
    try {
      expect(await ws.policies.wantsFor('preVfs', '')).toBe(false)
      for (let i = 0; i < 2; i++) {
        const ran = await ws.shell('cat /m/a')
        expect([ran.exitCode, ran.stdoutText]).toEqual([0, 'a\n'])
      }
      expect(errors).toEqual(['EROFS', 'EROFS'])
      expect([...vfs.store.files.keys()].sort()).toEqual(['/a', '/b'])
      ws.createSession('s')
      const read = await new Session(ws, 's').explain.vfs.read('/m/a')
      expect([read.outcome, read.error, read.answers]).toEqual([Outcome.ALLOW, '', []])
      const wrote = await new Session(ws, 's').explain.vfs.write('/m/new', 'x')
      expect([wrote.outcome, wrote.error]).toEqual([Outcome.ALLOW, ''])
      expect([...vfs.store.files.keys()].sort()).toEqual(['/a', '/b'])
    } finally {
      await ws.close()
    }
  })

  // The built-ins and a policy saying which commands it judges watch only
  // theirs; one judging per session watches only its sessions'; any other
  // policy judging commands watches every command.
  it('watchesCommand asks each policy that judges commands', async () => {
    const plain = new Policies([], new MountRootPolicy(new MountRegistry({}, MountMode.WRITE, {})))
    expect(await plain.watchesCommand('rm', '')).toBe(true)
    expect(await plain.watchesCommand('[', '')).toBe(false)
    const scoped = new Policies([new OnlyRm(), new CommandsForSomeSessions()])
    expect(await scoped.watchesCommand('rm', 'b')).toBe(true)
    expect(await scoped.watchesCommand('[', 'b')).toBe(false)
    expect(await scoped.watchesCommand('[', 'a')).toBe(true)
    expect(await new Policies([new DenyRm()]).watchesCommand('[', '')).toBe(true)
    expect(await new Policies([new AskOnOps()]).watchesCommand('[', '')).toBe(false)
  })

  it('watchesCommand counts a subclass judging commands anew until it says otherwise', async () => {
    // A watchesCommand speaks only for the preCommand written beside it, not
    // for one a subclass overrides, even one held on each instance.
    const deny = (ctx: CommandContext): Action | null =>
      ctx.command === '[' ? { kind: 'deny', reason: 'no' } : null
    class StricterRoot extends MountRootPolicy {
      override preCommand(ctx: CommandContext): Action | null {
        return deny(ctx)
      }
    }
    class StricterRootSayingSo extends MountRootPolicy {
      override preCommand(ctx: CommandContext): Action | null {
        return deny(ctx)
      }
      override watchesCommand(command: string): boolean {
        return command === '['
      }
    }
    class FieldWatcher implements Policy, CommandScopedMixin {
      readonly [COMMAND_SCOPED] = true as const
      watchesCommand = (command: string): boolean => command === 'rm'
      preCommand(ctx: CommandContext): Action | null {
        return ctx.command === 'rm' ? { kind: 'deny', reason: 'no' } : null
      }
    }
    class StricterFieldWatcher extends FieldWatcher {
      override preCommand(ctx: CommandContext): Action | null {
        return deny(ctx)
      }
    }
    const registry = new MountRegistry({}, MountMode.WRITE, {})
    const stricter = new Policies([new StricterRoot(registry)])
    expect(await stricter.watchesCommand('[', '')).toBe(true)
    const saying = new Policies([new StricterRootSayingSo(registry)])
    expect(await saying.watchesCommand('[', '')).toBe(true)
    expect(await saying.watchesCommand('rm', '')).toBe(false)
    expect(await new Policies([new StricterFieldWatcher()]).watchesCommand('[', '')).toBe(true)
  })
})
