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

import { FIND } from '../../src/core/posix/constants.ts'
import { treeCommand } from '../../src/core/posix/fs/stat.ts'
import { materialize, type ByteSource } from '../../src/io/types.ts'
import {
  CGROUP_LINE,
  CGROUP_MARK,
  CHECK_LINE,
  CHECK_MARK,
  DOCTOR_LINE,
  RUN_PROGRAM_AT,
  RUN_WRAPPER_JOINED,
  isRun,
} from '../../src/machine/constants.ts'
import { MachineHandle } from '../../src/machine/handle.ts'
import type { OutputFn, RunAnswer, RunResult } from '../../src/runtime/types.ts'
import { shellJoin } from '../../src/shell/join.ts'
import { failed, ok } from './machine.ts'
import { FakeFiles } from './machine_files.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const LOOKUP = /^(command -v|which|type) ([\w.-]+)$/

export interface WakeCounts {
  connects: number
  execs: number
  idleResets: number
}

/** The diagnostic GNU find prints when it skips a link to its parent. */
function loopComplaint(folder: string, link: string): string {
  return (
    `find: File system loop detected; '${folder}/${link}' is part of ` +
    `the same file system loop as '${folder}'.\n`
  )
}

/** A transport for testing a machine that starts or resumes on connect. */
export class SpyMachine extends MachineHandle {
  static override readonly provider = 'spy'
  override readonly startsOnConnect = true
  protected override readonly pauses = true

  private readonly files: FakeFiles
  private readonly programPaths: ReadonlyMap<string, string>
  private readonly loops: Readonly<Record<string, string>>
  private instanceId: string
  private asleep = false
  private connects = 0
  private execs = 0
  private idleResets = 0

  constructor(
    name: string,
    {
      files,
      programs,
      loops = {},
      captures = ['@external'],
      instanceId = 'sbx-1',
    }: {
      files: Record<string, string>
      programs: Readonly<Record<string, string>>
      loops?: Readonly<Record<string, string>>
      captures?: readonly string[]
      instanceId?: string
    },
  ) {
    super(name, { captures })
    this.files = new FakeFiles(files, Object.keys(programs))
    this.programPaths = new Map(Object.entries(programs))
    this.loops = loops
    this.instanceId = instanceId
  }

  override get instance(): string {
    return this.instanceId
  }

  override connect(): Promise<void> {
    this.connects += 1
    this.reached = true
    return Promise.resolve()
  }

  protected override async execArgv(
    argv: readonly string[],
    stdin: ByteSource | null,
    _env: Record<string, string>,
    _cwd: string,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    this.execs += 1
    const wrapped = isRun(argv)
    const joined = wrapped && argv[2] === RUN_WRAPPER_JOINED
    const run = wrapped ? argv.slice(RUN_PROGRAM_AT) : argv
    const line = run[0] === '/bin/sh' && run[1] === '-c' ? (run[2] ?? '') : shellJoin(run)
    const data = stdin === null ? null : await materialize(stdin)
    const done = this.reply(line, data)
    if (done.stdout.length > 0) await output(done.stdout)
    if (done.stderr.length > 0) await (joined ? output : errors)(done.stderr)
    return { exitCode: done.exitCode }
  }

  private reply(line: string, data: Uint8Array | null): RunAnswer {
    if (line === CGROUP_LINE) return ok(`${CGROUP_MARK}\n`)
    if (line === CHECK_LINE) return ok(`${CHECK_MARK}\n`)
    if (line === DOCTOR_LINE) return ok('D system Linux\nD cgroup rw\nD sudo root\n')
    if (line.includes('for p in /proc/[0-9]*')) return ok()

    const lookup = line.startsWith('if [ -x /bin/bash ]; then exec /bin/bash -c ')
      ? line.split('; fi; exec /bin/sh -c ')[1]?.replace(/^['"]|['"]$/g, '')
      : line
    const match = LOOKUP.exec(lookup ?? '')
    const [command, name] = match?.slice(1) ?? []
    if (name !== undefined) {
      const path = this.programPaths.get(name)
      if (path === undefined) return failed('')
      return ok(command === 'type' ? `${name} is ${path}\n` : `${path}\n`)
    }

    const done = this.files.answer(line, data)
    if (!line.startsWith(`${FIND} `)) return done
    const stdout = ENC.encode(DEC.decode(done.stdout).replaceAll(/(^|\0)f 644 /g, '$1f 755 '))
    for (const [folder, link] of Object.entries(this.loops)) {
      if (line === treeCommand(folder + '/' + link, 0))
        return failed("find: '" + folder + '/' + link + "': Too many levels of symbolic links\n")
      if (line === treeCommand(folder, 1) || line === treeCommand(folder, null))
        return { stdout, stderr: ENC.encode(loopComplaint(folder, link)), exitCode: 1 }
    }
    return { ...done, stdout }
  }

  protected override stale(): boolean {
    return this.asleep
  }

  protected override slept(): void {
    this.idleResets += 1
    this.asleep = false
    super.slept()
  }

  pauseIdle(): void {
    this.asleep = true
  }

  recreate(instanceId: string): void {
    this.instanceId = instanceId
    this.asleep = false
    super.slept()
  }

  counts(): WakeCounts {
    return { connects: this.connects, execs: this.execs, idleResets: this.idleResets }
  }

  get ranLines(): readonly string[] {
    return this.files.ran
  }

  zero(): void {
    this.connects = 0
    this.execs = 0
    this.idleResets = 0
    this.files.ran.length = 0
  }
}
