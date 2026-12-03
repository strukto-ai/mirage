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
import { IOResult, materialize } from '../../../../io/types.ts'
import { JobConsole } from '../../../../shell/console/job_console.ts'
import { ExitSignal } from '../../../../shell/errors.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { MountRegistry } from '../../../mount/registry.ts'
import { SessionState } from '../../../session/session.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { handleExecCommand } from './exec.ts'

describe('exec cmd streams', () => {
  it.each([
    ['exec yes | head -n1; echo "${PIPESTATUS[@]}"', 'y\n141 0\n'],
    ['( exec yes ) | head -n1; echo "${PIPESTATUS[@]}"', 'y\n141 0\n'],
    ['{ exec yes; } | head -n1; echo "${PIPESTATUS[@]}"', 'y\n141 0\n'],
    ['f() { exec yes; }; f | head -n2', 'y\ny\n'],
    ["exec sh -c 'echo a >> /data/ran; yes' | head -n1; cat /data/ran", 'y\na\n'],
  ])('%s', async (command, stdout) => {
    // The program writes where the statement writes as it runs, so a
    // reader that stops early stops it (bash 5.2 on debian:stable-slim:
    // `exec yes | head -n1` is `y` and `141 0`).
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const r = await ws.shell(command)
      expect([r.stdoutText, r.exitCode]).toEqual([stdout, 0])
    } finally {
      await ws.close()
    }
  })

  it('hands on returned output unread', async () => {
    // With nowhere to write, what the program returned rides the signal as
    // it is, for the boundary the signal reaches to read.
    const registry = new MountRegistry({}, MountMode.WRITE)
    const session = new SessionState({ sessionId: 's' })
    const seen: (JobConsole | undefined)[] = []
    async function* returned(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(new TextEncoder().encode('out\n'))
    }
    const stream = returned()
    const executeFn: ExecuteFn = (_line, opts) => {
      seen.push(opts.sink)
      return Promise.resolve(
        new IOResult({ stdout: stream, stderr: new TextEncoder().encode('err\n'), exitCode: 3 }),
      )
    }
    const raised: unknown = await handleExecCommand(
      ['echo', 'x'],
      session,
      executeFn,
      registry,
    ).catch((thrown: unknown) => thrown)
    expect(raised).toBeInstanceOf(ExitSignal)
    const sig = raised as ExitSignal
    expect(seen).toEqual([undefined])
    expect(sig.stdout).toBe(stream)
    expect([sig.exitCode, new TextDecoder().decode(sig.stderr)]).toEqual([3, 'err\n'])
    expect(new TextDecoder().decode(await materialize(sig.stdout))).toBe('out\n')
    const sink = new JobConsole()
    await handleExecCommand(['echo', 'x'], session, executeFn, registry, null, sink).catch(
      (thrown: unknown) => thrown,
    )
    expect(seen.at(-1)).toBe(sink)
  })
})

// Outputs from bash 5.2 and GNU coreutils 9.7 (debian:stable-slim).
it.each([
  ["printf abc > f; exec < f; stat -c '%F %s' -", 'regular file 3\n', '', 0],
  ['printf abc > f; exec < f; wc -c', '3\n', '', 0],
  ["printf abc > f; exec 3< f; stat -c '%F %s' - <&3", 'regular file 3\n', '', 0],
  ['mkdir d; exec < d; stat -c %F -', 'directory\n', '', 0],
  ['printf abc | { exec 3<&0; stat -c %F - <&3; }', 'fifo\n', '', 0],
  ['printf abc > f; exec < f; test -f /dev/stdin; echo rc=$?', 'rc=0\n', '', 0],
  ["mkdir -m 700 d; exec < d; stat -c '%F %a' -", 'directory 700\n', '', 0],
  [
    'printf abc > f; exec < f; mv f saved; mkdir f; stat -c %F -; test -f /dev/stdin; echo rc=$?; cat',
    'regular file\nrc=0\nabc',
    '',
    0,
  ],
  [
    "printf abc > f; exec < f; rm f; stat -c '%F %s' -; test -f /dev/stdin; echo rc=$?",
    'regular file 3\nrc=0\n',
    '',
    0,
  ],
  [
    "printf abc > f; exec 3< f; mv f g; printf xyzw > f; stat -c '%F %s' - <&3",
    'regular file 3\n',
    '',
    0,
  ],
  ['printf abc > f; touch other; exec < f; rm other; printf def >> f; stat -c %s -', '6\n', '', 0],
  [
    'printf abc > f; exec 3< f; mv f saved; printf def >> saved; stat -c %s - <&3; rm saved; stat -c %s - <&3',
    '6\n6\n',
    '',
    0,
  ],
  [
    "printf abc > f; touch other; exec < f; mv other elsewhere; printf def >> f; chmod 600 f; stat -c '%s %a' -",
    '6 600\n',
    '',
    0,
  ],
])('%s gives the shell what the redirect opened', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
  } finally {
    await ws.close()
  }
})
