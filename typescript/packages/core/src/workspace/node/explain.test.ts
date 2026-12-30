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

import { open, ws, judged, LineBox, commands } from '../../../tests/fixtures/judged_lines.ts'
import { afterEach, describe, expect, it } from 'vitest'
import type { Action, CommandContext, Policy } from '../../policy/index.ts'
import { Outcome, Scope } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Session, Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()

afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

describe('explain', () => {
  it('answers each verb and names the rule', async () => {
    const w = await ws()
    const [allowed] = await judged(w, 'cat /data/a.txt', 's')
    expect(allowed?.outcome).toBe(Outcome.ALLOW)
    expect(allowed?.exitCode).toBe(0)
    expect(allowed?.rule).toBeNull()

    const [denied] = await judged(w, 'rm /data/prod/x.txt', 's')
    expect(denied?.outcome).toBe(Outcome.DENY)
    expect(denied?.reason).toBe('production data is protected')
    expect(denied?.source).toBe('top')
    expect(denied?.matchedPath).toBe('/data/prod/x.txt')

    const [asked] = await judged(w, 'git push origin main', 's')
    expect(asked?.outcome).toBe(Outcome.ASK)
    expect(asked?.reason).toBe('pushes need sign-off')
  })

  it('reports a word the tree names nothing for as a deny at 126', async () => {
    // The root's own decision speaks for a word the tree names nothing
    // for: a DENY refused in bash's words like any other.
    const w = await ws()
    const [missing] = await judged(w, 'gerp x', 's')
    expect(missing?.outcome).toBe(Outcome.DENY)
    expect(missing?.rule?.at).toBe('/*')
    expect(missing?.source).toBe('top')
    expect(missing?.exitCode).toBe(126)
    expect(missing?.stderr).toBe('gerp: Permission denied\n')
  })

  it.each(['timeout 5 sort /data/a.txt', 'eval sort /data/a.txt'])(
    'refuses a word the tree closes where it runs: %s',
    async (line) => {
      // A builtin that runs a word hands it to the gate, which refuses it
      // there, and the dry run says what the run says.
      const profile = SessionProfile({ commands: { '*': 'deny', timeout: 'allow', eval: 'allow' } })
      const w = new Workspace(
        { '/data': new RAMVFS() },
        { mode: MountMode.WRITE, profiles: { r: profile } },
      )
      open.push(w)
      await w.vfs.write('/data/a.txt', 'a\n')
      w.createSession('s', { profile: 'r' })
      const ran = await w.shell(line, { sessionId: 's' })
      const missing = (await judged(w, line, 's')).at(-1)
      const said = 'sort: Permission denied\n'
      expect([ran.exitCode, DEC.decode(ran.stderr)]).toEqual([126, said])
      expect([missing?.exitCode, missing?.stderr]).toEqual([126, said])
      expect([missing?.command, missing?.source]).toEqual(['sort', 'top'])
    },
  )

  it('reads every command of a line', async () => {
    const w = await ws()
    const [first, second] = await judged(w, 'cat /data/a.txt && rm /data/prod/x.txt', 's')
    expect([first?.command, first?.outcome]).toEqual(['cat', Outcome.ALLOW])
    expect([second?.command, second?.outcome]).toEqual(['rm', Outcome.DENY])
  })

  it('reads a reserved word alias as a command', async () => {
    const w = await ws()
    await w.shell("shopt -s expand_aliases; alias fi='echo works'", { sessionId: 's' })
    const said = await w.explain('fi', 's')
    expect(said.node.children.map((child) => ('command' in child ? child.command : null))).toEqual([
      'fi',
    ])
  })

  it('says exactly what the run would say', async () => {
    const w = await ws()
    for (const line of ['rm /data/prod/x.txt', 'git push origin main', 'gerp x']) {
      const ran = await w.shell(line, { sessionId: 's' })
      const [said] = await judged(w, line, 's')
      expect(said?.exitCode).toBe(ran.exitCode)
      expect(said?.stderr).toBe(DEC.decode(ran.stderr))
    }
  })

  it('spends nothing', async () => {
    // A dry run of an ask must not put the question to anyone, or the
    // host would field requests for lines nobody typed, and must not
    // spend a grant, or explaining a line would use up its answer.
    const w = await ws()
    for (let i = 0; i < 3; i += 1) await w.explain('git push origin main', 's')
    expect(w.decisions.pending()).toEqual([])
    expect(w.getSession('s').decisions).toEqual([])
    await w.explain('rm /data/prod/x.txt', 's')
    expect((await w.vfs.readdir('/data')).sort()).toEqual([
      '/data/a.txt',
      '/data/prod',
      '/data/secret.txt',
    ])
  })

  it('stops the whole line when a rule denies one command', async () => {
    // The agent composed the line as one intent, so a rule refusing
    // part of it refuses the intent: judging each command as the
    // dispatcher reached it deleted the first file and refused the
    // second.
    const w = await ws()
    const ran = await w.shell('rm /data/a.txt && rm /data/prod/x.txt', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stderr)).toBe("rm: cannot remove '/data/prod/x.txt': Permission denied\n")
    expect(await w.vfs.readdir('/data')).toContain('/data/a.txt')
    const recorded = await w.history({ sessionId: 's' })
    expect(recorded.map((e) => [e.type, e.exit_code])).toEqual([
      ['command', undefined],
      ['result', 1],
    ])
  })

  it('leaves a line alone when the closed root refuses a word', async () => {
    // The closed root refuses a word where it stands, not the line. A typo
    // must not cost an agent the work the line already did.
    const w = await ws()
    const ran = await w.shell('rm /data/a.txt && gerp x', { sessionId: 's' })
    expect(ran.exitCode).toBe(126)
    expect(DEC.decode(ran.stderr)).toBe('gerp: Permission denied\n')
    expect(await w.vfs.readdir('/data')).not.toContain('/data/a.txt')
  })

  it('holds a line with an asked command until it is answered', async () => {
    const w = await ws()
    const line = 'rm /data/a.txt && cat /data/secret.txt'
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(126)
    expect(await w.vfs.readdir('/data')).toContain('/data/a.txt')
    // Exactly one request, from the one pass that judged the line.
    const [pending] = w.decisions.pending()
    expect(w.decisions.pending()).toHaveLength(1)
    await w.decisions.answer(pending?.id ?? '', Outcome.ALLOW, Scope.ONCE)
    // The whole line replays, which is only sound because none of it
    // ran the first time, and the grant is spent exactly once even
    // though two passes now read it.
    const again = await w.shell(line, { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(await w.vfs.readdir('/data')).not.toContain('/data/a.txt')
    expect(w.decisions.pending()).toEqual([])
  })

  it.each([
    ['[[ ! -e /data/secret.txt ]]', '1'],
    ['[[ -e /data/a.txt && -e /data/secret.txt ]]', '0'],
    ['[ ! -e /data/secret.txt ]', '1'],
  ])('runs an asked test once on its one nod: %s', async (test, status) => {
    // Every reader of the line reads a test by the run's own tokens and
    // grammar, a [[ ]] a leaf at a time, so the question the pass asked is
    // the one the gate answers: the line runs once, on one nod.
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.vfs.write('/data/a.txt', 'a\n')
    await w.vfs.write('/data/secret.txt', 's\n')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': { decision: 'ask', reason: 'nod', paths: ['/data/secret.txt'] } },
      }),
    })
    const line = `echo before; ${test}; echo rc=$?`
    const held = await w.shell(line, { sessionId: 's' })
    expect([held.exitCode, DEC.decode(held.stdout)]).toEqual([126, ''])
    const [pending] = w.decisions.pending()
    expect(w.decisions.pending()).toHaveLength(1)
    await w.decisions.answer(pending?.id ?? '', Outcome.ALLOW, Scope.ONCE)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(DEC.decode(ran.stdout)).toBe(`before\nrc=${status}\n`)
    expect(w.decisions.pending()).toEqual([])
  })

  it('moves what later rules read when the line begins with a cd', async () => {
    // The line is judged before it runs, so the pass has to walk a
    // literal `cd` itself or a rule about /data/prod would answer about
    // whatever directory the session happened to be in.
    const w = await ws()
    const ran = await w.shell('cd /data/prod && rm x.txt', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stderr)).toBe("rm: cannot remove 'x.txt': Permission denied\n")
  })

  it('reads a cd the same way the run does', async () => {
    // explain and the pass that decides the line share one walk, so a
    // host asking about a line and the agent typing it cannot be told
    // different things about where the line ends up.
    const w = await ws()
    const line = 'cd /data/prod && rm x.txt'
    const [, removed] = await judged(w, line, 's')
    expect(removed?.outcome).toBe(Outcome.DENY)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(removed?.exitCode).toBe(ran.exitCode)
    expect(removed?.stderr).toBe(DEC.decode(ran.stderr))
  })

  it('holds a line only as far as the text reaches', async () => {
    // The pass reads the text of a line and the gate reads its values,
    // so a path the runtime computes is invisible here and the hold
    // lapses. The ask still fires, at the gate, once the earlier
    // commands have run. Pinned rather than only documented, because
    // the cost lands on the replay: approving this re-runs a line whose
    // first half is already done.
    const w = await ws()
    const ran = await w.shell('S=/data/secret.txt; rm /data/a.txt && cat $S', {
      sessionId: 's',
    })
    expect(ran.exitCode).toBe(126)
    expect(await w.vfs.readdir('/data')).not.toContain('/data/a.txt')
    expect(w.decisions.pending()).toHaveLength(1)
  })

  it('does not move later commands for a cd inside a subshell', async () => {
    // bash restores the cwd when the subshell exits, so carrying the cd
    // past it refused a line that was never going to touch /data/prod.
    const w = await ws()
    const ran = await w.shell('(cd /data/prod && ls) && rm x.txt', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stderr)).not.toContain('production data is protected')
    expect(await w.vfs.readdir('/data/prod')).toContain('/data/prod/x.txt')
  })

  it('shows a line running once the session holds a grant', async () => {
    const w = await ws()
    const ran = await w.shell('git push origin main', { sessionId: 's' })
    expect(ran.exitCode).toBe(126)
    const [pending] = w.decisions.pending()
    await w.decisions.answer(pending?.id ?? '', Outcome.ALLOW, Scope.SESSION)
    // The document still says ask, because that is what it says; the
    // exit code says 0, because that is what the line would now do.
    const [asked] = await judged(w, 'git push origin main', 's')
    expect(asked?.outcome).toBe(Outcome.ASK)
    expect(asked?.exitCode).toBe(0)
    expect(asked?.stderr).toBe('')
    const said = await w.explain('git push origin main', 's')
    expect([said.outcome, said.reason, said.exitCode, said.decision]).toEqual([
      Outcome.ASK,
      'pushes need sign-off',
      0,
      null,
    ])
  })
})

