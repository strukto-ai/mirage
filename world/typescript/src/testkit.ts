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

import { spawn } from 'node:child_process'
import type { ChildProcessByStdio } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { ANNOUNCE_RE } from './engine/announce.ts'
import type { JsonValue } from './engine/types.ts'
import { PACKAGE, TSX, serveArgv } from './paths.ts'

// What a selftest reports with, and how it starts a sim as a process. One
// suite runs per process, so one count serves whichever is loaded.
let checks = 0

export function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`selftest failed: ${name} ${detail}`)
}

export function eq(name: string, got: JsonValue | undefined, want: JsonValue | undefined): void {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(name, a === b, a === b ? a : `got ${a} want ${b}`)
}

// A check made of assertions: it holds when `body` returns.
export function asserts(name: string, body: () => void): void {
  body()
  check(name, true)
}

export function passed(suite: string): void {
  process.stdout.write(`${suite} selftest: ${String(checks)} checks passed\n`)
}

// A point one side waits at until the other lets it through.
export function gate(): { wait: Promise<void>; release: () => void } {
  let release = (): void => {
    throw new Error('gate not initialized')
  }
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

export type Server = ChildProcessByStdio<Writable | null, Readable, Readable>

export function serving(service: string, ...args: string[]): Server {
  return spawn(TSX, serveArgv(service, '--port', '0', ...args), {
    cwd: PACKAGE,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

// The seconds a server has to announce itself.
const START_SECONDS = 20

// The first `count` lines a server announces itself with. One that ends before
// them, or is not done in time and so is stopped, fails with what it said on
// stderr.
export async function announced(
  child: Server,
  count = 1,
  seconds = START_SECONDS,
): Promise<{ lines: string[]; stderr: () => string }> {
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  const closed = once(child, 'close')
  const late = AbortSignal.timeout(seconds * 1000)
  const lines: string[] = []
  for await (const line of createInterface({ input: child.stdout, signal: late })) {
    lines.push(line)
    if (lines.length === count) break
  }
  if (lines.length < count) {
    if (late.aborted) {
      child.kill()
      throw new Error(`server did not announce within ${String(seconds)} s\n${err}`)
    }
    const [code] = (await closed) as [number | null]
    throw new Error(`server exited ${String(code)} before announcing\n${err}`)
  }
  // Leaving the loop paused the pipe, and a full one would block the server.
  child.stdout.resume()
  return { lines, stderr: () => err }
}

export function urlIn(lines: string[], token: string): string {
  return (lines.find((line) => line.startsWith(`${token}=`)) ?? '').slice(token.length + 1)
}

export interface Sim {
  child: Server
  endpoint: string
  stderr: () => string
}

// The sim a server is, once it has announced its endpoint.
export async function simOf(child: Server): Promise<Sim> {
  const { lines, stderr } = await announced(child)
  const first = lines[0] ?? ''
  if (!ANNOUNCE_RE.test(first)) child.kill()
  check('announce line matches ANNOUNCE_RE', ANNOUNCE_RE.test(first), first)
  return { child, endpoint: first.slice(first.indexOf('=') + 1), stderr }
}
