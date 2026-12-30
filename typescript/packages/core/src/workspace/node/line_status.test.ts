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

import { open } from '../../../tests/fixtures/judged_lines.ts'
import { afterEach, expect, it } from 'vitest'
import { Outcome } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

const DEC = new TextDecoder()

afterEach(async () => {
  for (const w of open.splice(0)) await w.close()
})

const SUMMARY_SECRET = '/data/secret.txt'

const SUMMARY_CLOSED = { '*': 'deny', ls: 'allow' }

const SUMMARY_SEALED = {
  '*': ['allow', { decision: 'deny', reason: 'sealed', paths: [SUMMARY_SECRET] }],
}

const SUMMARY_NOD = { '*': ['allow', { decision: 'ask', reason: 'nod', paths: [SUMMARY_SECRET] }] }

// A command refused where it stands and a redirect no command owns both
// fail while the rest of the line runs: the summary names the strictest
// of them and exits as the run does, a `;` list with its last command's
// status.
it.each([
  [SUMMARY_CLOSED, 'ls /data', Outcome.ALLOW, ''],
  [SUMMARY_CLOSED, 'f() { ls /data; }; f', Outcome.ALLOW, ''],
  [SUMMARY_CLOSED, 'sort /data/x; sort() { ls /data; }', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, '(sort() { ls /data; }); sort /data/x', Outcome.DENY, 'sort is not allowed'],
  [
    SUMMARY_CLOSED,
    '! ls /data && sort() { ls /data; }; sort /data/x',
    Outcome.DENY,
    'sort is not allowed',
  ],
  [SUMMARY_CLOSED, 'outer() { inner; }; inner() { ls /data; }; outer', Outcome.ALLOW, ''],
  [SUMMARY_CLOSED, 'x=$(sort() { ls /data; }); sort /data/x', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'sort() { ls /data; }; x=$(sort /data/x)', Outcome.ALLOW, ''],
  [SUMMARY_CLOSED, 'sort /data/x; ls /data &', Outcome.DENY, 'sort is not allowed'],
  [
    SUMMARY_CLOSED,
    'case x in a|x) sort /data/x;; *) ls /data;; esac',
    Outcome.DENY,
    'sort is not allowed',
  ],
  [SUMMARY_CLOSED, 'case y in x) sort /data/x;; esac', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'sort /data/x', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'ls /data; sort /data/x', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'sort /data/x; ls /data', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'ls /data | sort', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'sort /data/x && ls /data', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'sort /data/x || ls /data', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_CLOSED, 'if ls /data; then sort /data/x; fi', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_SEALED, '{ cat; } < /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, '> /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, '(cat) < /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'while read l; do :; done < /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'if true; then cat; fi < /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, '> /data/secret.txt; ls /data', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'ls /data && > /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'ls /data\n> /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, '{ cat; } < /data/secret.txt; > /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_CLOSED, '! sort /data/x | ls /data', Outcome.DENY, 'sort is not allowed'],
  [SUMMARY_SEALED, 'cd /data && > secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'cd /data && { cat; } < secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'cd /data/d; (cat) < ../secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_SEALED, 'exec 3< /data/secret.txt', Outcome.DENY, 'sealed'],
  [SUMMARY_NOD, '{ cat; } < /data/secret.txt', Outcome.ASK, 'nod'],
  [SUMMARY_NOD, '{ cat; } < /data/secret.txt; ls /data', Outcome.ASK, 'nod'],
])(
  'summarises %j %j as its strictest part at the run exit',
  async (commands, line, outcome, reason) => {
    const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(w)
    await w.shell(
      "mkdir -p /data/d && printf 'b\\na\\n' > /data/x && printf 's\\n' > /data/secret.txt",
    )
    w.createSession('s', { profile: SessionProfile({ commands }) })
    const said = await w.explain(line, 's')
    expect(w.decisions.pending()).toEqual([])
    const ran = await w.shell(line, { sessionId: 's' })
    expect([said.outcome, said.reason]).toEqual([outcome, reason])
    expect([said.exitCode, said.stderr]).toEqual([ran.exitCode, DEC.decode(ran.stderr)])
  },
)

// The function a body or a substitution names is not in scope where it runs
// (defined later, in a subshell, or only after an earlier call), so that name
// is the tool the closed root refuses, as the run says.
it.each([
  'outer() { sort /data/x; }; outer; sort() { ls /data; }',
  '(sort() { ls /data; }); outer() { sort /data/x; }; outer',
  'outer() { inner /data/x; }; outer; inner() { ls /data; }',
  'outer() { sort /data/x; }; outer; sort() { ls /data; }; outer',
  'outer() { inner /data/x; }; outer; inner() { ls /data; }; outer',
  '(sort() { ls /data; }); ls $(sort /data/x)',
])('lets a function body see the functions defined when it runs: %j', async (line) => {
  const w = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  open.push(w)
  await w.shell("printf 'b\\na\\n' > /data/x")
  w.createSession('s', { profile: SessionProfile({ commands: SUMMARY_CLOSED }) })
  const said = await w.explain(line, 's')
  const ran = await w.shell(line, { sessionId: 's' })
  expect([said.outcome, said.reason]).toEqual([Outcome.DENY, ran.decision?.reason])
})
