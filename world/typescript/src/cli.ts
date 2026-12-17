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

import { readFileSync, writeFileSync } from 'node:fs'
import { emit, stopWithStdin } from './engine/index.ts'
import type { JsonValue } from './engine/index.ts'
import { SimworldError } from './engine/errors.ts'
import { launch } from './launcher/launch.ts'
import type { Instance } from './launcher/registry.ts'
import { BUILT } from './paths.ts'
import { knownSims, loadService, staleReadmes } from './launcher/registry.ts'
import { scaffold } from './scaffold.ts'

const SHUTDOWN_TIMEOUT_MS = 3_000

// What a checkout adds to the command: the two that write into its source.
const CHECKOUT = `  new <service> --fixture-root <dir>
      Write a new service and its first fixture.
  readme
      Write each service's README.md, its data format, from its schema.
`

const USAGE = `usage: simworld <command>

  serve <service> [--fixture-root <dir>] [--port <n>] [--fixture <name>]
      Run one sim. Prints <SERVICE>_URL=<origin> once it listens. With no
      fixture root it starts on an empty world.
  launch --config <file> [--fixture-root <dir>]
      Run several sims in one process, each on its own port.
  list
      Print the services.
${BUILT ? '' : CHECKOUT}`

// The value a flag names, by position; undefined when the flag is absent.
function valueOf(argv: string[], flag: string): string | undefined {
  const at = argv.indexOf(flag)
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined) throw new SimworldError(`${flag} requires a value`)
  return value
}

// Every argument is one of `flags` followed by its value; anything else is
// refused, for the reason the engine refuses one (port.ts).
function onlyFlags(argv: string[], flags: string[]): void {
  for (let i = 0; i < argv.length; i += 2) {
    const arg = argv[i] ?? ''
    if (!flags.includes(arg)) {
      throw new SimworldError(
        `unexpected argument: ${arg}. This command takes ${flags.join(' and ')}`,
      )
    }
  }
}

async function serveOne(argv: string[]): Promise<void> {
  const [name, ...rest] = argv
  if (name === undefined || name.startsWith('-')) {
    throw new SimworldError(`serve takes a service. Known: ${knownSims().join(', ')}`)
  }
  const service = await loadService(name)
  await service.serve(rest)
}

async function launchAll(argv: string[]): Promise<void> {
  onlyFlags(argv, ['--config', '--fixture-root'])
  const path = valueOf(argv, '--config')
  if (path === undefined) {
    throw new SimworldError('--config <path> is required, naming a JSON map of instances')
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as JsonValue
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SimworldError('config must be a JSON object mapping instance names to specs')
  }
  const ac = new AbortController()
  let started: Instance[] | undefined
  let ending = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    process.exit(0)
  }
  const bye = (): void => {
    if (ending) return
    ending = true
    timer = setTimeout(() => {
      process.exit(0)
    }, SHUTDOWN_TIMEOUT_MS)
    ac.abort()
    if (started !== undefined) {
      void Promise.allSettled(started.map((i) => i.close())).finally(finish)
    }
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
  stopWithStdin(bye)

  try {
    const instances = await launch(raw, emit, valueOf(argv, '--fixture-root'), ac.signal)
    if (ending) {
      await Promise.allSettled(instances.map((i) => i.close()))
      finish()
      return
    }
    started = instances
  } catch (err) {
    if (ending) {
      finish()
      return
    }
    process.off('SIGINT', bye)
    process.off('SIGTERM', bye)
    process.stdin.pause()
    throw err
  }
}

function create(argv: string[]): void {
  const [name, ...rest] = argv
  if (name === undefined || name.startsWith('-'))
    throw new SimworldError('new takes a service name')
  onlyFlags(rest, ['--fixture-root'])
  const root = valueOf(rest, '--fixture-root')
  if (root === undefined) {
    throw new SimworldError(
      '--fixture-root is required: the folder the first fixture is written under',
    )
  }
  for (const path of scaffold(name, root)) process.stdout.write(`wrote ${path}\n`)
  process.stdout.write(
    `\nnext:\n  pnpm run world readme\n  pnpm run world serve ${name} --fixture-root ${root}\n`,
  )
}

async function writeReadmes(argv: string[]): Promise<void> {
  onlyFlags(argv, [])
  for (const { path, text } of await staleReadmes()) {
    writeFileSync(path, text)
    process.stdout.write(`wrote ${path}\n`)
  }
}

const [command, ...argv] = process.argv.slice(2)
if (command === 'serve') await serveOne(argv)
else if (command === 'launch') await launchAll(argv)
else if (command === 'list') process.stdout.write(`${knownSims().join('\n')}\n`)
else if (command === 'new' && !BUILT) create(argv)
else if (command === 'readme' && !BUILT) await writeReadmes(argv)
else if (command === '--help' || command === '-h') process.stdout.write(USAGE)
else {
  process.stderr.write(USAGE)
  process.exit(2)
}
