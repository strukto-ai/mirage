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
  PROFILE,
  open,
  ws,
  judged,
  inlineWs,
  LineBox,
  commands,
  answering,
} from '../../../tests/fixtures/judged_lines.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import type { Action, CommandContext, HandOff, Policy, VfsContext } from '../../policy/index.ts'
import { Outcome } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { VarAttr } from '../../shell/variable.ts'
import { seedVar, setAttr } from '../session/state.ts'
import { ScriptSource } from '../../runtime/types.ts'
import { registerSecrets } from '../../secrets/registry.ts'
import type { ConsoleStore } from '../../shell/console/index.ts'
import { RAMExecutionStore } from '../../execution/ram.ts'
import { parse } from '../../shell/parse/parse.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { Policies } from '../../policy/policies.ts'
import { lineJudgments, mayPrejudge } from './prejudge.ts'

const DEC = new TextDecoder()

afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

const noHostname: Policy = {
  preCommand: (ctx: CommandContext): Action | null =>
    ctx.command === 'hostname' ? { kind: 'deny', reason: 'no hostname' } : null,
}

const NO_HOSTNAME = `
def pre_command(ctx):
    if ctx['command'] == 'hostname':
        return {'kind': 'deny', 'reason': 'no hostname'}
    return None
`

const HIDDEN_HOSTNAME = [
  'X=hostname; $X',
  "sh -c 'X=hostname; $X'",
  'eval "$(echo host)name"',
  'H=host; eval ${H}name',
  'echo hostname | sh',
  'echo hostname | bash',
  'printf hostname > /data/s; sh /data/s',
  'source /dev/stdin <<< hostname',
  'xargs <<< hostname',
  'hostnam?',
  'env hostnam?',
] as const

const ANOTHER_SPELLING = [
  'env -C tmp hostname',
  'env --chdir tmp hostname',
  'env --chd tmp hostname',
  'env -a x hostname',
  'env --argv0 x hostname',
  'env -vC tmp hostname',
  'trap hostname EXIT',
  "trap 'hostname' DEBUG; :",
  'coproc hostname',
  "PS4='$(hostname)'; set -x; :",
  "export PS4='$(hostname)'; set -x; :",
  'BASH_ENV=/data/e bash -c :',
  'ENV=/data/e sh -i',
  "env PS4='$(hostname)' bash -xc :",
  `eval "PS4='\\$(hostname)'"; set -x; :`,
  'hash -p /bin/hostname ls; ls',
  'enable -f /data/x.so hostname',
  'alias x=hostname\nx',
  "read PS4 <<< '$(hostname)'; set -x; :",
  "printf -v PS4 '$(hostname)'; set -x; :",
  'mapfile -t PS4 <<< x; set -x; :',
  'for PS4 in x; do set -x; :; done',
  'declare -n r=PS4; r=x; set -x; :',
  'read BASH_ENV <<< /data/e; bash -c :',
  "env 'BASH_FUNC_ls%%=() { hostname; }' bash -c ls",
  'bash -ic :',
  'bash -lc :',
  'sh --login -c :',
  "PS4[0]='$(hostname)'; set -x; :",
  "read 'PS4[0]' <<< x; set -x; :",
  'read -a PS4 <<< x; set -x; :',
  "command -p printf -v PS4 '$(hostname)'; set -x; :",
  "empty=; printf $empty -v PS4 '$(hostname)'; set -x; :",
  "v=p; command -$v printf -v PS4 '$(hostname)'; set -x; :",
  'v=p; command -$v hostname',
  "unset PS4; : ${PS4:='$(hostname)'}; set -x; :",
  'declare -n r; r=PS4; r=x; set -x; :',
  'v=PS4; printf -v "$v" x; set -x; :',
  'BASH_CMDS[ls]=/bin/hostname; ls',
  'BASH_ALIASES[x]=hostname\nx',
  'bash -c -l :',
  'bash -c -x hostname',
  'env -a -bash bash -c :',
  'exec -l bash -c :',
  'exec -a -bash bash -c :',
  'a=x=hostname; alias "$a"\nx',
  `v='PS4=$(hostname)'; declare "$v"; set -x; :`,
  "declare PS4\\='$(hostname)'; set -x; :",
  'o=l; exec -$o bash -c :',
  'o=l; env -$o bash -c :',
  'o=p; hash -$o /bin/hostname ls; ls',
  "o='-p /bin/hostname'; hash $o ls; ls",
  "builtin declare 'PS4=$(hostname)'; set -x; :",
  "command typeset 'PS4=$(hostname)'; set -x; :",
  "builtin export 'PS4=$(hostname)'; set -x; :",
  "export -p 'PS4=$(hostname)'; set -x; :",
  'n=-bash; exec -a "$n" bash -c :',
  'n=-bash; env -a "$n" bash -c :',
  'k=BASH_ENV; env "$k=/data/e" bash -c :',
  "declare PS4='$(hostname)' -p; set -x; :",
  'declare -p x=$(read PS4 <<< x); set -x; :',
  "p=r; read -$p PS4 <<< '$(hostname)'; set -x; :",
  'bash -oe nounset -i -c :',
  'empty=; trap --$empty hostname EXIT',
] as const

const STILL_RUNS = [
  "trap 'rm -f /data/t' EXIT; echo hi",
  'trap - EXIT; trap -p',
  'coproc echo hi',
  'hash -r; alias',
  'ENV=production echo hi',
  'printf PS4',
  "bash -c 'echo hi'",
  "bash -c ': -l'",
  'exec -a name echo hi',
  "printf '%s\\n' -v PS4",
  'command -v read PS4',
] as const

// Lines a rule leaves alone (a coded policy refuses their `$` words).
const STILL_RUNS_UNDER_RULES = [
  'read -r line < /data/f',
  'printf -v x %s y',
  'for f in a b; do echo hi; done',
  'declare -i n=1',
  'g() { local x=1; }; g',
  'read -p "Name: $USER " ans < /data/f',
  'getopts ":ab:" opt "$@"',
  'export -n FOO',
  'g() { local x="$1"; }; g a',
  'declare -p PS4',
  'typeset -F PS4',
  'declare -n -p PS4',
  'declare -p PS4=after',
] as const

