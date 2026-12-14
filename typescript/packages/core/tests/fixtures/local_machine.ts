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
import { mkdirSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { materialize, type ByteSource } from '../../src/io/types.ts'
import { CGROUP_LINE } from '../../src/machine/constants.ts'
import { MachineHandle } from '../../src/machine/handle.ts'
import type { OutputFn, RunResult } from '../../src/runtime/types.ts'

/** The guest built from this checkout; `cargo build -p mirage-fuse` makes it. */
export const GUEST_FUSE =
  process.env.MIRAGE_FUSE_BIN ??
  new URL('../../../../../rust/target/debug/mirage-fuse', import.meta.url).pathname

/**
 * Make a cgroup folder under `base` that reads as an empty, thawed group,
 * for a guest on a host with no cgroup filesystem; returns its path.
 */
export function idleCgroup(base: string): string {
  const cgroup = join(base, 'cgroup')
  mkdirSync(cgroup)
  writeFileSync(join(cgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')
  writeFileSync(join(cgroup, 'cgroup.freeze'), '0\n')
  return cgroup
}

/**
 * A machine whose runs are subprocesses of this host, with `home` as their
 * HOME. Its runs join no cgroup on any host: the guest's groups are the
 * folder `idleCgroup` makes, so the probe of the host's own (`CGROUP_LINE`)
 * answers that there are none.
 */
export class LocalMachine extends MachineHandle {
  static override readonly provider = 'localbox'
  execs = 0
  readonly lines: string[] = []
  /** A guest crash point the next supervised runs abort at, as a kill would. */
  fail: string | null = null

  constructor(readonly home: string) {
    super('local')
  }

  connect(): Promise<void> {
    return Promise.resolve()
  }

  override execLine(
    line: string,
    stdin: ByteSource | null,
    env: Record<string, string>,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }> {
    this.lines.push(line)
    if (line === CGROUP_LINE) {
      return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() })
    }
    return super.execLine(line, stdin, env, cwd, signal)
  }

  protected override async execArgv(
    argv: readonly string[],
    stdin: ByteSource | null,
    env: Record<string, string>,
    cwd: string,
    output: OutputFn,
    errors: OutputFn,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    this.execs += 1
    const child = spawn(argv[0] ?? '', argv.slice(1), {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: this.home,
        ...(this.fail === null ? {} : { MIRAGE_SYNC_FAIL: this.fail }),
        ...env,
      },
      ...(signal === undefined ? {} : { signal }),
    })
    const pump = async (stream: NodeJS.ReadableStream, sink: OutputFn): Promise<void> => {
      for await (const chunk of stream) await sink(new Uint8Array(chunk as Buffer))
    }
    // An aborted spawn reports the abort here; its close still ends the run.
    child.on('error', () => undefined)
    // A guest that exits without reading its request closes the pipe, so
    // the write fails EPIPE; its exit status says what became of the run.
    child.stdin.on('error', () => undefined)
    const closed = new Promise<number>((resolve) => {
      child.on('close', (code, killed) => {
        resolve(code ?? 128 + (killed === null ? 0 : constants.signals[killed]))
      })
    })
    child.stdin.end(stdin === null ? undefined : await materialize(stdin))
    const [exitCode] = await Promise.all([
      closed,
      pump(child.stdout, output),
      pump(child.stderr, errors),
    ])
    return { exitCode }
  }
}
