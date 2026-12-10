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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureLogs } from '../test-utils.ts'
import { configureLogging, getLogger, type LogSink } from './log.ts'

const restores: (() => void)[] = []

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
  vi.restoreAllMocks()
})

function configure(...args: Parameters<typeof configureLogging>): void {
  const previous = configureLogging(...args)
  restores.push(() => configureLogging(previous))
}

function recordingSink(): LogSink & { readonly calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    calls,
    debug: (...args) => calls.push(['debug', ...args]),
    info: (...args) => calls.push(['info', ...args]),
    warn: (...args) => calls.push(['warn', ...args]),
    error: (...args) => calls.push(['error', ...args]),
  }
}

describe('getLogger', () => {
  it('hands out one logger per name', () => {
    expect(getLogger('mirage.a')).toBe(getLogger('mirage.a'))
    expect(getLogger('mirage.a').name).toBe('mirage.a')
  })

  // As Python's logging with no handler: debug and info dropped, warnings
  // and errors printed, the message alone.
  it('keeps debug and info off and prints warnings by default', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const logger = getLogger('mirage.default')
    expect([logger.debug, logger.info]).toEqual([undefined, undefined])
    logger.warn?.('stale copy left behind')
    expect(warn).toHaveBeenCalledWith('stale copy left behind')
  })

  it('builds no message for a level that is off', () => {
    const build = vi.fn(() => 'costly')
    getLogger('mirage.lazy').debug?.(build())
    expect(build).not.toHaveBeenCalled()
  })

  it('hands the console the error behind a line', () => {
    const error = new Error('boom')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    getLogger('mirage.failing').warn?.('probe failed', error)
    expect(warn).toHaveBeenCalledWith('probe failed', error)
  })
})

describe('configureLogging', () => {
  it('sends each line to the sink with the logger name and error', () => {
    const sink = recordingSink()
    const error = new Error('gone')
    configure({ level: 'debug', sink })
    getLogger('mirage.workspace.executor.redirect').debug?.('redirect probe found nothing')
    getLogger('mirage.cache').error?.('cache fill refused', error)
    expect(sink.calls).toEqual([
      ['debug', 'redirect probe found nothing', { logger: 'mirage.workspace.executor.redirect' }],
      ['error', 'cache fill refused', { logger: 'mirage.cache', error }],
    ])
  })

  // Python's logger hierarchy: a level set for a dotted name covers every
  // name under it, and the longest matching name wins.
  it('lets a dotted name set the level for everything under it', () => {
    const sink = recordingSink()
    configure({ level: 'warn', levels: { mirage: 'error', 'mirage.workspace': 'debug' }, sink })
    expect(getLogger('mirage.workspace.executor.redirect').debug).toBeDefined()
    expect(getLogger('mirage.workspace').debug).toBeDefined()
    expect(getLogger('mirage.workspaces').warn).toBeUndefined()
    expect(getLogger('mirage.vfs.s3').warn).toBeUndefined()
    expect(getLogger('other').warn).toBeDefined()
  })

  it('keeps what a call leaves out and hands back what it replaced', () => {
    const sink = recordingSink()
    const before = configureLogging({ sink })
    restores.push(() => configureLogging(before))
    const replaced = configureLogging({ level: 'info' })
    expect(replaced.sink).toBe(sink)
    expect(getLogger('mirage.kept').info).toBeDefined()
    configureLogging(replaced)
    expect(getLogger('mirage.kept').info).toBeUndefined()
  })
})

describe('captureLogs', () => {
  it('records every level until restored', () => {
    const logs = captureLogs()
    try {
      getLogger('mirage.captured').debug?.('seen')
      expect(logs.records).toEqual([{ name: 'mirage.captured', level: 'debug', message: 'seen' }])
    } finally {
      logs.restore()
    }
    expect(getLogger('mirage.captured').debug).toBeUndefined()
  })
})