class AskRm implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    return ctx.command === 'rm' ? { kind: 'ask', reason: 'sign-off' } : null
  }
}

class DenyRm implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    return ctx.command === 'rm' ? { kind: 'deny', reason: 'no' } : null
  }
}

class Broken implements Policy {
  preCommand(): Action | null {
    throw new Error('broken')
  }
}

describe('explain answers and the op form', () => {
  // Twin of test_explain_reads_a_scope_that_spells_a_byte_past_utf8: `env`
  // runs printf as a scope of its own, spelled from the expanded words,
  // and `$'\xff'` expands to a byte no UTF-8 encodes.
  it('reads a scope that spells a byte past UTF-8', async () => {
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const said = await ws.explain("env printf '%d\\n' $'\\x27\\xff'")
      const [env] = said.node.children
      const [scope] = env?.children ?? []
      const [printf] = scope?.children ?? []
      expect([
        said.exitCode,
        printf !== undefined && 'command' in printf ? printf.command : null,
      ]).toEqual([0, 'printf'])
      expect(printf !== undefined && 'command' in printf ? printf.words.at(-1)?.text : null).toBe(
        "'\udcff",
      )
    } finally {
      await ws.close()
    }
  })

  it("shows every policy's answer in chain order", async () => {
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [new AskRm(), new DenyRm()],
      },
    )
    try {
      const said = await ws.explain('rm /data/x')
      const [rm] = said.node.children
      // The Ask comes first and is still shown: no answer stops the loop,
      // and the Deny is what the line meets.
      expect(rm !== undefined && 'command' in rm ? rm.answers : null).toEqual([
        { kind: 'ask', reason: 'sign-off', policy: 'AskRm' },
        { kind: 'deny', reason: 'no', policy: 'DenyRm' },
      ])
      // A policy's refusal is the command's: the line itself runs, and
      // exits as the refused command does.
      expect(
        rm !== undefined && 'command' in rm ? [rm.exitCode, rm.decision?.reason] : null,
      ).toEqual([126, 'no'])
      expect([said.outcome, said.reason, said.exitCode]).toEqual([Outcome.DENY, 'no', 126])
      expect(await new Session(ws, null).explain.shell('rm /data/x')).toEqual(said)
    } finally {
      await ws.close()
    }
  })

  it.each([false, true])(
    'reports policies after a denial with whole-line mode %s',
    async (wholeLine) => {
      const calls: string[] = []
      class RecordedAskRm extends AskRm {
        override preCommand(ctx: CommandContext): Action | null {
          calls.push(ctx.command)
          return super.preCommand(ctx)
        }
      }
      const box = new LineBox()
      const w = new Workspace(
        { '/data': new RAMVFS() },
        {
          mode: wholeLine ? MountMode.EXEC : MountMode.WRITE,
          policies: [new DenyRm(), new RecordedAskRm()],
          machines: wholeLine ? [box] : [],
        },
      )
      open.push(w)
      const line = 'rm /data/x'
      const [rm] = commands((await w.explain(line)).node)
      expect(rm?.answers).toEqual([
        { kind: 'deny', reason: 'no', policy: 'DenyRm' },
        { kind: 'ask', reason: 'sign-off', policy: 'RecordedAskRm' },
      ])
      expect(calls).toEqual(['rm'])
      calls.length = 0
      expect((await w.shell(line)).decision?.reason).toBe('no')
      expect(calls).toEqual([])
      expect(box.lines).toEqual([])
      expect(w.decisions.pending()).toEqual([])
    },
  )

  it('explains a policy that fails as a deny', async () => {
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [new Broken()] },
    )
    try {
      const said = await ws.explain('echo hi')
      const ran = await ws.shell('echo hi')
      const [echo] = said.node.children
      if (echo === undefined || !('command' in echo)) throw new Error('no command node')
      expect([echo.outcome, echo.decision?.kind]).toEqual([Outcome.DENY, 'failed'])
      expect([echo.exitCode, echo.stderr]).toEqual([ran.exitCode, DEC.decode(ran.stderr)])
    } finally {
      await ws.close()
    }
  })
})
