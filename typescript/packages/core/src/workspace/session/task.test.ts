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

import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { YieldBudget } from '../../io/yield_budget.ts'
import type { Action } from '../../policy/index.ts'
import { SESSION_SCOPED } from '../../policy/mixin.ts'
import type { PolicyMethod } from '../../policy/types.ts'
import { DEFAULT_VISIBILITY } from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { Workspace } from '../workspace/workspace.ts'
import { seedVar } from './state.ts'
import { type Ask, Shell, ShellTask } from '../../rs/wasm/shell.ts'

const DEC = new TextDecoder()

/**
 * Run `act` once, at the first pause a line's task takes after its loop or
 * line went to the shell, not at the checkpoint every node takes as it
 * starts, and spy on the answers to the pauses.
 */
function atPauses(act: () => void): MockInstance<ShellTask['answerResumed']> {
  let started = false
  let acted = false
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const runFor = Shell.prototype.runFor
  vi.spyOn(Shell.prototype, 'runFor').mockImplementation(function (
    this: Shell,
    ...args: Parameters<Shell['runFor']>
  ) {
    started = true
    return runFor.apply(this, args)
  })
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const runList = Shell.prototype.runList
  vi.spyOn(Shell.prototype, 'runList').mockImplementation(function (
    this: Shell,
    ...args: Parameters<Shell['runList']>
  ) {
    started = true
    return runList.apply(this, args)
  })
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const run = YieldBudget.prototype.run
  vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (this: YieldBudget) {
    if (started && !acted) {
      acted = true
      act()
    }
    return run.call(this)
  })
  return vi.spyOn(ShellTask.prototype, 'answerResumed')
}