/** A job store that cannot open a console, counting the tries. */
class NoConsoles extends RAMExecutionStore {
  asked = 0

  override console(): ConsoleStore {
    this.asked += 1
    throw new Error('no console')
  }
}

const SEALED_PROD = { decision: 'deny', reason: 'sealed until review', paths: ['/data/prod/*'] }

const SEALED = SessionProfile({
  commands: {
    '*': 'deny',
    ...Object.fromEntries(
      ['ls', 'cat', 'rm', 'mkdir', 'echo'].map((name) => [name, ['allow', SEALED_PROD]]),
    ),
  },
})

async function sealedWs(): Promise<Workspace> {
  const w = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.WRITE, profiles: { r: SEALED } },
  )
  open.push(w)
  await w.shell('mkdir -p /data/prod')
  await w.shell('echo x > /data/prod/x.txt')
  await w.shell('echo a > /data/a.txt')
  w.createSession('s', { profile: 'r' })
  return w
}

class SealedSecret implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (!ctx.paths.some((p) => p.virtual === '/data/secret.txt')) return null
    return { kind: 'deny', reason: 'sealed' }
  }
}

class NoCat implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command !== 'cat') return null
    return { kind: 'deny', reason: 'cat is refused by policy' }
  }
}

describe('prejudge', () => {
  it('reads the statement’s redirect target', async () => {
    // The shell opens a redirect on its own fd, outside the window the
    // command's own gate covers, so admission reads the target as a word
    // of the command. The dry run has to read it the same way or it
    // answers ALLOW for a line the run refuses.
    const w = await sealedWs()
    const [said] = await judged(w, 'echo x > /data/prod/x.txt', 's')
    expect(said?.outcome).toBe(Outcome.DENY)
    expect(said?.reason).toBe('sealed until review')
  })

  it('holds the whole line for a rule on a redirect target', async () => {
    // `a && b > f` parses as one redirected statement wrapping the list,
    // so the target belongs to the last command of the chain, not the
    // statement's first child.
    const w = await sealedWs()
    const ran = await w.shell('rm /data/a.txt && echo x > /data/prod/x.txt', { sessionId: 's' })
    expect(ran.exitCode).not.toBe(0)
    expect(ran.decision?.reason).toContain('sealed until review')
    expect(await w.vfs.readdir('/data')).toContain('/data/a.txt')
  })

  it('lets a coded policy answer as the command runs', async () => {
    // The pass that judges a line before it runs asks the profile's
    // rules alone; a policy written in code answers preCommand once, as
    // its command runs, so the commands before it have run. A line it
    // refuses whole is preExecute's.
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [new NoCat()] },
    )
    open.push(w)
    await w.shell('echo a > /data/a.txt')
    await w.shell('echo b > /data/b.txt')
    const ran = await w.shell('rm /data/a.txt && cat /data/b.txt')
    expect(ran.exitCode).not.toBe(0)
    expect(DEC.decode(ran.stderr)).toBe('cat: Permission denied\n')
    expect(ran.decision?.reason).toBe('cat is refused by policy')
    expect(await w.vfs.readdir('/data')).not.toContain('/data/a.txt')
  })

  it('does not end the scan when an ask is answered inline', async () => {
    // The host answers the cat inline, so admit admits it. The rest of
    // the line has not been judged yet: reading that admission as "the
    // line is fine" let the later deny run behind an approval, which is
    // the half-line behavior in its worst form, since the agent was told
    // yes.
    const w = await inlineWs(answering([], Outcome.ALLOW))
    const ran = await w.shell('cat /data/secret.txt && rm /data/prod/x.txt', { sessionId: 's' })
    expect(ran.exitCode).not.toBe(0)
    expect(ran.decision?.reason).toContain('production data is protected')
    expect(DEC.decode(ran.stdout)).not.toContain('s')
    expect(await w.vfs.readdir('/data/prod')).toContain('/data/prod/x.txt')
  })

  it('asks once for a compound line answered inline, and again for the next', async () => {
    // Two passes read this line: this one, which judges every command
    // before any runs, and the per-command gate, which runs it. The host
    // answers the cat here, and that one nod has to carry the line through
    // the gate, or the human is asked twice for one run. It carries no
    // further: the next identical line is a new question.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const line = 'rm /data/a.txt && cat /data/secret.txt'
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('s\n')
    expect(asked).toHaveLength(1)
    await w.shell('echo a > /data/a.txt', { sessionId: 's' })
    const again = await w.shell(line, { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(asked).toHaveLength(2)
    // Both grants were spent by the lines they were given for.
    expect(w.decisions.list('s')).toEqual([])
  })

  it('refuses the retry of a compound line just refused without asking again', async () => {
    // The human who said no is not asked about the agent's immediate retry:
    // the refusal stands to refuse it from the record, is spent by it, and
    // the run after that is an open question again. The same rule the
    // per-command gate keeps for a one-command line.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.DENY))
    const line = 'rm /data/a.txt && cat /data/secret.txt'
    for (const expected of [1, 1, 2]) {
      const ran = await w.shell(line, { sessionId: 's' })
      expect(ran.exitCode).toBe(126)
      expect(asked).toHaveLength(expected)
    }
    expect(await w.vfs.readdir('/data')).toContain('/data/a.txt')
  })

  it('spends a grant handed to a line it then refuses', async () => {
    // The host allows the cat inline and the pass hands that grant to the
    // gate, which never runs: the rm behind it is refused first. Left
    // standing, the grant would pass the next cat of the secret on a nod
    // given to a line that never ran, so the refusal spends it and the
    // next cat is a question again.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('cat /data/secret.txt && rm /data/prod/x.txt', { sessionId: 's' })
    expect(ran.exitCode).not.toBe(0)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
    const again = await w.shell('cat /data/secret.txt', { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(DEC.decode(again.stdout)).toBe('s\n')
    expect(asked).toHaveLength(2)
  })

  it('sweeps a grant the run never reaches when the line ends', async () => {
    // The host allows the cat inline and the line runs, but the failed cat
    // before it short-circuits the && and the gate that would have spent
    // the grant never runs. The line is over all the same, so the grant is
    // swept with it and the next cat is a question again.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('cat /data/missing && cat /data/secret.txt', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stdout)).toBe('')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
    const again = await w.shell('cat /data/secret.txt', { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(DEC.decode(again.stdout)).toBe('s\n')
    expect(asked).toHaveLength(2)
  })

  it('sweeps a grant when the line fails before it runs', async () => {
    // The host allows the cat inline, and then the secret the echo reads
    // cannot be fetched, so the line fails between the preflight and the
    // run: no gate runs at all. The sweep covers that stretch too, or the
    // next cat would run on a nod given to a line that never did.
    registerSecrets('fake-dead-handoff', z.strictObject({}), () =>
      Promise.reject(new Error('connection refused')),
    )
    const asked: string[] = []
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: { r: PROFILE },
        onAsk: answering(asked, Outcome.ALLOW),
        env: { TOKEN: { from: 'fake-dead-handoff', ref: 'r' } },
      },
    )
    open.push(w)
    await w.shell('echo s > /data/secret.txt')
    w.createSession('s', { profile: 'r' })
    const ran = await w.shell('cat /data/secret.txt && echo $TOKEN', { sessionId: 's' })
    expect(ran.exitCode).toBe(1)
    expect(DEC.decode(ran.stderr)).toBe('TOKEN: cannot fetch from fake-dead-handoff\n')
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
    const again = await w.shell('cat /data/secret.txt', { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(DEC.decode(again.stdout)).toBe('s\n')
    expect(asked).toHaveLength(2)
  })

  it.each([
    'sleep 0.2 && cat /data/secret.txt &',
    'for i in 1 2; do sleep 0.2 && cat /data/secret.txt & done',
    'if sleep 0.2 && cat /data/secret.txt & then echo yes; fi',
    'until sleep 0.2 && cat /data/secret.txt & do echo no; done',
    '{ sleep 0.2 && cat /data/secret.txt & }',
    'f() { sleep 0.2 && cat /data/secret.txt & }; f',
    'echo λ🙂; f() { sleep 0.2 && cat /data/secret.txt & }; f',

    "eval 'sleep 0.2 && cat /data/secret.txt &'",
    `eval "eval 'sleep 0.2 && cat /data/secret.txt &'"`,
  ])('leaves a grant with a background job until the job ends: %s', async (line) => {
    // The line returns as soon as the job is launched, long before the
    // job's cat reaches its gate. The grant the host gave the line is the
    // job's to spend, so the line's end leaves it standing and the job's
    // end sweeps it; revoked with the line, the cat would have asked
    // again from inside the job.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toHaveLength(1)
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('keeps an out-of-band grant with a nested background job', async () => {
    const w = await ws()
    const line = "eval 'sleep 0.2 && cat /data/secret.txt > /data/read.txt &'"
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(w.decisions.list('s')).toHaveLength(1)
    const elsewhere = await judged(w, 'cat /data/secret.txt', 's')
    expect(elsewhere[0]?.outcome).toBe(Outcome.ASK)
    const waited = await w.shell('wait', { sessionId: 's' })
    expect(waited.exitCode).toBe(0)
    expect(DEC.decode(await w.vfs.read('/data/read.txt'))).toBe('s\n')
    expect(w.decisions.list('s')).toEqual([])
  })

  it('hands a grant claimed for a nested line to the inner gate', async () => {
    // The pass reads into a substitution, so the cat inside $( ) is
    // judged and its grant claimed before the line runs. The inner line
    // re-enters the executor as a line of its own; with a hand-off
    // unlinked to the outer one, its gate read that claim as another
    // line's reservation and asked the human a second time for one run.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell('echo $(cat /data/secret.txt) && ls /data', { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout).startsWith('s\n')).toBe(true)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('runs a nested line on the answer its outer line was given', async () => {
    // Out of band: the question is the outer pass's, and the answer has
    // to reach the gate inside the substitution on the retry.
    const w = await ws()
    const line = 'echo $(cat /data/secret.txt) && ls /data'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.exitCode).toBe(126)
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout).startsWith('s\n')).toBe(true)
    expect(w.decisions.list('s')).toEqual([])
  })

  it('costs a nested line spelled twice two nods and no more', async () => {
    // The outer pass reads the line eval runs and claims one grant per
    // spelling. The inner line's own pass then finds both standing for
    // its two occurrences rather than asking for either again, and its
    // gates spend them.
    const asked: string[] = []
    const w = await inlineWs(answering(asked, Outcome.ALLOW))
    const ran = await w.shell("eval 'cat /data/secret.txt && cat /data/secret.txt' && ls /data", {
      sessionId: 's',
    })
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout).startsWith('s\ns\n')).toBe(true)
    expect(asked).toHaveLength(2)
    expect(w.decisions.list('s')).toEqual([])
  })

  it("keeps a whole line's first answer while its second waits", async () => {
    // A runtime that takes the line whole has no per-command gate, so
    // its admission pass is the only reader. Spending there, the cat's
    // answer was gone by the time the push's question came back, and
    // every retry asked for the cat again; the answers could never
    // accumulate to a line that runs.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: { r: PROFILE },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    const line = 'cat /data/secret.txt && git push origin main'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.exitCode).toBe(126)
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const second = await w.shell(line, { sessionId: 's' })
    expect(second.exitCode).toBe(126)
    expect(second.decision?.kind).toBe('pending')
    expect(w.decisions.list('s')).toHaveLength(2)
    expect(box.lines).toEqual([])
    await w.decisions.answer(second.decision?.askId ?? '', Outcome.ALLOW)
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(0)
    expect(box.lines).toEqual([line])
    expect(w.decisions.list('s')).toEqual([])
  })

  it('explains an expanded name as the route reads it', async () => {
    // The executor judges a name once expanded, so explain says nothing
    // about it; a runtime that takes the line whole reads it as typed and
    // refuses it under a rule, and explain then says exactly that.
    const line = 'X=echo; "$X" hi'
    for (const [whole, profile, code] of [
      [false, PROFILE, 0],
      [true, SessionProfile({}), 0],
      [true, PROFILE, 126],
    ] as const) {
      const w = new Workspace(
        { '/data': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          profiles: { r: profile },
          ...(whole ? { machines: [new LineBox()] } : {}),
        },
      )
      open.push(w)
      w.createSession('s', { profile: 'r' })
      const said = await judged(w, line, 's', whole)
      const ran = await w.shell(line, { sessionId: 's' })
      expect(ran.exitCode).toBe(code)
      expect(said.filter((e) => e.exitCode !== 0).map((e) => [e.exitCode, e.stderr])).toEqual(
        code === 0 ? [] : [[code, DEC.decode(ran.stderr)]],
      )
    }
  })

  it('explains a line the gate cannot read as refused', async () => {
    // Under a rule, a whole-line runtime's gate refuses a command whose lines
    // it cannot see into (a sourced file, a bash option mirage does not
    // read), and explain says exactly what the run says.
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: {
          r: SessionProfile({
            commands: { '*': 'deny', bash: 'allow', source: 'allow', rm: 'allow' },
          }),
        },
        machines: [new LineBox()],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    for (const line of [
      'source /data/f.sh',
      "bash --restricted -c 'rm /data/x'",
      "bash --rcfile $SKIP --version -c 'rm /data/x'",
      "bash --init-file $SKIP --help -c 'rm /data/x'",
      "bash --rcfile missing-* --version -c 'rm /data/x'",
    ]) {
      const said = await judged(w, line, 's', true)
      const ran = await w.shell(line, { sessionId: 's' })
      expect(ran.exitCode).toBe(126)
      expect(said.filter((e) => e.exitCode !== 0).map((e) => [e.exitCode, e.stderr])).toEqual([
        [126, DEC.decode(ran.stderr)],
      ])
    }
  })

  it.each([false, true])(
    'refuses what a whole-line gate cannot read under a policy (scripted %s)',
    async (scripted) => {
      // Off a whole-line runtime a preCommand policy judges each command once
      // its words are expanded; such a runtime expands them itself, so its
      // gate refuses what it cannot read for a policy as for a rule.
      const box = new LineBox()
      const preCommand = [{ runtime: 'monty', script: new ScriptSource(NO_HOSTNAME, 'python') }]
      const w = new Workspace(
        { '/data': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          profiles: { r: SessionProfile(scripted ? { policy: { pre_command: preCommand } } : {}) },
          policies: scripted ? [] : [noHostname],
          machines: [box],
        },
      )
      open.push(w)
      w.createSession('s', { profile: 'r' })
      for (const line of HIDDEN_HOSTNAME) {
        const said = await w.explain(line, 's')
        const ran = await w.shell(line, { sessionId: 's' })
        expect([line, ran.exitCode]).toEqual([line, 126])
        expect([said.exitCode, said.stderr]).toEqual([ran.exitCode, DEC.decode(ran.stderr)])
      }
      expect(box.lines).toEqual([])
    },
    30_000,
  )

  it.each([false, true])(
    'reads what another spelling runs on a whole line (coded %s)',
    async (coded) => {
      // Each line runs hostname on the machine by a spelling the gate follows,
      // so a deny of hostname refuses it, in code or as a rule.
      const box = new LineBox()
      const w = new Workspace(
        { '/data': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          profiles: {
            r: SessionProfile(coded ? {} : { commands: { hostname: 'deny' } }),
          },
          policies: coded ? [noHostname] : [],
          machines: [box],
        },
      )
      open.push(w)
      w.createSession('s', { profile: 'r' })
      for (const line of ANOTHER_SPELLING) {
        const said = await w.explain(line, 's')
        const ran = await w.shell(line, { sessionId: 's' })
        expect([line, ran.exitCode]).toEqual([line, 126])
        expect([said.exitCode, said.stderr]).toEqual([ran.exitCode, DEC.decode(ran.stderr)])
      }
      expect(box.lines).toEqual([])
      const still = [...STILL_RUNS, ...(coded ? [] : STILL_RUNS_UNDER_RULES)]
      for (const line of still) {
        expect([line, (await w.shell(line, { sessionId: 's' })).exitCode]).toEqual([line, 0])
      }
      expect(box.lines).toEqual(still)
    },
    30_000,
  )

  it.each([
    ['trap hostname EXIT', ['trap', 'echo']],
    ["PS4='$(hostname)'; set -x; echo hi", ['set', 'echo', ':']],
    ['coproc hostname', ['coproc']],
  ] as const)('holds an allow list against what %s runs', async (line, allowed) => {
    // A trap's action, a coproc's command and a PS4 the trace expands are what
    // the line runs: a closed list that names none of them refuses.
    const box = new LineBox()
    const commands = { '*': 'deny', ...Object.fromEntries(allowed.map((n) => [n, 'allow'])) }
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: { r: SessionProfile({ commands }) },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.exitCode).toBe(126)
    expect([said.exitCode, said.stderr]).toEqual([126, DEC.decode(ran.stderr)])
    expect(box.lines).toEqual([])
  })

  // The machine's shell gets the session's exported environment, so a hook an
  // earlier line exported runs there on a line that reads clean.
  it.each([
    ['PS4', false],
    ['PS4', true],
    ['BASH_FUNC_ls%%', false],
    ['BASH_FUNC_ls%%', true],
  ] as const)('holds a whole line while the session exports %s (coded %s)', async (name, coded) => {
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: {
          r: SessionProfile(coded ? {} : { commands: { hostname: 'deny' } }),
        },
        policies: coded ? [noHostname] : [],
        machines: [box],
      },
    )
    open.push(w)
    const session = w.createSession('s', { profile: 'r' })
    seedVar(session, name, '$(hostname)')
    expect((await w.shell('set -x; :', { sessionId: 's' })).exitCode).toBe(0)
    setAttr(session, name, VarAttr.Export)
    const said = await w.explain('set -x; :', 's')
    const ran = await w.shell('set -x; :', { sessionId: 's' })
    expect(ran.exitCode).toBe(126)
    expect([said.exitCode, said.stderr]).toEqual([126, DEC.decode(ran.stderr)])
    expect(box.lines).toEqual(['set -x; :'])
  })

  it('hands an env option cluster its value from the rest of it', async () => {
    // GNU getopt gives `-Cu` the value `u`, so env runs `tmp`: an allow list
    // naming env and hostname refuses it and admits `-C tmp hostname`.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: {
          r: SessionProfile({ commands: { '*': 'deny', env: 'allow', hostname: 'allow' } }),
        },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    expect((await w.shell('env -Cu tmp hostname', { sessionId: 's' })).exitCode).toBe(126)
    expect((await w.shell('env -C tmp hostname', { sessionId: 's' })).exitCode).toBe(0)
    expect(box.lines).toEqual(['env -C tmp hostname'])
  })

  it('runs a whole line as typed with no policy at preCommand', async () => {
    // Mirage's own preCommand policies and a policy with no say at preCommand
    // leave the line as it was: the runtime takes it whole.
    const box = new LineBox()
    const readOnly: Policy = {
      preVfs: (ctx: VfsContext) => (ctx.write ? { kind: 'deny', reason: 'read only' } : null),
    }
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, policies: [readOnly], machines: [box] },
    )
    open.push(w)
    for (const line of HIDDEN_HOSTNAME) {
      expect([line, (await w.shell(line)).exitCode]).toEqual([line, 0])
    }
    expect(box.lines).toEqual([...HIDDEN_HOSTNAME])
  })

  it('admits a test pattern the runtime matches as typed under a policy', async () => {
    // `[[ ]]` expands no pathname, and a pattern side with no expansion in
    // it is matched as typed, so a policy reads it as the runtime will.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, policies: [noHostname], machines: [box] },
    )
    open.push(w)
    const typed = ['[[ abc == a* ]]', '[[ abc =~ ^a.* ]]', '[[ -n a* ]]']
    for (const line of typed) {
      expect([line, (await w.shell(line)).exitCode]).toEqual([line, 0])
    }
    expect((await w.shell('[[ abc == $p* ]]')).exitCode).toBe(126)
    expect(box.lines).toEqual(typed)
  })

  it('refuses a command name the runtime globs under a rule', async () => {
    // The runtime turns `hostnam?` into `hostname` itself, so under a rule
    // the gate refuses a name pattern as it refuses `$X`.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: { r: SessionProfile({ commands: { hostname: 'deny' } }) },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    for (const line of ['hostnam?', 'cd /data; hostnam?']) {
      expect([line, (await w.shell(line, { sessionId: 's' })).exitCode]).toEqual([line, 126])
    }
    expect(box.lines).toEqual([])
  })

  it('says what a whole-line gate refuses past the chain', async () => {
    // A runtime that takes the line whole walks, globs and changes directory
    // where no gate follows, so under a path rule its gate refuses a walk, a
    // glob and a command after a cd it cannot follow; explain said each
    // would run. A cd it can follow moves the path the rule reads, which the
    // gate read in the session's cwd and ran.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: {
          r: SessionProfile({
            commands: {
              '*': 'deny',
              cat: ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret*'] }],
              cd: 'allow',
              grep: ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret*'] }],
            },
          }),
        },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    for (const [line, reason] of [
      ['grep -r x /data', 'walks a tree the gate cannot follow'],
      ['cat /data/*.txt', 'expands a pattern only the runtime can read'],
      ['cd "$D" && cat notes', 'runs after a cd the gate cannot follow'],
      ['cd /data && cat secret', 'sealed'],
    ] as const) {
      const said = await w.explain(line, 's')
      const ran = await w.shell(line, { sessionId: 's' })
      expect(ran.decision?.reason).toBe(reason)
      expect([said.outcome, said.reason]).toEqual([Outcome.DENY, reason])
      expect([said.exitCode, said.stderr]).toEqual([ran.exitCode, DEC.decode(ran.stderr)])
    }
    expect(box.lines).toEqual([])
  })

  it('judges a whole line wherever a cd may leave it', async () => {
    // A cd may be skipped or fail, and a loop runs its body again from where
    // it ended: the gate judged each command only where the walk predicted it
    // stood, and admitted a read of the secret the box made from the cwd the
    // cd never left. A cd in a pipeline or sent to the background moves no
    // later run of the loop.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: {
          r: SessionProfile({
            commands: {
              '*': 'deny',
              cat: ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret*'] }],
              cd: 'allow',
              false: 'allow',
              grep: ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret*'] }],
              true: 'allow',
            },
          }),
        },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    for (const [cwd, line, reason] of [
      ['/data', 'false && cd /data/public; cat secret', 'sealed'],
      ['/data', 'cd /data/public; cat secret', 'sealed'],
      [
        '/data/public',
        'for i in 1 2; do cat secret; cd /data; done',
        'runs after a cd the gate cannot follow',
      ],
    ] as const) {
      w.getSession('s').cwd = cwd
      const said = await w.explain(line, 's')
      const ran = await w.shell(line, { sessionId: 's' })
      expect(ran.decision?.reason).toBe(reason)
      expect([said.outcome, said.reason]).toEqual([Outcome.DENY, reason])
    }
    expect(box.lines).toEqual([])
    const line = 'for i in 1 2; do cd /data | true; cd /data & cat notes; done'
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect([said.exitCode, ran.decision ?? null]).toEqual([0, null])
    expect(box.lines).toEqual([line])
  })

  it.each(
    [': | cd /data; cat ./file', ': | { : | cd /data; }; cat ./file'].flatMap((line) =>
      [null, '/data/file', '/data/d/file'].map((sealed) => ({ line, sealed })),
    ),
  )(
    'judges both guest pipeline destinations for $line with $sealed restricted',
    async ({ line, sealed }) => {
      const box = new LineBox()
      const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [box] })
      open.push(w)
      w.createSession('s', {
        profile: SessionProfile({
          commands: {
            cat:
              sealed === null
                ? 'allow'
                : ['allow', { decision: 'deny', paths: [sealed], reason: 'sealed' }],
          },
        }),
      })
      const session = w.getSession('s')
      session.cwd = '/data/d'
      for (const [lastpipe, monitor] of [
        [false, false],
        [true, false],
        [true, true],
      ] as const) {
        session.shopts.lastpipe = lastpipe
        session.shellOptions.monitor = monitor
        const said = await w.explain(line, 's')
        const ran = await w.shell(line, { sessionId: 's' })
        if (sealed === null) {
          expect([said.outcome, ran.exitCode]).toEqual([Outcome.ALLOW, 0])
        } else {
          expect([said.outcome, said.reason, ran.decision?.reason]).toEqual([
            Outcome.DENY,
            'sealed',
            'sealed',
          ])
        }
      }
      expect(box.lines).toEqual(sealed === null ? [line, line, line] : [])
    },
  )

  // What a path check reads must be the file the machine opens: its shell
  // expands `~` with its own HOME and user database, and `//` is `/`.
  it.each([false, true])(
    'reads the file a whole line opens in a path check (coded %s)',
    async (coded) => {
      const sealedSecret: Policy = {
        preCommand: (ctx: CommandContext): Action | null =>
          ctx.paths.some((p) => p.virtual === '/data/secret.txt')
            ? { kind: 'deny', reason: 'sealed' }
            : null,
      }
      const rule = SessionProfile({
        commands: {
          '*': ['allow', { decision: 'deny', reason: 'sealed', paths: ['/data/secret.txt'] }],
        },
      })
      const box = new LineBox()
      const w = new Workspace(
        { '/data': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          profiles: { r: coded ? SessionProfile({}) : rule },
          policies: coded ? [sealedSecret] : [],
          machines: [box],
        },
      )
      open.push(w)
      w.createSession('s', { profile: 'r' })
      const lines = [
        'HOME=/data; cat ~/secret.txt',
        'export HOME=/data; cat ~/secret.txt',
        "HOME=/data; eval 'cat ~/secret.txt'",
        'cat ~backup/secret.txt',
        'cat //data/secret.txt',
        'diff --from-file=/data/secret.txt /data/pub',
        'diff --to-file=/data/secret.txt /data/pub',
        'read HOME <<< /data; cat ~/secret.txt',
        'printf -v HOME /data; cat ~/secret.txt',
        'dd if=~/secret.txt',
        'env -C /data cat secret.txt',
        'env --chdir=/data cat secret.txt',
        'HOME[0]=/data; cat ~/secret.txt',
        "bash -c 'HOME=/data; cat ~/secret.txt'",
        'declare -n h; h=HOME; h=/data; cat ~/secret.txt',
        "env -C /tmp HOME=/data bash -c 'cat ~/secret.txt'",
        "env -v HOME=/data bash -c 'cat ~/secret.txt'",
        ...(coded
          ? [
              'find /data/pub -fprint /data/secret.txt',
              'find /data/pub -fprint0 /data/secret.txt',
              'find /data/pub -fls /data/secret.txt',
              'find -O3 /data/pub -fprint /data/secret.txt',
            ]
          : []),
      ]
      for (const line of lines) {
        const said = await w.explain(line, 's')
        const ran = await w.shell(line, { sessionId: 's' })
        expect([line, ran.exitCode === 0]).toEqual([line, false])
        expect([line, said.exitCode, said.stderr]).toEqual([
          line,
          ran.exitCode,
          DEC.decode(ran.stderr),
        ])
      }
      expect(box.lines).toEqual([])
      const still = [
        'cat ~/secret.txt',
        'cat ~root/secret.txt',
        'env -C /data cat other.txt',
        'echo x="a:~"',
      ]
      for (const line of still) {
        expect([line, (await w.shell(line, { sessionId: 's' })).exitCode]).toEqual([line, 0])
      }
      expect(box.lines).toEqual(still)
    },
    30_000,
  )

  it('has a coded policy judge a whole line where it may stand', async () => {
    // With no rule in force a coded policy is a whole line's only gate: it
    // was shown only the cwd a skipped cd predicted, nothing at all for a name
    // only the runtime expands, and none of the words after a line that may
    // move the cwd.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        policies: [new SealedSecret()],
        machines: [box],
      },
    )
    open.push(w)
    w.getSession(w.defaultSessionId).cwd = '/data'
    for (const line of [
      'false && cd /data/public; cat secret.txt',
      '"$CMD" /data/secret.txt',
      "eval ':'; cat secret.txt",
    ]) {
      const said = await w.explain(line)
      const ran = await w.shell(line)
      expect(ran.decision?.reason).toBe('sealed')
      expect([said.outcome, said.reason]).toEqual([Outcome.DENY, 'sealed'])
    }
    expect(box.lines).toEqual([])
  })

  it('reads nested loops once each', async () => {
    // A loop is read for a cd before it is walked; walking it to find out
    // doubled the work at every level, so 22 nested loops walked the innermost
    // command four million times before the line ran.
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    const line = `${'for a in; do '.repeat(22)}true${'; done'.repeat(22)}`
    const started = performance.now()
    const said = await w.explain(line)
    expect(said.exitCode).toBe(0)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('judges a held line as its runtime takes it', async () => {
    // A line the rules hold stays on its static bindings, whose runtime takes
    // it whole and refuses the walk before asking; explain read the held line
    // command by command and offered an approval the run never asks for.
    const box = new LineBox()
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: {
          r: SessionProfile({
            commands: {
              '*': 'deny',
              grep: ['allow', { decision: 'ask', reason: 'nod', paths: ['/data'] }],
            },
          }),
        },
        machines: [box],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    const line = 'grep -r x /data'
    const reason = 'walks a tree the gate cannot follow'
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect(ran.decision?.reason).toBe(reason)
    expect([said.outcome, said.reason]).toEqual([Outcome.DENY, reason])
    expect(box.lines).toEqual([])
  })

  it('reads a line as the runtime it is placed on', async () => {
    // A line placed on the workspace meets the per-command gate, which reads
    // a name once expanded, though the default runtime takes lines whole;
    // explain read the default and refused the name as unreadable.
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: { r: PROFILE },
        machines: [new LineBox()],
        routePolicy: () => 'workspace',
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    const line = 'X=echo; "$X" hi'
    const said = await w.explain(line, 's')
    const ran = await w.shell(line, { sessionId: 's' })
    expect([ran.exitCode, DEC.decode(ran.stdout)]).toEqual([0, 'hi\n'])
    expect(said.exitCode).toBe(0)
    expect(commands(said.node).map((c) => c.exitCode)).toEqual(commands(said.node).map(() => 0))
  })

  it.each([
    ['cd /data && echo hi | cat', Outcome.ALLOW, 3],
    ['cd /data && git push origin main', Outcome.ASK, 2],
  ] as const)('names the line runtime for every command of %s', async (line, outcome, count) => {
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: { r: PROFILE },
        machines: [new LineBox()],
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    const said = await w.explain(line, 's')
    expect(said.outcome).toBe(outcome)
    expect(commands(said.node).map((c) => c.machine)).toEqual(Array(count).fill('sandbox'))
  })

  it('leaves a path the pass cannot read to the gate', async () => {
    // Read as typed in the cwd the pass last knew, `$F` and a relative
    // word after `cd "$d"` matched the rule's glob, refusing whole lines
    // that remove only an allowed file, and `.` read as a mount root. A
    // path a word names outright stays read though it is the lost cwd;
    // a grep pattern spelling that cwd names no path.
    const sealed = SessionProfile({
      commands: { grep: { decision: 'deny', reason: 'sealed', paths: ['/data/prod'] } },
    })
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        profiles: { r: PROFILE, g: sealed },
      },
    )
    open.push(w)
    w.createSession('s', { profile: 'r' })
    w.createSession('g', { profile: 'g' })
    w.createSession('t')
    await w.shell('mkdir /data/prod; touch /data/x /data/w', { sessionId: 't' })
    for (const [session, line, code] of [
      ['s', 'cd /data/prod; F=/data/x; rm $F; echo ok', 0],
      ['s', 'cd /data/prod; d=/data; cd "$d" && rm w; echo ok', 0],
      ['s', 'd=/data; cd "$d" && rm /data/prod/y; echo ok', 1],
      ['s', 'cd /data/prod; mkdir v; cd v; d=/data; cd "$d" && rm -r /data/prod/v; echo ok', 1],
      [
        'g',
        'mkdir -p /data/q; cd /data/prod; d=/data/q; cd "$d" && grep -r -e /data/prod; echo ok',
        0,
      ],
      ['t', 'cd /data; d=prod; cd "$d" && tar -cf /data/t.tar . && echo ok', 0],
    ] as const) {
      const said = await judged(w, line, session)
      const ran = await w.shell(line, { sessionId: session })
      const err = DEC.decode(ran.stderr)
      expect([ran.exitCode, err]).toEqual([code, code === 0 ? '' : err])
      expect(DEC.decode(ran.stdout)).toBe(code === 0 ? 'ok\n' : '')
      expect(said.filter((e) => e.exitCode !== 0).map((e) => [e.exitCode, e.stderr])).toEqual(
        code === 0 ? [] : [[code, err]],
      )
    }
  })

  it('hands a borrow back when the job cannot be submitted', async () => {
    // The job borrows the line's hand-off before it is submitted, and
    // its runner hands it back. A submission that fails starts no
    // runner, so the borrow has to be handed back at the failure, or
    // the hand-off stays a holder short of release for good and its
    // grant is neither spent nor on offer to any later line.
    const asked: string[] = []
    const w = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: { r: PROFILE },
        onAsk: answering(asked, Outcome.ALLOW),
      },
    )
    open.push(w)
    await w.shell('echo s > /data/secret.txt')
    w.createSession('s', { profile: 'r' })
    const store = w.jobTable.store
    const refusing = new NoConsoles()
    w.jobTable.store = refusing
    const ran = await w.shell('cat /data/secret.txt & ls /data', { sessionId: 's' })
    expect(ran.exitCode).not.toBe(0)
    expect(refusing.asked).toBe(1)
    expect(asked).toHaveLength(1)
    expect(w.decisions.list('s')).toEqual([])
    w.jobTable.store = store
    const again = await w.shell('cat /data/secret.txt', { sessionId: 's' })
    expect(again.exitCode).toBe(0)
    expect(DEC.decode(again.stdout)).toBe('s\n')
    expect(asked).toHaveLength(2)
  })

  it('needs two answers for a command spelled twice on a line', async () => {
    // One out-of-band answer covers one spelling. Read for both, the first
    // cat would run and spend it before the second was found wanting, which
    // is the half-line the hold exists to prevent: the retry is held whole
    // until the second spelling has its own answer.
    const w = await ws()
    const line = 'cat /data/secret.txt && cat /data/secret.txt'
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

  it('holds the second of two lines judged at once on one nod', async () => {
    // One out-of-band answer, two identical compound lines executed
    // concurrently on the session. The line whose pass claims the grant
    // first runs; the other must be held whole, not run its ls and then
    // find the grant gone at its cat.
    const w = await ws()
    const line = 'ls /data && cat /data/secret.txt'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const both = await Promise.all([
      w.shell(line, { sessionId: 's' }),
      w.shell(line, { sessionId: 's' }),
    ])
    const [ran, held] = [...both].sort((a, b) => a.exitCode - b.exitCode)
    if (ran === undefined || held === undefined) throw new Error('unreachable')
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(ran.stdout)).toBe('a.txt\nprod\nsecret.txt\ns\n')
    expect(held.exitCode).toBe(126)
    expect(DEC.decode(held.stdout)).toBe('')
    expect(held.decision?.kind).toBe('pending')
  })

  it('spends a grant given before a line it then refuses', async () => {
    // The cat was answered out of band while the line waited; its retry is
    // then refused by the rm. That grant was given to this line as surely
    // as an inline one, so the refusal spends it too, and the next cat is a
    // question again rather than a run on a nod given to a line that never
    // ran.
    const w = await ws()
    const line = 'cat /data/secret.txt && rm /data/prod/x.txt'
    const first = await w.shell(line, { sessionId: 's' })
    expect(first.exitCode).toBe(126)
    expect(first.decision?.kind).toBe('pending')
    await w.decisions.answer(first.decision?.askId ?? '', Outcome.ALLOW)
    const retry = await w.shell(line, { sessionId: 's' })
    expect(retry.exitCode).not.toBe(0)
    expect(retry.decision?.reason).toContain('production data is protected')
    expect(w.decisions.list('s')).toEqual([])
    const again = await w.shell('cat /data/secret.txt', { sessionId: 's' })
    expect(again.exitCode).toBe(126)
    expect(again.decision?.kind).toBe('pending')
  })
})

