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

import {
  COMMANDS,
  open,
  ws,
  judged,
  inlineWs,
  commands,
  answering,
} from '../../../tests/fixtures/judged_lines.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { Outcome, Scope } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()

// The same world under a rule that speaks on the command name alone, so
// a spelling whose operands only the runtime can read is still asked
// about.
const ASK_CAT = SessionProfile({
  commands: { ...COMMANDS, cat: { decision: 'ask', reason: 'reads need sign-off' } },
})

const DENY_CAT = SessionProfile({
  commands: { ...COMMANDS, cat: { decision: 'deny', reason: 'reads are refused' } },
})

afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

/**
 * The inline world with `c` an alias for the guarded read and `d` an
 * alias for `c`, defined on a line of their own so the lines after it
 * expand them.
 */
async function aliased(asked: string[]): Promise<Workspace> {
  const w = await inlineWs(answering(asked, Outcome.ALLOW))
  const defined = await w.shell("shopt -s expand_aliases; alias c='cat /data/secret.txt' d=c", {
    sessionId: 's',
  })
  expect(defined.exitCode).toBe(0)
  return w
}

describe('prejudge scope', () => {
  it.each([
    ['{ cd /data; cat inside; };', '/data/after'],
    ['(cd /data; cat inside);', '/after'],
    ['{ cd /data; cat inside; } &', '/after'],
    [': | { cd /data; cat inside; };', '/after'],
    ['echo $(cd /data; cat inside);', '/after'],
    ['echo <(cd /data; cat inside);', '/after'],
  ])('keeps the cwd of %s in its shell', async (statement, following) => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    const said = await judged(w, `${statement} cat after`)
    expect(said.filter((one) => one.command === 'cat').map((one) => one.paths)).toEqual([
      ['/data/inside'],
      [following],
    ])
  })

  it('follows the last pipeline stage with lastpipe and no job control', async () => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    expect((await w.shell('shopt -s lastpipe')).exitCode).toBe(0)
    const line = ': | { cd /data; }; cat ./file'
    expect((await judged(w, line)).at(-1)?.paths).toEqual(['/data/file'])
    expect(DEC.decode((await w.shell(': | { cd /data; }; pwd')).stdout)).toBe('/data\n')
    await w.shell('cd /; set -m')
    expect((await judged(w, line)).at(-1)?.paths).toEqual(['/file'])
    expect(DEC.decode((await w.shell(': | { cd /data; }; pwd')).stdout)).toBe('/\n')
  })

  it.each([
    ': | cd /data; cat ./file; shopt -u lastpipe',
    '(shopt -u lastpipe); : | cd /data; cat ./file',
    'echo $(shopt -u lastpipe); : | cd /data; cat ./file',
    'set -- -m; : | cd /data; cat ./file',
    'shopt -- lastpipe -u; : | cd /data; cat ./file',
  ])('keeps lastpipe known at the cat in %s', async (line) => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    expect((await w.shell('shopt -s lastpipe')).exitCode).toBe(0)
    const said = commands((await w.explain(line)).node).find((one) => one.command === 'cat')
    expect(said?.words.at(-1)?.path?.virtual).toBe('/data/file')
  })

  it.each([
    ['shopt -u -- lastpipe', true, '/data/file', 'outer'],
    ['builtin -- shopt -u lastpipe', true, '/data/file', 'outer'],
    ['"$cmd" -u lastpipe', true, '/data/file', 'outer'],
    ['set -m', true, '/data/file', 'outer'],
    ['set -o monitor', true, '/data/file', 'outer'],
    ['set -o "$option"', true, '/data/file', 'outer'],
    ['shopt -s lastpipe', false, '/data/d/file', 'inner'],
  ])('defers relative prepass judgments after %s', async (toggle, enabled, sealed, expected) => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('mkdir /data/d; printf outer > /data/d/file; printf inner > /data/file')
    w.createSession('s', {
      profile: SessionProfile({
        commands: { cat: ['allow', { decision: 'deny', paths: [sealed], reason: 'sealed' }] },
      }),
    })
    const setup = `cd /data/d; option=monitor; cmd=shopt; shopt -${enabled ? 's' : 'u'} lastpipe`
    expect((await w.shell(setup, { sessionId: 's' })).exitCode).toBe(0)
    const line = `${toggle}; : | cd /data; cat ./file`
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect([said.outcome, ran.exitCode, DEC.decode(ran.stdout)]).toEqual([
      Outcome.ALLOW,
      0,
      expected,
    ])
  })

  it.each([false, true])(
    'defers option changes by a function defined on the same line: %s',
    async (sameLine) => {
      const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
      open.push(w)
      await w.shell('mkdir /data/d; printf outer > /data/d/file')
      w.createSession('s', {
        profile: SessionProfile({
          commands: {
            cat: ['allow', { decision: 'deny', paths: ['/data/file'], reason: 'sealed' }],
          },
        }),
      })
      const define = 'setoff() { shopt -u lastpipe; }; '
      await w.shell(`cd /data/d; shopt -s lastpipe; ${sameLine ? ':' : define}`, { sessionId: 's' })
      const line = `${sameLine ? define : ''}setoff; : | cd /data; cat ./file`
      const said = await w.explain(line, 's')
      const cat = commands(said.node).find((one) => one.command === 'cat')
      expect(cat?.words.at(-1)?.path).toBeNull()
      const ran = await w.shell(line, { sessionId: 's' })
      expect([said.outcome, ran.exitCode, DEC.decode(ran.stdout)]).toEqual([
        Outcome.ALLOW,
        0,
        'outer',
      ])
    },
  )

  it('lets the stages of an async pipeline start in their own shell scope', async () => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell('shopt -s lastpipe')
    const line = ': | { : | cd /data; cat ./file; } & cat ./file'
    const said = await judged(w, line)
    expect(said.filter((one) => one.command === 'cat').map((one) => one.paths)).toEqual([
      ['/data/file'],
      ['/file'],
    ])
  })

  it.each([
    [': | { sort() { :; }; };', Outcome.ALLOW],
    ['{ sort() { :; }; } | :;', Outcome.DENY],
    [': | { sort() { :; }; } &', Outcome.DENY],
  ])('tracks function definitions through lastpipe in %s', async (definition, outcome) => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    w.createSession('s', {
      profile: SessionProfile({ commands: { '*': 'deny', ':': 'allow', shopt: 'allow' } }),
    })
    expect((await w.shell('shopt -s lastpipe', { sessionId: 's' })).exitCode).toBe(0)
    const line = `${definition} sort /data/file`
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect([said.outcome, said.exitCode]).toEqual([outcome, ran.exitCode])
  })

  it('moves the commands inside a subshell when it begins with a cd', async () => {
    // The sibling test pins that the cd does not escape the subshell.
    // This one pins the other half: inside it, the cd still applies, so
    // the rule about /data/prod reads x.txt as the file it is. Reading a
    // subshell as "no cd applies" judged the command at the session cwd.
    const w = await ws()
    const ran = await w.shell('(cd /data/prod && rm x.txt)', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stderr)).toBe("rm: cannot remove 'x.txt': Permission denied\n")
    expect(await w.vfs.readdir('/data/prod')).toContain('/data/prod/x.txt')
  })

  it('refuses a one-command line from inside the shell', async () => {
    // Nothing runs before a single command, so there is no hold to buy
    // and the per-command gate answers instead. That is the more
    // faithful answer, not just the cheaper one: the gate refuses from
    // inside the shell, so `2>&1` still moves the message, where this
    // pass answers above the redirect layer and would leave it on
    // stderr.
    const w = await ws()
    const ran = await w.shell('rm /data/prod/x.txt 2>&1', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stdout)).toBe("rm: cannot remove '/data/prod/x.txt': Permission denied\n")
    expect(DEC.decode(ran.stderr)).toBe('')
  })

  it("does not run a command expanded at run time on a judged spelling's nod", async () => {
    // The pass reads the literal cat and claims the answer for it; the
    // first cat's operand expands at run time into the same command. Read
    // by spelling, that gate found the literal's grant and read the secret
    // before its own question was ever put, and the literal then asked
    // again. Bound to its occurrence, the grant is the literal's alone:
    // the expanded command asks, its question holds the line, and the
    // retry runs both on their own answers.
    const w = await ws()
    const line = 'F=/data/secret.txt; cat $F && cat /data/secret.txt'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.exitCode).toBe(126)
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const second = await w.shell(line, { sessionId: 's' })
    expect(second.exitCode).toBe(126)
    expect(DEC.decode(second.stdout)).toBe('')
    expect(second.decision?.kind).toBe('pending')
    expect(w.decisions.list('s')).toHaveLength(2)
    await w.decisions.answer(second.decision?.askId ?? '', Outcome.ALLOW)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s\ns\n')
    expect(w.decisions.list('s')).toEqual([])
  })

  it('reads one body under two words as two occurrences', async () => {
    // The same substitution twice on a line is two questions, and each
    // nested line spends its own: the second body cannot be answered by
    // the first body's nod, nor ask a third time.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('echo $(cat /data/secret.txt) $(cat /data/secret.txt) && ls /data', {
      sessionId: 's',
    })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout).startsWith('s s\n')).toBe(true)
    expect(asked).toHaveLength(2)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('reads the words command hands on as command spells them', async () => {
    // command re-runs its operands as one line, joined with shellJoin so
    // an operand holding a space survives the re-parse. The pass has to
    // read the words the same way, or the occurrence it claims the
    // answer for is not the one the nested gate computes, and the cat
    // asks a second time after the echo has already run.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    await w.shell("echo s > '/data/secret file'")
    const ran = await w.shell("echo x && command cat '/data/secret file'", { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('x\ns\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it("keeps a job's grant reserved while the line that launched it is held", async () => {
    // The job is launched on the grant the pass claimed for its cat, and
    // the foreground cat expands into a question that holds the line. A
    // hold that let go of the job's grant with the line's left it
    // standing for anyone while the job slept, so a line judged then ran
    // on it and the job asked again. The grant is the job's own: the
    // other line asks, and the job runs on its nod.
    const w = await ws()
    const line = 'F=/data/secret.txt; sleep 0.5 && cat /data/secret.txt & cat $F'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const held = await w.shell(line, { sessionId: 's' })
    expect(held.exitCode).toBe(126)
    expect(held.decision?.kind).toBe('pending')
    const other = await w.shell('cat /data/secret.txt', { sessionId: 's' })
    expect(other.exitCode).toBe(126)
    expect(other.decision?.kind).toBe('pending')
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(w.decisions.pending('s')).toHaveLength(w.decisions.list('s').length)
  })

  it('holds a line with touching backtick pairs as the lines they run', async () => {
    // Judged on a spelling that is not what runs, the pass saw no readable
    // cat and nothing held the line: the echo ran, and only then did the
    // cat's gate, running its own pair as a line, ask.
    // Read as the lines the evaluator runs, the pass asks first and
    // holds the whole line.
    const w = await ws()
    const line = 'echo x && echo `cat /data/secret.txt` `echo ok`'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.exitCode).toBe(126)
    expect(DEC.decode(first.stdout)).toBe('')
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('x\ns ok\n')
    expect(w.decisions.list('s')).toEqual([])
  })

  it('reads two backtick pairs of one node as two occurrences', async () => {
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('echo `cat /data/secret.txt` `cat /data/secret.txt`', {
      sessionId: 's',
    })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s s\n')
    expect(asked).toHaveLength(2)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('asks once for an operand holding a multibyte character', async () => {
    // The nested gate places the cat where the parser does; the pass's
    // claim has to end at the same count or the grant is hidden from the
    // gate and the cat asks again after the echo has run.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    await w.shell('echo s > /data/secrét')
    const ran = await w.shell('echo x && command cat /data/secrét', { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('x\ns\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('runs a pair after a multibyte character on its own nod', async () => {
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('echo `echo é` `cat /data/secret.txt`', { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('é s\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('runs a held pair holding a multibyte character on its grant', async () => {
    // The engine places a pair in bytes of its region and the pass in the
    // line's units; counted apart, the grant is hidden from the gate and
    // the line asks again.
    const w = await ws()
    await w.shell('echo s > /data/secrét')
    const line = 'echo x && echo `cat /data/secrét`'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('x\ns\n')
    expect(w.decisions.list('s')).toEqual([])
  })

  it.each([
    'for i in 1 2; do touch /data/mark.txt; cat /data/secret.txt; done',
    'for i in 1 2; do cat /data/secret.txt; done',
  ])('runs every visit of a command in a loop on one nod: %s', async (line) => {
    // The loop body is one place on the line, visited twice. The grant for
    // the cat is bound to that place until the line ends, whether the pass
    // claimed it or the first gate to reach it did (the pass leaves a
    // one-command body to the gate), so the second iteration runs on it
    // instead of asking again after the touch ran once more.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s\ns\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('replays a held loop on the one answer it was given', async () => {
    const w = await ws()
    const line = 'for i in 1 2; do touch /data/mark.txt; cat /data/secret.txt; done'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.exitCode).toBe(126)
    expect(await w.vfs.readdir('/data')).not.toContain('/data/mark.txt')
    const [pending] = w.decisions.pending()
    expect(w.decisions.pending()).toHaveLength(1)
    await w.decisions.answer(pending?.id ?? '', Outcome.ALLOW)
    const again = await w.shell(line, { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(DEC.decode(again.stdout)).toBe('s\ns\n')
    expect(w.decisions.list('s')).toEqual([])
  })

  it.each([
    'touch /data/mark.txt && echo /data/secret.txt | xargs cat',
    'F=/data/secret.txt; touch /data/mark.txt; cat $F',
  ])('asks about a spelling the runtime completes at the gate: %s', async (line) => {
    // The pass reads `xargs cat` as a bare cat and `cat $F` as the word
    // typed, and the gate reads neither: xargs appends its items and $F
    // expands. A question asked here about either spelling would be
    // answered for words that never run, and the gate would ask again
    // about the words that do, so the pass leaves the question to the
    // gate and the human is asked once, about the real operand. The touch
    // has run by then; the hold does not reach a spelling the runtime
    // completes.
    const seen: string[][] = []
    const w = await inlineWs((record) => {
      seen.push([record.command, ...record.argv])
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW, scope: Scope.ONCE })
    }, ASK_CAT)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s\n')
    expect(seen).toEqual([['cat', '/data/secret.txt']])
    expect(w.decisions.list('s')).toEqual([])
  })

  it.each([
    'touch /data/mark.txt && echo /data/secret.txt | xargs cat',
    'F=/data/secret.txt; touch /data/mark.txt; cat $F',
  ])('holds the line for a deny on a spelling the runtime completes: %s', async (line) => {
    // A deny speaks on the command name alone, which the pass can read
    // whatever the runtime appends, so it still refuses the whole line
    // before the touch runs.
    const w = await inlineWs(answering([], Outcome.ALLOW), DENY_CAT)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(126)
    expect(DEC.decode(ran.stderr)).toBe('cat: Permission denied\n')
    expect(await w.vfs.readdir('/data')).not.toContain('/data/mark.txt')
  })

  it('runs every batch xargs hands on on one nod', async () => {
    // Each batch xargs hands on is a nested line of its own, evaluated
    // from the one xargs node, so every batch's cat stands at the same
    // place. What the first batch's gate claims is handed to the outer
    // line when the batch ends, and the second batch runs on it.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell("printf '/data/secret.txt /data/secret.txt' | xargs -n1 cat", {
      sessionId: 's',
    })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s\ns\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('replays every batch of a held xargs line on one answer', async () => {
    const w = await ws()
    const line = "printf '/data/secret.txt /data/secret.txt' | xargs -n1 cat"
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.decision?.kind).toBe('pending')
    const [pending] = w.decisions.pending()
    expect(w.decisions.pending()).toHaveLength(1)
    await w.decisions.answer(pending?.id ?? '', Outcome.ALLOW)
    const again = await w.shell(line, { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(DEC.decode(again.stdout)).toBe('s\ns\n')
    expect(w.decisions.list('s')).toEqual([])
  })

  it('runs every job a loop launches on one nod', async () => {
    // The loop body launches a job from one place twice through eval.
    // Each job takes a copy of the grant claimed
    // for that place, the line's end leaves the grant standing while a job
    // holds it, and the last job's end spends it.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell(
      "for i in 1 2; do eval 'sleep 0.2 && cat /data/secret.txt >> /data/read.txt &'; done",
      { sessionId: 's' },
    )
    expect(ran.exitCode).toBe(0)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toHaveLength(1)
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(DEC.decode(await w.vfs.read('/data/read.txt'))).toBe('s\ns\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it.each([
    "sleep 0.2 && eval 'cat /data/secret.txt' &",
    'sleep 0.2 && echo $(cat /data/secret.txt) &',
  ])('stands a line a job evaluates late under the job: %s', async (line) => {
    // The job outlives the line, and only then hands a line on (eval) or
    // expands one ($( )). That line stands under the job's hand-off,
    // which holds the grant the pass claimed for its cat, so the gate
    // runs on it and asks nothing more, and the job's end spends it.
    // Under the finished line's hand-off instead, the gate could not see
    // the job's grant and asked again, and what it then claimed went
    // back to a hand-off nothing revokes, standing for good.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(asked).toHaveLength(1)
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it("leaves what a job's late gate claims to the job to spend", async () => {
    // xargs completes cat's words at run time, so the pass leaves the
    // question to the gate, which asks from inside the job after the
    // line has returned. The answer is claimed for the batch's line and
    // handed up to the job's hand-off, whose end spends it; parked on
    // the finished line's, it would stand unspent for good.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('sleep 0.2 && echo /data/secret.txt | xargs cat &', {
      sessionId: 's',
    })
    expect(ran.exitCode).toBe(0)
    expect(asked).toEqual([])
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it.each(['c && c', 'c; c', "eval 'c && c'", 'd && d'])(
    'reads each invocation of an alias as a place of its own: %s',
    async (line) => {
      // An invocation reads its rewritten line as a line of its own under
      // the word that named it, so two invocations on one line are two
      // places and two questions, as the spelled-out `cat ... && cat ...`
      // is, through an alias of an alias as well. Run on the line's own
      // hand-off instead, both reads stood at the same offsets of the
      // same text, and the second ran on the first's nod.
      const asked: string[] = []
      const w = await aliased(asked)
      const ran = await w.shell(line, { sessionId: 's' })
      expect(ran.exitCode).toBe(0)
      expect(DEC.decode(ran.stdout)).toBe('s\ns\n')
      expect(asked).toHaveLength(2)
      expect(w.decisions.list('s')).toEqual([])
    },
  )

  it('runs one alias invocation reached twice on one nod', async () => {
    // A loop body visits one invocation twice: the same word at the same
    // place reads the same line, so the second visit runs on what the
    // first claimed and handed back to the line, and the line's end
    // spends it.
    const asked: string[] = []
    const w = await aliased(asked)
    const ran = await w.shell('for i in 1 2; do c; done', { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s\ns\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('hands what an alias a job runs late claims to the job', async () => {
    // The job expands the alias after the line has returned, so the
    // rewritten line stands under the job's hand-off, not the finished
    // line's: what its gate claims is handed to the job, and the job's
    // end spends it rather than leaving it standing for good.
    const asked: string[] = []
    const w = await aliased(asked)
    const ran = await w.shell('sleep 0.2 && c &', { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(DEC.decode(waited.stdout)).toBe('s\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('asks about a mapfile callback at the gate', async () => {
    // mapfile runs its callback with the index and the record after it,
    // so the callback as typed is a spelling the runtime completes, like
    // the words xargs hands on: the pass leaves its question to the gate,
    // which asks once about the words that run.
    const seen: string[][] = []
    const w = await inlineWs((record) => {
      seen.push([record.command, ...record.argv])
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW, scope: Scope.ONCE })
    }, ASK_CAT)
    await w.shell(
      "touch /data/mark.txt && printf 'x\\n' | mapfile -t -c 1 -C 'cat /data/secret.txt'",
      {
        sessionId: 's',
      },
    )
    expect(seen).toEqual([['cat', '/data/secret.txt', '0', 'x']])
    expect(w.decisions.list('s')).toEqual([])
  })
})
