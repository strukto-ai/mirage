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
import { makeEnv, BACKENDS } from '../../../../tests/fixtures/backend_env.ts'

const ENC = new TextEncoder()

describe.each(BACKENDS)('grep (%s backend)', (kind) => {
  it('grep -r lists file', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\nworld\n'))
      const result = await env.run('grep -r -l hello /data')
      expect(result).toContain('f.txt')
    } finally {
      await env.cleanup()
    }
  })

  it('grep -l lists file', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('a.txt', ENC.encode('hello\n'))
      const result = await env.run('grep -r -l hello /data')
      expect(result).toContain('a.txt')
    } finally {
      await env.cleanup()
    }
  })

  it('grep -q quiet produces no output', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\n'))
      const result = await env.run('grep -q hello /data/f.txt')
      expect(result).toBe('')
    } finally {
      await env.cleanup()
    }
  })

  it('grep -R recursive returns matching line', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\n'))
      const result = await env.run('grep -R hello /data')
      expect(result).toContain('hello')
    } finally {
      await env.cleanup()
    }
  })

  it('grep -H with filename returns match', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\n'))
      const result = await env.run('grep -H hello /data/f.txt')
      expect(result).toBe('/data/f.txt:hello\n')
    } finally {
      await env.cleanup()
    }
  })

  it('grep -r -h suppresses filename', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\n'))
      const result = await env.run('grep -r -h hello /data')
      expect(result).toBe('hello\n')
    } finally {
      await env.cleanup()
    }
  })
})