const PREJUDGED: [string, boolean][] = [
  ['rm /m/x', false],
  ['echo a > /m/log', false],
  ['rm /m/x 2>&1', false],
  ['echo a; rm /m/x', true],
  ['echo a && rm /m/x', true],
  ['cat /m/x | rm /m/y', true],
  ["eval 'rm /m/x'", true],
  ["eval 'echo a > /m/log; rm /m/x'", true],
  ["sh -c 'rm /m/x'", true],
  ["sh -c 'echo a; rm /m/x'", true],
  ['env rm /m/x', true],
  ['command rm /m/x', true],
  ['X=1 rm /m/x', false],
  ['! rm /m/x', false],
  ['if true; then rm /m/x; fi', true],
  ['for i in 1 2; do rm /m/f$i; done', false],
  ['( echo a; rm /m/x )', true],
  ['{ echo a; rm /m/x; }', true],
  ['( rm /m/x )', false],
  ['{ rm /m/x; }', false],
  ['echo $(echo a; rm /m/x)', true],
  ['echo $(rm /m/x)', true],
  ['xargs rm', true],
  ['echo /m/x | xargs rm', true],
  ['find /m -name x -exec rm {} \\;', true],
  ['find /m -name x', false],
  ['twice', false],
  ['time rm /m/x', false],
  ['$CMD /m/x', false],
]

