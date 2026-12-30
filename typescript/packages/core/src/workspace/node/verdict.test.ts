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

import { open, ws, answering } from '../../../tests/fixtures/judged_lines.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { Outcome } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()

afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

describe('explain', () => {
  it('refuses the whole line only for a verdict', async () => {
    // A word the closed root refuses fails where it stands and the rest
    // of the line runs, so the line exits as its last command does while
    // its outcome is the refusal; a rule's refusal holds the whole line,
    // whatever failed before it.
    const w = await ws()
    let said = await w.explain('gerp x; echo ok', 's')
    let ran = await w.shell('gerp x; echo ok', { sessionId: 's' })
    expect([ran.exitCode, said.outcome, said.exitCode]).toEqual([0, Outcome.DENY, 0])
    expect(said.stderr).toBe(DEC.decode(ran.stderr))
    const [gerp] = said.node.children
    expect(
      gerp !== undefined && 'command' in gerp
        ? [gerp.outcome, gerp.exitCode, gerp.stderr, gerp.source]
        : null,
    ).toEqual([Outcome.DENY, 126, 'gerp: Permission denied\n', 'top'])
    const line = 'gerp x; rm /data/prod/x.txt'
    said = await w.explain(line, 's')
    ran = await w.shell(line, { sessionId: 's' })
    expect([said.exitCode, said.stderr, said.decision?.reason]).toEqual([
      ran.exitCode,
      DEC.decode(ran.stderr),
      ran.decision?.reason,
    ])
  })

  it.each([
    ['deny', 'echo before; cat /data/f.txt'],
    ['deny', 'cat /data/f.txt; echo after'],
    ['deny', 'f(){ cat /data/f.txt; }; f; f(){ cat /data/f.txt; }; f'],
    ['ask', 'echo before; cat /data/f.txt'],
    ['ask', 'cat /data/f.txt; echo after'],
    ['ask', 'f(){ cat /data/f.txt; }; f; f(){ cat /data/f.txt; }; f'],
  ])("holds the whole line on a folder entry's * %s: %s", async (decision, line) => {
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('echo kept > /data/f.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': 'allow' },
        mounts: { '/data': { commands: { '*': decision } } },
      }),
    })
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stdout)]).toEqual([126, ''])
    expect(DEC.decode(ran.stderr)).toBe('cat: Permission denied\n')
    expect([said.exitCode, said.stderr]).toEqual([126, 'cat: Permission denied\n'])
  })

  it("holds the line on a folder's star the top-level root ties", async () => {
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('echo kept > /data/f.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': 'deny', echo: 'allow' },
        mounts: { '/data': { commands: { '*': 'deny' } } },
      }),
    })
    const ran = await w.shell('echo before; cat /data/f.txt', { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stdout)]).toEqual([126, ''])
  })

  it("holds a walk from above the folder on the folder's star", async () => {
    const w = new Workspace({ '/srv/vault/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('echo keep > /srv/vault/f.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': 'allow' },
        mounts: { '/srv/vault': { commands: { '*': 'deny' } } },
      }),
    })
    const ran = await w.shell('echo before; grep -r keep /srv', { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stdout)]).toEqual([126, ''])
  })

  it('holds a line on a command the top level names where a folder star ties', async () => {
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('echo kept > /data/f.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': 'allow', cat: 'deny' },
        mounts: { '/data': { commands: { '*': 'deny', printf: 'allow', cd: 'allow' } } },
      }),
    })
    await w.shell('cd /data', { sessionId: 's' })
    const ran = await w.shell('printf x > /marker; f() { cat f.txt; }; f', { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stdout), DEC.decode(ran.stderr)]).toEqual([
      126,
      '',
      'cat: Permission denied\n',
    ])
    expect((await w.shell('test -e /marker')).exitCode).toBe(1)
  })

  it('does not hold a move into a root above the folder on its star', async () => {
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('mkdir /t && echo x > /t/m.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': 'allow' },
        mounts: { '/data': { commands: { '*': 'deny', cd: 'allow' } } },
      }),
    })
    await w.shell('cd /data', { sessionId: 's' })
    const ran = await w.shell('f() { mv /t/m.txt /; }; cd /; f', { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stderr)]).toEqual([0, ''])
    expect(DEC.decode((await w.shell('cat /m.txt')).stdout)).toBe('x\n')
  })

  it('asks a redirect another entry asks about as its own question', async () => {
    const asked: string[] = []
    const w = new Workspace(
      { '/data/': new RAMVFS(), '/vault/': new RAMVFS() },
      { mode: MountMode.WRITE, onAsk: answering(asked, Outcome.ALLOW) },
    )
    open.push(w)
    await w.shell('echo kept > /data/f.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': 'allow' },
        mounts: {
          '/data': { commands: { '*': 'deny', ls: 'allow', cd: 'allow' } },
          '/vault': { commands: { '*': 'ask' } },
        },
      }),
    })
    await w.shell('cd /data', { sessionId: 's' })
    const said = await w.explain('f() { ls; }; f > /vault/out', 's')
    expect([said.outcome, said.exitCode, said.stderr]).toEqual([
      Outcome.ASK,
      1,
      'bash: line 1: /vault/out: Permission denied\n',
    ])
    const ran = await w.shell('f() { ls; }; f > /vault/out', { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stderr), asked.length]).toEqual([0, '', 1])
    expect(DEC.decode((await w.shell('cat /vault/out')).stdout)).toBe('f.txt\n')
  })

  it.each([
    ['/', 'cd /data; cd -; echo hi', 0, '/\nhi\n', ''],
    ['/', 'cd /data; D=/; cd $D; echo hi', 0, 'hi\n', ''],
    [
      '/',
      'cd /data/nope; echo hi',
      0,
      'hi\n',
      'bash: line 1: cd: /data/nope: No such file or directory\n',
    ],
    ['/data', "eval 'f() { ls; }'; f", 0, 'f.txt\n', ''],
    ['/data', 'report() { echo hi; }; cd /; report', 0, 'hi\n', ''],
    ['/data', 'f() { cat f.txt; }; f', 126, '', 'cat: Permission denied\n'],
  ])(
    "leaves a command the walk cannot place to the gate under a folder's *: %s %s",
    async (cwd, line, code, out, err) => {
      const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
      open.push(w)
      await w.shell('echo kept > /data/f.txt')
      w.createSession('s', {
        profile: SessionProfile({
          commands: { '*': 'allow' },
          mounts: {
            '/data': { commands: { '*': 'deny', cd: 'allow', ls: 'allow', eval: 'allow' } },
          },
        }),
      })
      await w.shell(`cd ${cwd}`, { sessionId: 's' })
      const ran = await w.shell(line, { sessionId: 's' })
      expect([ran.exitCode, DEC.decode(ran.stdout), DEC.decode(ran.stderr)]).toEqual([
        code,
        out,
        err,
      ])
    },
  )

  it('holds no line on a question the gate asks where it runs', async () => {
    // find -exec hands cat words the runtime completes, so the run leaves
    // cat's question to the gate where it runs and holds nothing; explain
    // says the same rather than a hold the run never makes.
    const w = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('echo a > /data/a.txt; echo s > /data/secret.txt')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { '*': { decision: 'ask', reason: 'nod', paths: ['/data/secret.txt'] } },
      }),
    })
    const line = 'find /data -name a.txt -exec cat /data/secret.txt \\;'
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect([said.exitCode, said.outcome]).toEqual([0, Outcome.ASK])
    expect([ran.exitCode, DEC.decode(ran.stderr)]).toEqual([0, 'cat: Permission denied\n'])
    expect(w.decisions.pending()).toHaveLength(1)
  })
})