describe('drive', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('pauses a long value operator where a cancel lands', async () => {
    const ws = new Workspace({}, { maxEnv: null })
    const controller = new AbortController()
    let pauses = 0
    try {
      await ws.shell('shopt -s extglob')
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const resumed = ShellTask.prototype.answerResumed
      vi.spyOn(ShellTask.prototype, 'answerResumed').mockImplementation(function (this: ShellTask) {
        pauses += 1
        if (pauses === 1) controller.abort()
        resumed.call(this)
      })
      const line = ws.shell('x=${X//+(?)/x}; touched=yes', {
        signal: controller.signal,
        env: { X: 'a'.repeat(2_000_000) },
      })
      await expect(line).rejects.toMatchObject({ name: 'AbortError' })
      expect(pauses).toBeGreaterThanOrEqual(1)
      expect(pauses).toBeLessThan(20)
      vi.restoreAllMocks()
      const result = await ws.shell('printf "%s\\n" "${touched-unset}"')
      expect(DEC.decode(result.stdout)).toBe('unset\n')
    } finally {
      await ws.close()
    }
  })

  it('hides the names of a profile changed while it ran', async () => {
    const ws = new Workspace({}, { maxEnv: null })
    const session = ws.getSession(ws.defaultSessionId)
    const hidden = { ...DEFAULT_VISIBILITY, vars: { names: ['TOKEN'], patterns: [] } }
    try {
      await ws.shell('shopt -s extglob; TOKEN=t')
      seedVar(session, 'X', 'a'.repeat(50_000))
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const run = YieldBudget.prototype.run
      vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (this: YieldBudget) {
        session.visibility = hidden
        return run.call(this)
      })
      const result = await ws.shell('x=${X//+(?)/x}; echo "${TOKEN-unset}"')
      expect(session.visibility).toBe(hidden)
      expect(DEC.decode(result.stdout)).toBe('unset\n')
    } finally {
      await ws.close()
    }
  })

  it('hides the names of a profile changed mid-loop from what runs next', async () => {
    // A loop holds its shell for all its statements: the names a profile taken
    // on while it paused hides are hidden from the next statement.
    const ws = new Workspace({}, { maxEnv: null })
    const session = ws.getSession(ws.defaultSessionId)
    const hidden = { ...DEFAULT_VISIBILITY, vars: { names: ['TOKEN'], patterns: [] } }
    try {
      await ws.shell('shopt -s extglob; TOKEN=t')
      seedVar(session, 'X', 'a'.repeat(50_000))
      const resumed = atPauses(() => {
        session.visibility = hidden
      })
      const result = await ws.shell('for i in 1; do x=${X//+(?)/x}; echo "${TOKEN-unset}"; done')
      expect(DEC.decode(result.stdout)).toBe('unset\n')
      expect(resumed.mock.calls.some((call) => call[2] != null)).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('hides the names of a profile changed in a substitution from what runs after it', async () => {
    // A substitution runs on a copy of the shell: the names a profile taken on
    // while its body paused hides are hidden from the shell it ran for too,
    // before that shell's next statement reads them.
    const ws = new Workspace({}, { maxEnv: null })
    const session = ws.getSession(ws.defaultSessionId)
    const hidden = { ...DEFAULT_VISIBILITY, vars: { names: ['TOKEN'], patterns: [] } }
    try {
      await ws.shell('shopt -s extglob; TOKEN=t')
      seedVar(session, 'X', 'a'.repeat(50_000))
      const resumed = atPauses(() => {
        session.visibility = hidden
      })
      const result = await ws.shell('x=$(y=${X//+(?)/x}; echo r); echo "$x ${TOKEN-unset}"')
      expect(DEC.decode(result.stdout)).toBe('r unset\n')
      expect(resumed.mock.calls.some((call) => call[2] != null)).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('runs the trap of a signal heard mid-statement before the next statement', async () => {
    // A signal that arrives while a statement's expansion lets others run has
    // its trap run once that statement ends, before the next one.
    const ws = new Workspace({}, { maxEnv: null })
    const session = ws.getSession(ws.defaultSessionId)
    try {
      await ws.shell("shopt -s extglob; trap 'flag=set' USR1")
      seedVar(session, 'X', 'a'.repeat(50_000))
      const resumed = atPauses(() => {
        if (!session.signalTrapRunning) session.pendingSignals.add(10)
      })
      const result = await ws.shell('x=${X//+(?)/x}; echo "${flag-unset}"')
      expect(DEC.decode(result.stdout)).toBe('set\n')
      expect(resumed.mock.calls.some((call) => call[1] === true)).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('hides the names of a profile changed as a trap waits from the host', async () => {
    // One pause can bring a profile and a signal at once: the host runs the
    // rest of the body after the trap, the profile's names hidden from it.
    const ws = new Workspace({}, { maxEnv: null })
    const session = ws.getSession(ws.defaultSessionId)
    const hidden = { ...DEFAULT_VISIBILITY, vars: { names: ['TOKEN'], patterns: [] } }
    try {
      await ws.shell('shopt -s extglob; TOKEN=t; trap : USR1')
      seedVar(session, 'X', 'a'.repeat(50_000))
      const resumed = atPauses(() => {
        session.visibility = hidden
        if (!session.signalTrapRunning) session.pendingSignals.add(10)
      })
      const result = await ws.shell('for i in 1; do x=${X//+(?)/x}; echo "${TOKEN-unset}"; done')
      expect(DEC.decode(result.stdout)).toBe('unset\n')
      expect(resumed.mock.calls.some((call) => call[1] === true && call[2] != null)).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('hides the names of a profile changed as a substitution ends from the rest', async () => {
    // A profile taken on while a substitution's last statement paused hides its
    // names from the rest of the statement that holds it.
    const ws = new Workspace({}, { maxEnv: null })
    const session = ws.getSession(ws.defaultSessionId)
    const hidden = { ...DEFAULT_VISIBILITY, vars: { names: ['TOKEN'], patterns: [] } }
    try {
      await ws.shell('shopt -s extglob; TOKEN=t')
      seedVar(session, 'X', 'a'.repeat(50_000))
      const resumed = atPauses(() => {
        session.visibility = hidden
      })
      const result = await ws.shell('echo "$(y=${X//+(?)/x})${TOKEN-unset}"')
      expect(DEC.decode(result.stdout)).toBe('unset\n')
      expect(resumed.mock.calls.some((call) => call[2] != null)).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('lets a policy read the session while a task waits', async () => {
    const ws = new Workspace({}, { maxEnv: null })
    const flagged = {
      [SESSION_SCOPED]: true as const,
      wantsFor(_method: PolicyMethod, sessionId: string): Promise<boolean> {
        return Promise.resolve(ws.getSession(sessionId).env.FLAG === 'on')
      },
      preCommand(): Action | null {
        return null
      },
    }
    ws.registry.policies.add(flagged)
    try {
      await ws.shell('FLAG=on')
      const result = await ws.shell(': "${Y:=$(echo v)}"; echo "$Y"')
      expect(DEC.decode(result.stderr)).toBe('')
      expect(DEC.decode(result.stdout)).toBe('v\n')
    } finally {
      await ws.close()
    }
  })

  it('never pauses a short value operator', async () => {
    const ws = new Workspace({})
    const resumed = vi.spyOn(ShellTask.prototype, 'answerResumed')
    try {
      const result = await ws.shell('x=hello; echo "${x//l/L} ${x^^[lo]}"')
      expect(DEC.decode(result.stdout)).toBe('heLLo heLLO\n')
      expect(resumed).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  })

  it("brings a substitution's end time to the words after it", async () => {
    const ws = new Workspace({}, { clock: new ManualClock(1_000_000) })
    try {
      const result = await ws.shell('SECONDS=0; echo "$(sleep 3)$SECONDS"')
      expect(DEC.decode(result.stdout)).toBe('3\n')
    } finally {
      await ws.close()
    }
  })

  // A loop that runs in the shell alone sees time go on: each pause the host
  // answers brings the clock it went on at.
  it('brings the clock to a quick loop at each pause', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = new Workspace({}, { clock })
    try {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const run = YieldBudget.prototype.run
      vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (this: YieldBudget) {
        clock.advance(1)
        return run.call(this)
      })
      const result = await ws.shell(
        'SECONDS=0; i=0; while (( SECONDS < 1 )); do i=$((i+1)); done; echo done',
      )
      expect(DEC.decode(result.stdout)).toBe('done\n')
    } finally {
      await ws.close()
    }
  })

  // The pause tells the loop a signal's trap waits, and the next list runs on
  // the host, which runs the trap.
  it('runs a trap while a quick loop spins', async () => {
    const ws = new Workspace({})
    try {
      // The subshell sets its trap before it sends the signal to itself, so it
      // waits on no clock.
      const result = await ws.shell(
        "( trap 'stop=1' USR1; stop=0; n=0; me=$BASHPID; " +
          'kill -USR1 $me & while (( !stop )); do n=$((n+1)); done; ' +
          'wait; echo stopped ); echo "done:$?"',
      )
      expect(DEC.decode(result.stdout)).toBe('stopped\ndone:0\n')
    } finally {
      await ws.close()
    }
  })

  // A host that fails to admit a test answers as a failed run does: the
  // construct stops, nothing after the test runs, and the failure is the
  // line's.
  it('stops the loop a failed admission was asked for', async () => {
    const ws = new Workspace({})
    try {
      await ws.shell('i=0')
      const policies = ws.registry.policies
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const wantsFor = policies.wantsFor
      let armed = true
      vi.spyOn(policies, 'wantsFor').mockImplementation(function (
        this: typeof policies,
        ...args: Parameters<typeof wantsFor>
      ) {
        if (armed && args[0] === 'postCommand') {
          armed = false
          return Promise.reject(new Error('no gate'))
        }
        return wantsFor.apply(this, args)
      })
      const failed = await ws.shell('while [ $i -lt 3 ]; do i=$((i+1)); done; echo after')
      expect([DEC.decode(failed.stdout), DEC.decode(failed.stderr), failed.exitCode]).toEqual([
        '',
        'no gate\n',
        1,
      ])
      vi.restoreAllMocks()
      const result = await ws.shell('echo $i')
      expect(DEC.decode(result.stdout)).toBe('0\n')
    } finally {
      await ws.close()
    }
  })

  it('lands what a loop writes itself where its statements write', async () => {
    // echo and printf run in the shell, and what they write lands in order
    // with what the host runs: through a pipe, a capture, a job's console and
    // the line's own output, stderr kept in its place.
    const ws = new Workspace({})
    const lines: [string, string][] = [
      ['for i in $(seq 40); do echo $i; done | wc -l', '40\n'],
      ["x=$(for i in 1 2 3; do printf '%s,' $i; done); echo $x", '1,2,3,\n'],
      ['for i in 1 2; do echo $i; done & wait', '1\n2\n'],
      ['for i in 1 2; do echo a$i; echo b$i >&2; done 2>&1', 'a1\nb1\na2\nb2\n'],
      ['printf \'%s\\n\' x y | while read l; do echo "<$l>"; done', '<x>\n<y>\n'],
      ['for i in 1; do :; true; false; done; echo $?', '1\n'],
      ["for i in 1; do echo -e 'a\\tb'; printf '%d\\n' 07; done", 'a\tb\n7\n'],
    ]
    try {
      for (const [line, expected] of lines) {
        const result = await ws.shell(line)
        expect(DEC.decode(result.stdout), line).toBe(expected)
        expect(DEC.decode(result.stderr), line).toBe('')
      }
    } finally {
      await ws.close()
    }
  })

  it('runs a function call itself', async () => {
    // The body runs in the shell on the call's words: no list goes to the
    // host, and `$_` holds the call's last word after it.
    const step = vi.spyOn(ShellTask.prototype, 'step')
    const ws = new Workspace({})
    try {
      const result = await ws.shell(
        'f() { r=$(( $1 * 2 )); echo "$#:$1:$*"; }; for i in 1 2; do f $i z; done; echo "$r:$_"',
      )
      expect(DEC.decode(result.stdout)).toBe('2:1:1 z\n2:2:2 z\n4:z\n')
      const runs = step.mock.results.filter((r) => (r.value as Ask | null)?.[0] === 'run')
      expect(runs).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('reads the lines that arrived itself', async () => {
    // The host runs the first read, which waits for the input, and the last,
    // which finds its end; the shell takes the lines between.
    const step = vi.spyOn(ShellTask.prototype, 'step')
    const ws = new Workspace({})
    try {
      const result = await ws.shell(
        "printf '%s\\n' 'a 1 x' 'b 2' '' 'c 3' | while read k v; do echo \"$k=$v\"; done",
      )
      expect(DEC.decode(result.stdout)).toBe('a=1 x\nb=2\n=\nc=3\n')
      const runs = step.mock.results
        .map((r) => r.value as Ask | null)
        .filter((ask): ask is Extract<Ask, { 0: 'run' }> => ask?.[0] === 'run')
      expect(runs.map((ask) => ask[2])).toEqual([0, 0])
    } finally {
      await ws.close()
    }
  })

  it('runs a substitution itself', async () => {
    // Its statements run in a child shell, so nothing they assign is seen
    // after it; one that cannot run there sends the whole statement to the
    // host.
    const step = vi.spyOn(ShellTask.prototype, 'step')
    const ws = new Workspace({})
    const runs = (): number =>
      step.mock.results.filter((r) => (r.value as Ask | null)?.[0] === 'run').length
    try {
      const result = await ws.shell(
        'f() { n=$(( $1 * 2 )); echo $n; }; n=0; ' +
          'for i in 1 2; do x=$(f $i); echo "$n $x $(false) $?"; done',
      )
      expect(DEC.decode(result.stdout)).toBe('0 2  1\n0 4  1\n')
      expect(runs()).toBe(0)
      const hosted = await ws.shell('for i in 1; do x=$(echo $i | cat); done; echo $x')
      expect(DEC.decode(hosted.stdout)).toBe('1\n')
      expect(runs()).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('runs a call whole when a statement of its body needs the host', async () => {
    // A word that expands to a pattern sends the call to the host, what the
    // statements before it did in the loop undone.
    const step = vi.spyOn(ShellTask.prototype, 'step')
    const ws = new Workspace({})
    try {
      const result = await ws.shell(
        'f() { n=$(( n + 1 )); x=$1; echo $x; y=$#; }; ' +
          'for i in \'q*\'; do f "$i" b; done; echo $n $x $y',
      )
      expect(DEC.decode(result.stdout)).toBe('q*\n1 q* 2\n')
      const runs = step.mock.results
        .map((r) => r.value as Ask | null)
        .filter((ask): ask is Extract<Ask, { 0: 'run' }> => ask?.[0] === 'run')
        .map((ask) => ask[5])
      expect(runs).toEqual([0])
    } finally {
      await ws.close()
    }
  })

  it('stops a loop whose reader left at its next landing', async () => {
    // Nothing but the pipe ends the loop: once head has its line, the next
    // landing finds the reader gone, as bash's loop dies of SIGPIPE.
    const ws = new Workspace({})
    try {
      const result = await ws.shell('while :; do echo y; done | head -n 1; echo "${PIPESTATUS[@]}"')
      expect(DEC.decode(result.stdout)).toBe('y\n141 0\n')
    } finally {
      await ws.close()
    }
  })

  // The count an unassigned SECONDS reads starts with the session's shell, so
  // a later top-level line counts on from it.
  it("counts SECONDS from the session's first line", async () => {
    const clock = new ManualClock(1_000_000)
    const ws = new Workspace({}, { clock, systemTime: '2026-01-01T00:00:00Z' })
    try {
      await ws.shell('true')
      clock.advance(5)
      const result = await ws.shell('echo $SECONDS')
      expect(DEC.decode(result.stdout)).toBe('5\n')
    } finally {
      await ws.close()
    }
  })
})
