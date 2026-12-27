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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { BackendClient } from '../../../core/api/base.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { PipeConsole } from '../../../shell/console/pipe.ts'
import { Channel } from '../../../shell/console/types.ts'
import { PathSpec } from '../../../types.ts'
import { Files } from '../../../workspace/files.ts'
import { BUILDERS } from './builders/index.ts'
import { GENERIC_COMMANDS, generic, genericReading } from './factory.ts'

const DEC = new TextDecoder()

describe('GENERIC_COMMANDS', () => {
  it('has every builder whatever the backend lacks', () => {
    // A backend without the write-side functions still gets the whole
    // family: `gzip -c`, `tar -t` and `split -n 1/2` only read, and a line
    // that writes is refused at the missing function instead of the command
    // being absent.
    expect(new Set(GENERIC_COMMANDS.map((c) => c.name))).toEqual(
      new Set(BUILDERS.map((b) => b.name)),
    )
    expect(new Set(GENERIC_COMMANDS.map((c) => c.vfs))).toEqual(new Set([null]))
  })

  it('hands back the shared command', () => {
    expect(generic('grep')).toBe(GENERIC_COMMANDS.require('grep'))
  })

  it('registers a copy for one backend', () => {
    const ls = generic('ls', { vfs: 'airtable' })
    expect([ls.name, ls.vfs]).toEqual(['ls', 'airtable'])
    expect(ls).not.toBe(generic('ls'))
    expect(ls.spec).toEqual(generic('ls').spec)
    const cat = genericReading('cat', { vfs: 'ram', stream: () => null })
    expect([cat.name, cat.vfs]).toEqual(['cat', 'ram'])
  })

  it('refuses a name no builder has', () => {
    expect(() => generic('lss')).toThrow(/no generic command named 'lss'/)
    expect(() => generic('lss', { vfs: 'fake' })).toThrow(/no generic command named 'lss'/)
    expect(() => genericReading('lss', { vfs: 'fake' })).toThrow(/no generic command named 'lss'/)
  })

  it('refuses outside a workspace', async () => {
    // A builder reads and writes only through the session's files.
    const result = await generic('cat').fn({} as BackendClient, [PathSpec.fromStrPath('/a')], [], {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
    })
    expect(result?.[1].exitCode).toBe(1)
    expect(DEC.decode(await materialize(result?.[1].stderr ?? null))).toBe(
      'cat: no workspace files\n',
    )
  })

  it.each([
    [{}, true],
    [{ merge: true }, false],
    [{ check: true }, false],
  ])('marks the sort input pipe only when it sorts all of stdin (%o)', async (flags, drains) => {
    const pipe = new PipeConsole()
    const writer = pipe.pipeFor(Channel.STDOUT)
    const sort = async (): Promise<string> => {
      const result = await generic('sort').fn({} as BackendClient, [], [], {
        stdin: new SharedInput(pipe.stream()),
        flags,
        cwd: PathSpec.fromStrPath('/'),
        vfs: new Files(() => Promise.resolve([null, new IOResult()])),
      })
      return DEC.decode(await materialize(result?.[0] ?? null))
    }
    const task = sort()
    await writer?.asked()
    expect(writer?.drainsToEof).toBe(drains)
    await pipe.emit(Channel.STDOUT, new TextEncoder().encode('a\nb\n'))
    pipe.end()
    expect(await task).toBe('check' in flags ? '' : 'a\nb\n')
    expect(writer?.drainsToEof).toBe(false)
  })

  it.each(['complete', 'invalid', 'cancel'])(
    'marks the wc input pipe only while counting stdin (%s)',
    async (outcome) => {
      const invalid = outcome === 'invalid'
      const controller = new AbortController()
      const pipe = new PipeConsole()
      const writer = pipe.pipeFor(Channel.STDOUT)
      const flags = invalid ? { bytes: true, total: 'bogus' } : { bytes: true }
      const task = generic('wc').fn({} as BackendClient, [], [], {
        stdin: new SharedInput(pipe.stream()),
        signal: controller.signal,
        flags,
        cwd: PathSpec.fromStrPath('/'),
        vfs: new Files(() => Promise.resolve([null, new IOResult()])),
      })
      if (!invalid) {
        await writer?.asked()
        expect(writer?.drainsToEof).toBe(true)
      }
      if (outcome === 'cancel') controller.abort()
      await pipe.emit(Channel.STDOUT, new TextEncoder().encode('abc'))
      pipe.end()
      if (outcome === 'cancel') {
        await expect(task).rejects.toThrow()
        expect(writer?.drainsToEof).toBe(false)
        return
      }
      const result = await task
      expect(writer?.drainsToEof).toBe(false)
      expect(result?.[1].exitCode).toBe(invalid ? 1 : 0)
      expect(DEC.decode(await materialize(result?.[0] ?? null))).toBe(invalid ? '' : '3\n')
    },
  )

  it('covers every generic writer with the write policy', () => {
    const fixture = new URL(
      '../../../../../../../integ/fixtures/write/commands.json',
      import.meta.url,
    )
    const names = GENERIC_COMMANDS.filter((c) => c.write)
      .map((c) => c.name)
      .sort()
    expect(names).toEqual(JSON.parse(readFileSync(fixture, 'utf8')))
  })
})