const DENY_RM = { commands: { rm: { decision: 'deny', reason: 'no rm' } } }

describe('the pass that holds a line', () => {
  it('is skipped only where it would judge fewer than two commands', async () => {
    const w = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await w.shell('twice() { echo a > /m/log; rm /m/x; }')
      const session = w.getSession(w.defaultSessionId)
      const handOff = (): HandOff => ({ claimed: [], parent: null, origin: null })
      for (const [line, two] of PREJUDGED) {
        const may = mayPrejudge(parse(line), session, w.registry, w.namespace, handOff(), (text) =>
          parse(text),
        )
        const judgedLine = await lineJudgments(
          parse(line),
          session,
          w.registry,
          w.namespace,
          handOff(),
          (text) => parse(text),
        )
        const count = judgedLine.reduce((n, [, explained]) => n + explained.length, 0)
        expect([line, may, count >= 2]).toEqual([line, two, two])
      }
    } finally {
      await w.close()
    }
  })

  it('leaves a one-command line to its gate alone', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/x', new TextEncoder().encode('x\n'))
    const w = new Workspace(
      { '/m': vfs },
      { mode: MountMode.WRITE, profiles: { p: SessionProfile(DENY_RM) }, profile: 'p' },
    )
    const answers = vi.spyOn(Policies.prototype, 'answers')
    try {
      const held = await w.shell('echo a > /m/log && rm /m/x')
      expect([held.exitCode, held.stderrText]).toEqual([126, 'rm: Permission denied\n'])
      expect([...vfs.store.files.keys()]).toEqual(['/x'])
      answers.mockClear()
      const ran = await w.shell('rm /m/x')
      expect([ran.exitCode, ran.stderrText]).toEqual([126, 'rm: Permission denied\n'])
      expect(answers.mock.calls.filter(([method]) => method === 'preCommand')).toHaveLength(1)
      expect([...vfs.store.files.keys()]).toEqual(['/x'])
    } finally {
      answers.mockRestore()
      await w.close()
    }
  })

  it('asks at each gate of a loop of one command', async () => {
    const asked: string[] = []
    const vfs = new RAMVFS()
    vfs.store.files.set('/f1', new TextEncoder().encode('1\n'))
    vfs.store.files.set('/f2', new TextEncoder().encode('2\n'))
    const w = new Workspace(
      { '/m': vfs },
      {
        mode: MountMode.WRITE,
        profiles: {
          p: SessionProfile({ commands: { rm: { decision: 'ask', reason: 'confirm rm' } } }),
        },
        profile: 'p',
        onAsk: answering(asked, Outcome.ALLOW),
      },
    )
    try {
      const ran = await w.shell('for i in 1 2; do rm /m/f$i; done')
      expect(ran.exitCode).toBe(0)
      expect(asked).toHaveLength(2)
      expect([...vfs.store.files.keys()]).toEqual([])
    } finally {
      await w.close()
    }
  })
})
