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

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const DIST_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'bin')
const MIRAGE_BIN = join(DIST_BIN, 'mirage.js')
const MIRAGE_BASH_BIN = join(DIST_BIN, 'mirage-bash.js')
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-compile-cache-'))
  tempDirs.push(dir)
  return dir
}

function cleanEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key === 'NODE_COMPILE_CACHE' ||
      key === 'NODE_DISABLE_COMPILE_CACHE' ||
      key.startsWith('MIRAGE_')
    ) {
      continue
    }
    env[key] = value
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(env, key)
    else env[key] = value
  }
  return env
}

function hasRegularFile(dir: string): boolean {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile()) return true
    if (entry.isDirectory() && hasRegularFile(full)) return true
  }
  return false
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe.each([
  {
    name: 'mirage --help',
    bin: MIRAGE_BIN,
    args: ['--help'],
    status: 0,
    stdoutIncludes: 'Usage: mirage',
    stderr: '',
  },
  {
    name: 'mirage-bash (no args)',
    bin: MIRAGE_BASH_BIN,
    args: [] as string[],
    status: 2,
    stdoutIncludes: '',
    stderr: 'mirage-bash: only -c is supported\n',
  },
])('CLI compile cache: $name', ({ bin, args, status, stdoutIncludes, stderr }) => {
  it('populates the default compile cache under TMPDIR without NODE_COMPILE_CACHE', () => {
    const tmp = makeTempDir()
    const result = spawnSync(process.execPath, [bin, ...args], {
      env: cleanEnv({ TMPDIR: tmp }),
      encoding: 'utf8',
    })
    expect(result.status).toBe(status)
    expect(result.stderr).toBe(stderr)
    if (stdoutIncludes !== '') expect(result.stdout).toContain(stdoutIncludes)
    else expect(result.stdout).toBe('')
    expect(hasRegularFile(join(tmp, 'node-compile-cache'))).toBe(true)
  })

  it('fails open when NODE_COMPILE_CACHE points through a regular file', () => {
    const tmp = makeTempDir()
    const blocker = join(tmp, 'not-a-dir')
    writeFileSync(blocker, '')
    const result = spawnSync(process.execPath, [bin, ...args], {
      env: cleanEnv({ TMPDIR: tmp, NODE_COMPILE_CACHE: join(blocker, 'cache') }),
      encoding: 'utf8',
    })
    expect(result.status).toBe(status)
    expect(result.stderr).toBe(stderr)
    if (stdoutIncludes !== '') expect(result.stdout).toContain(stdoutIncludes)
    else expect(result.stdout).toBe('')
  })

  it('fails open when TMPDIR points to a regular file', () => {
    const tmp = makeTempDir()
    const blocker = join(tmp, 'not-a-dir')
    writeFileSync(blocker, '')
    const result = spawnSync(process.execPath, [bin, ...args], {
      env: cleanEnv({ TMPDIR: blocker }),
      encoding: 'utf8',
    })
    expect(result.status).toBe(status)
    expect(result.stderr).toBe(stderr)
    if (stdoutIncludes !== '') expect(result.stdout).toContain(stdoutIncludes)
    else expect(result.stdout).toBe('')
  })
})
