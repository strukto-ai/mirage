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

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { makeEnv, BACKENDS } from '../../../../tests/fixtures/backend_env.ts'

const ENC = new TextEncoder()

const CHECKSUMS: [string, string][] = [
  ['md5sum', 'md5'],
  ['sha1sum', 'sha1'],
  ['sha256sum', 'sha256'],
  ['sha384sum', 'sha384'],
  ['sha512sum', 'sha512'],
]

function hex(algo: string, data: Uint8Array): string {
  return createHash(algo).update(data).digest('hex')
}

describe.each(BACKENDS)('checksums (%s backend)', (kind) => {
  it.each(CHECKSUMS)('%s digest matches node crypto', async (cmd, algo) => {
    const env = makeEnv(kind)
    try {
      const payload = ENC.encode('hello\nworld\n')
      env.createFile('f.txt', payload)
      const out = await env.run(`${cmd} /data/f.txt`)
      expect(out).toBe(`${hex(algo, payload)}  /data/f.txt\n`)
    } finally {
      await env.cleanup()
    }
  })

  it.each(CHECKSUMS)('%s hashes stdin', async (cmd, algo) => {
    const env = makeEnv(kind)
    try {
      const payload = ENC.encode('piped bytes\n')
      const out = await env.run(cmd, payload)
      expect(out).toBe(`${hex(algo, payload)}  -\n`)
    } finally {
      await env.cleanup()
    }
  })

  it.each(CHECKSUMS)('%s -c verifies checksums', async (cmd) => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\n'))
      const sums = await env.run(`${cmd} /data/f.txt`)
      env.createFile('sums.txt', ENC.encode(sums))
      const result = await env.run(`${cmd} -c /data/sums.txt`)
      expect(result).toBe('/data/f.txt: OK\n')
    } finally {
      await env.cleanup()
    }
  })
})

describe.each(BACKENDS)('sha256sum (%s backend)', (kind) => {
  it('sha256sum -c verifies checksums', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello\n'))
      const checksums = await env.run('sha256sum /data/f.txt')
      env.createFile('sums.txt', ENC.encode(checksums))
      const result = await env.run('sha256sum -c /data/sums.txt')
      expect(result).toContain('OK')
    } finally {
      await env.cleanup()
    }
  })

  it('supports tagged and binary NUL-terminated output', async () => {
    const env = makeEnv(kind)
    try {
      expect(await env.run('sha256sum --tag', ENC.encode('abc'))).toMatch(/^SHA256 \(-\) = /)
      expect(await env.run('sha256sum -b -z', ENC.encode('abc'))).toMatch(/ \*-\0$/)
    } finally {
      await env.cleanup()
    }
  })
})
