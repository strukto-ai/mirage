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

import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { unstable_dev, type Unstable_DevWorker } from 'wrangler'

// A Worker that left the `monty` entry out, in workerd: its config may
// still name a monty machine, and python3 says which import carries it.

let worker: Unstable_DevWorker

interface Answer {
  readonly exit: number
  readonly stdout: string
  readonly stderr: string
}

async function shell(command: string): Promise<Answer> {
  const response = await worker.fetch('http://bare.test/', { method: 'POST', body: command })
  expect(response.status).toBe(200)
  return (await response.json()) as Answer
}

beforeAll(async () => {
  worker = await unstable_dev(fileURLToPath(new URL('./bundle_bare.ts', import.meta.url)), {
    config: fileURLToPath(new URL('./bundle_bare.toml', import.meta.url)),
    experimental: { disableExperimentalWarning: true },
    logLevel: 'error',
  })
}, 120_000)

afterAll(async () => {
  await worker.stop()
})

it('runs the shell without monty', async () => {
  expect(await shell('echo ok')).toEqual({ exit: 0, stdout: 'ok\n', stderr: '' })
})

it('names the import when python3 runs in a Worker without monty', async () => {
  expect(await shell("python3 -c 'print(1)'")).toEqual({
    exit: 127,
    stdout: '',
    stderr:
      "python3: monty runtime is not in this Worker: import '@struktoai/mirage-cloudflare/monty' in its entry module\n",
  })
})
