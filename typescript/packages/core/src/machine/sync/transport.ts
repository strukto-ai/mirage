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

import type { RunAnswer } from '../../runtime/types.ts'
import { singleQuote } from '../../utils/quote.ts'
import { GuestChannelLost, type GuestSyncTransport } from './guest_helper.ts'
import { guestArgs, type GuestInstall } from './supervisor.ts'

// The archive format revision the host's codec speaks.
export const GUEST_MSYNC = 1

// Prints the path of the machine's `mirage-fuse` that speaks this host's
// sync archives, Mirage's folder in its home first and then its PATH, and
// the guest's home on the next line; prints nothing, and fails, without one.
export const GUEST_FIND =
  'f=; for c in "${HOME:-/root}/.mirage/bin/mirage-fuse" ' +
  '"$(command -v mirage-fuse 2>/dev/null)"; do ' +
  'case "$("$c" sync --version 2>/dev/null)" in ' +
  `(*" msync ${String(GUEST_MSYNC)}") f=$c; break;; esac; done; ` +
  '[ -n "$f" ] && printf "%s\\n%s\\n" "$f" "${HOME:-/root}/.mirage/sync"'

// Writes its input as Mirage's `mirage-fuse` in the machine's home, whole
// or not at all.
const GUEST_INSTALL =
  'd="${HOME:-/root}/.mirage/bin"; mkdir -p "$d" && cat >"$d/.mirage-fuse.$$" && ' +
  'chmod 755 "$d/.mirage-fuse.$$" && mv -f "$d/.mirage-fuse.$$" "$d/mirage-fuse"'

/** The calls a guest makes on its machine: Mirage's own lines, outside any run queue. */
export interface RawExec {
  execLine(
    line: string,
    stdin: Uint8Array | null,
    env: Record<string, string>,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<RunAnswer>
}

/**
 * Where the machine's guest is, asked once a machine is reached; null when
 * the machine has no `mirage-fuse` that speaks this host's archives.
 * Mirrors Python's `locate_guest`.
 *
 * @param machine the machine's raw exec path.
 * @param signal stops the question.
 */
export async function locateGuest(
  machine: RawExec,
  signal?: AbortSignal,
): Promise<GuestInstall | null> {
  const answer = await machine.execLine(GUEST_FIND, null, {}, '/', signal)
  const [fuse, home] = new TextDecoder().decode(answer.stdout).split('\n')
  if (answer.exitCode !== 0 || fuse === undefined || fuse === '' || home === undefined) return null
  return { fuse, home }
}

/**
 * Put `binary` on the machine as Mirage's `mirage-fuse`, where
 * `locateGuest` looks first: for a build no release carries yet. Mirrors
 * Python's `install_guest`.
 *
 * @param machine the machine's raw exec path.
 * @param binary the build for the machine's system.
 * @param signal stops the upload.
 */
export async function installGuest(
  machine: RawExec,
  binary: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const answer = await machine.execLine(GUEST_INSTALL, binary, {}, '/', signal)
  if (answer.exitCode !== 0) {
    throw new Error(`mirage-fuse install failed: ${new TextDecoder().decode(answer.stderr)}`)
  }
}

/**
 * The guest of one machine reached through the machine's own exec: each
 * control request is one `mirage-fuse sync once`, and each transfer part
 * one line that writes or reads it under the guest's home. Every call is
 * one of Mirage's own lines, so it never waits on a run. Mirrors Python's
 * `MachineGuestTransport`.
 */
export class MachineGuestTransport implements GuestSyncTransport {
  constructor(
    private readonly machine: RawExec,
    private readonly install: GuestInstall,
  ) {}

  async exchange(line: string, signal?: AbortSignal): Promise<string> {
    const words = [this.install.fuse, 'sync', 'once', ...guestArgs(this.install)]
    let answer: RunAnswer
    try {
      answer = await this.machine.execLine(
        words.map(singleQuote).join(' '),
        new TextEncoder().encode(line),
        {},
        '/',
        signal,
      )
    } catch (cause) {
      if (signal?.aborted === true) throw cause
      throw new GuestChannelLost('the guest control line failed', { cause })
    }
    const reply = new TextDecoder().decode(answer.stdout)
    if (
      answer.exitCode !== 0 ||
      !reply.endsWith('\n') ||
      reply.indexOf('\n') !== reply.length - 1
    ) {
      throw new GuestChannelLost(
        `the guest gave no reply (status ${String(answer.exitCode)}): ${new TextDecoder().decode(answer.stderr)}`,
        { status: answer.exitCode },
      )
    }
    return reply
  }

  async upload(id: string, part: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const dir = singleQuote(`${this.install.home}/transfers/${id}`)
    const line =
      `d=${dir}; mkdir -p "$d" && cat >"$d/.${String(part)}.$$" && ` +
      `mv -f "$d/.${String(part)}.$$" "$d/${String(part)}"`
    const answer = await this.machine.execLine(line, bytes, {}, '/', signal)
    if (answer.exitCode !== 0) {
      throw new GuestChannelLost(
        `transfer part upload failed: ${new TextDecoder().decode(answer.stderr)}`,
      )
    }
  }

  async download(id: string, part: number, signal?: AbortSignal): Promise<Uint8Array> {
    const path = singleQuote(`${this.install.home}/transfers/${id}/${String(part)}`)
    const answer = await this.machine.execLine(`cat ${path}`, null, {}, '/', signal)
    if (answer.exitCode !== 0) {
      throw new GuestChannelLost(
        `transfer part download failed: ${new TextDecoder().decode(answer.stderr)}`,
      )
    }
    return answer.stdout
  }
}
