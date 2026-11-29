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

describe.each(BACKENDS)('sed (%s backend)', (kind) => {
  it('sed -i anchored substitution on a file matches native', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('anchors_i.txt', ENC.encode('#123\nls\n#456\nfoo bar\n'))
      await env.run("sed -i 's/^#[0-9]*$/#TS/' /data/anchors_i.txt")
      const result = await env.run('cat /data/anchors_i.txt')
      expect(result).toBe('#TS\nls\n#TS\nfoo bar\n')
    } finally {
      await env.cleanup()
    }
  })

  it('sed -i edits file in place', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('hello world\n'))
      await env.run('sed -i s/hello/bye/ /data/f.txt')
      const result = await env.run('cat /data/f.txt')
      expect(result).toContain('bye')
    } finally {
      await env.cleanup()
    }
  })

  it('sed -e applies expression', async () => {
    const env = makeEnv(kind)
    try {
      const data = ENC.encode('hello world\n')
      const result = await env.run('sed -e s/hello/bye/', data)
      expect(result).toContain('bye')
    } finally {
      await env.cleanup()
    }
  })

  it('sed -f runs every command in a script file', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('prog2.sed', ENC.encode('s/hello/HI/\ns/world/EARTH/\n'))
      env.createFile('inf2.txt', ENC.encode('hello world\n'))
      expect(await env.run('sed -f /data/prog2.sed /data/inf2.txt')).toEqual('HI EARTH\n')
    } finally {
      await env.cleanup()
    }
  })
})
