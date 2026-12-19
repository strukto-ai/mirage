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

import { describe, expect, it } from 'vitest'
import { PLAIN_TRAITS, type ProcessTraits } from '../../../../execution/process/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { wrapperTraits } from './wrapper.ts'

const DEC = new TextDecoder()

describe('wrapperTraits', () => {
  const traits = (over: Partial<ProcessTraits>): ProcessTraits => ({ ...PLAIN_TRAITS, ...over })

  it.each([
    ['nice', ['gcc'], 0, traits({ niceness: 10, wrappers: ['nice'] }), ''],
    ['nice', ['-n', '5', 'gcc'], 2, traits({ niceness: 5, wrappers: ['nice', '-n', '5'] }), ''],
    [
      'nice',
      ['-n', '-5', 'gcc'],
      2,
      traits({ wrappers: ['nice', '-n', '-5'] }),
      'nice: cannot set niceness: Permission denied\n',
    ],
    ['nohup', ['gcc'], 0, traits({ ignores: new Set([1]), wrappers: ['nohup'] }), ''],
    ['setsid', ['-w', 'gcc'], 1, traits({ leads: true, wrappers: ['setsid', '-w'] }), ''],
    ['stdbuf', ['-oL', 'gcc'], 1, traits({ wrappers: ['stdbuf', '-oL'] }), ''],
  ] as [string, string[], number, ProcessTraits, string][])(
    '%s %j changes the traits of its program',
    (name, args, at, worn, warned) => {
      expect(wrapperTraits(name, args, at, PLAIN_TRAITS)).toEqual([worn, warned])
    },
  )

  it('never sets the niceness past 19', () => {
    const [worn] = wrapperTraits('nice', ['-n', '9', 'gcc'], 2, traits({ niceness: 15 }))
    expect(worn.niceness).toBe(19)
  })
})

it('a nohup job survives a hangup', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
  try {
    const io = await ws.shell(
      'nohup sleep 3 & p=$!; sleep 0.2; kill -HUP $p; sleep 0.2; ' +
        'kill -0 $p && echo alive; kill $p; wait $p; echo rc=$?',
    )
    expect(DEC.decode(io.stdout)).toBe('alive\nrc=143\n')
  } finally {
    await ws.close()
  }
})

it.each([
  ['nice nice', '10\n'],
  ['nice sh -c nice', '10\n'],
  ["nice -n 3 sh -c 'nice -n 2 nice'", '5\n'],
  ['nohup nice -n 4 nice', '4\n'],
  ['nice -n 15 nice -n 9 nice', '19\n'],
])('nice prints the niceness its wrappers gave it: %s', async (line, out) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
  try {
    expect(DEC.decode((await ws.shell(line)).stdout)).toBe(out)
  } finally {
    await ws.close()
  }
})

it.each([
  ['nohup /data/run.sh', "nohup: failed to run command '/data/run.sh': Permission denied\n", 126],
  ['nice /data/run.sh', "nice: '/data/run.sh': Permission denied\n", 126],
  [
    'stdbuf -oL /data/run.sh',
    "stdbuf: failed to run command '/data/run.sh': Permission denied\n",
    126,
  ],
  ['setsid /data/run.sh', 'setsid: failed to execute /data/run.sh: Permission denied\n', 126],
  ['ionice -c 3 /data/run.sh', 'ionice: failed to execute /data/run.sh: Permission denied\n', 126],
  [
    'nohup /data/none.sh',
    "nohup: failed to run command '/data/none.sh': No such file or directory\n",
    127,
  ],
  ['nice /data/none.sh', "nice: '/data/none.sh': No such file or directory\n", 127],
] as [string, string, number][])(
  'names itself when a path cannot run: %s',
  async (line, err, code) => {
    // The wrapper hands a slash path to the loader itself, so the refusal is
    // in its own words, as for a name PATH does not hold.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      await ws.shell("printf 'echo ran\\n' > /data/run.sh")
      const io = await ws.shell(line)
      expect([DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]).toEqual(['', err, code])
    } finally {
      await ws.close()
    }
  },
)

it("leaves the job alone where a shell's inner wrapper runs", async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
  try {
    // The job marks the file once its inner nohup has run; a job that ignored
    // the HUP would sleep on and end with 0.
    const io = await ws.shell(
      "nice -n 0 sh -c 'nohup sleep 0; echo ready; : > /data/up; sleep 3' & p=$!; " +
        'until [ -e /data/up ]; do sleep 0.05; done; kill -HUP $p; wait $p; echo rc=$?',
    )
    expect(DEC.decode(io.stdout)).toBe('ready\nrc=129\n')
  } finally {
    await ws.close()
  }
})
