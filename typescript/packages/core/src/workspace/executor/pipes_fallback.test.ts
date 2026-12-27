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
import { expect, it, vi } from 'vitest'
import type * as asyncContextModule from '../../utils/async_context.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

// A browser's branch under node's test runner: no task isolation, so nobody
// can tell which command reads a pipe that several do.
vi.mock('../../utils/async_context.ts', async (importOriginal) => {
  const real = await importOriginal<typeof asyncContextModule>()
  return {
    ...real,
    asyncContextIsolatesTasks: false,
    createAsyncContext<T>() {
      return new real.FallbackStorage<T>()
    },
  }
})

const GONE = 'until [ -s last ] && ! kill -0 $(cat last) 2>/dev/null; do sleep 0.01; done'
const LAST = 'echo $BASHPID > last'
const LATE = `{ ${LAST}; until [ -e go ]; do sleep 0.01; done; head -c 1 >/dev/null; }`
const FEED = `echo a; echo b; : > go; ${GONE}; echo c`
const JOB = `{ echo a; echo b; : > go; (${GONE}; echo c) & }`

it.each([
  [
    'another command keeps its input',
    'f() { { echo x; echo y; until [ -e done ]; do sleep 0.01; done; } | cat | ' +
      `{ ${LAST}; head -n 1 >/dev/null; } & cat "$1"; : > done; wait; }; ` +
      `f <(echo a; ${GONE}; echo b; echo c)`,
    'a\nb\nc\n',
  ],
  ['tee -p gets what a job writes', `${JOB} | tee -p all | ${LATE}; cat all`, 'a\nb\nc\n'],
  [
    'so does a group that reads on',
    `${JOB} | { echo hi; cat > all; } | ${LATE}; cat all`,
    'a\nb\nc\n',
  ],
  ['a silent job holds no line', '{ sleep 60 & echo a; echo b; } | cat | head -n 1', 'a\n'],
  [
    "a stage's one command goes on past its reader",
    `{ ${FEED}; } | cat | ${LATE}; echo "\${PIPESTATUS[*]}"`,
    '0 141 0\n',
  ],
  [
    'one of a group ends with its reader',
    `{ ${FEED}; } | { cat; } | ${LATE}; echo "\${PIPESTATUS[*]}"`,
    '141 0 0\n',
  ],
])(
  'without task isolation, %s',
  async (_name, line, said) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`cd /data; ${line}`)
      expect(io.stdoutText).toBe(said)
    } finally {
      await ws.close()
    }
  },
  10_000,
)
