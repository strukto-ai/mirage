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
import { type ByteSource, materialize } from '../../../../io/types.ts'
import {
  DEFAULT_READ_TTL,
  FileStat,
  MountMode,
  type PathSpec,
  ReadPolicy,
} from '../../../../types.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { record, startOp } from '../../../../observe/context.ts'
import { Channel } from '../../../../shell/console/index.ts'
import type { JobHandle } from '../../../../execution/job/handle.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

it('ends a follow once its pid is gone', async () => {
  const ws = new Workspace({ '/r': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("printf 'a\\n' > /r/f")
    const io = await ws.shell(
      '(sleep 0.2; echo b >> /r/f) & tail -f -s 0.05 --pid=$! /r/f; echo rc=$?',
    )
    expect(stdoutStr(io)).toBe('a\nb\nrc=0\n')
    const ignored = await ws.shell('tail --pid=1 /r/f')
    expect([stdoutStr(ignored), stderrStr(ignored)]).toEqual([
      'a\nb\n',
      'tail: warning: PID ignored; --pid=PID is useful only when following\n',
    ])
  } finally {
    await ws.close()
  }
})

// A RAM mount whose stat and reads carry a token that changes with the
// content, so `fresh` revalidates the way a stamping backend does.
class Stamped extends RAMVFS {
  override readonly readRevalidatable: boolean = true

  override async stat(path: PathSpec): Promise<FileStat> {
    const row = await super.stat(path)
    return new FileStat({
      name: row.name,
      size: row.size,
      type: row.type,
      fingerprint: String(row.size),
    })
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    const timer = startOp()
    const data = await materialize(await super.read(path, handed, offset, size))
    const whole = await materialize(await super.read(path, handed))
    record('read', path.virtual, 'ram', data.byteLength, timer, {
      fingerprint: String(whole.byteLength),
    })
    return data
  }
}

async function printed(job: JobHandle | null, want: string): Promise<string> {
  let shown = ''
  for (let i = 0; i < 40 && shown !== want; i++) {
    shown = DEC.decode(await job?.console.snapshot(Channel.STDOUT))
    if (shown !== want) await sleep(50)
  }
  return shown
}

describe('a follow prints each append past the file cache', () => {
  // A follow polls at the dispatcher for what the backend holds now: neither the
  // cached body nor the stat the freshness probe kept has the bytes it
  // waits for, under either read policy. Mirrors Python's
  // test_follow_prints_each_append_past_the_file_cache.
  it.each([
    [ReadPolicy.FRESH, 'cold'],
    [ReadPolicy.FRESH, 'warm'],
    [ReadPolicy.BOUNDED, 'cold'],
    [ReadPolicy.BOUNDED, 'warm'],
  ] as const)('%s, %s', async (policy, start) => {
    const ram = new Stamped()
    Object.assign(ram, { cachesReads: true })
    const ws = new Workspace(
      { '/m': ram },
      {
        mode: MountMode.WRITE,
        read: { policy, ttl: DEFAULT_READ_TTL },
      },
    )
    try {
      ram.store.files.set('/log', ENC.encode('l1\n'))
      if (start === 'warm') await ws.shell('cat /m/log')
      await ws.shell('tail -f -s 0.05 /m/log &')
      const job = ws.jobTable.get(1, ws.sessionManager.defaultId)
      expect(await printed(job, 'l1\n')).toBe('l1\n')
      for (const body of ['l1\nl2\n', 'l1\nl2\nl3\n']) {
        ram.store.files.set('/log', ENC.encode(body))
        expect(await printed(job, body)).toBe(body)
      }
      expect((await ws.shell('kill %1')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })
})
