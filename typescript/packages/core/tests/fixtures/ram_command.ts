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

import { GENERIC_COMMANDS } from '../../src/commands/builtin/generic_bind/factory.ts'
import type { Context } from '../../src/commands/config.ts'
import type { IOResult } from '../../src/io/types.ts'
import { onMount } from '../../src/test-utils.ts'
import { PathSpec } from '../../src/types.ts'
import type { RAMVFS } from '../../src/vfs/ram/ram.ts'

interface Operands extends Partial<Pick<Context, 'stdin' | 'flags' | 'env'>> {
  paths?: PathSpec[]
  texts?: string[]
}

/** Invoke a generic command against the mounted filesystem as its handler tests do. */
export async function runRamCommand(
  name: string,
  vfs: RAMVFS,
  { paths = [], texts = [], ...options }: Operands = {},
): Promise<IOResult> {
  const command = GENERIC_COMMANDS.find((cmd) => cmd.name === name && cmd.filetype == null)
  if (command === undefined) throw new Error(`${name} not registered`)
  const result = await onMount(vfs, (files) =>
    command.fn(vfs.accessor, paths, texts, {
      flags: {},
      stdin: null,
      ...options,
      vfs: files,
      cwd: PathSpec.fromStrPath('/'),
    }),
  )
  if (result === null) throw new Error(`${name} returned no result`)
  const [output, io] = result
  io.stdout = output
  return io
}

/** Drain stdout before checking the exit code of a streaming command. */
export async function runTextCommand(name: string, vfs: RAMVFS, operands: Operands = {}) {
  const io = await runRamCommand(name, vfs, operands)
  return { out: await io.stdoutStr(), exitCode: io.exitCode }
}
