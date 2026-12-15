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
import { PROCESS } from '../constants.ts'
import { JOINED_CHILD } from './constants.ts'
import { guestArgs, supervisorArgv } from './supervisor.ts'
import type {
  GuestInstall,
  GuestTransfer,
  SupervisedRun,
  SyncExecRequest,
  SyncLaunch,
} from './types.ts'

const INSTALL: GuestInstall = { fuse: '/opt/mirage-fuse', home: '/root/.mirage/sync' }
const REQUEST: SyncExecRequest = {
  root: 'work',
  incarnation: 'i1',
  run: 'r1',
  generation: 3,
  epoch: 2,
  head: 7,
  scratch: { exclude: ['node_modules'], include: [] },
}
const RUN: SupervisedRun = { nonce: 'n1', cwd: '/work', tag: 't1', group: '', umask: null }
const ARCHIVE: GuestTransfer = { id: 'x1', parts: 1, size: 10, sha256: 'a'.repeat(64) }

function launchOf(request: SyncExecRequest = REQUEST): SyncLaunch {
  return { install: INSTALL, request, graceSeconds: 5 }
}

function requestOf(argv: readonly string[]): Record<string, unknown> {
  return JSON.parse(argv[argv.indexOf('--request') + 1] ?? '') as Record<string, unknown>
}

describe('supervisorArgv', () => {
  it('runs the program under sync exec with its request', () => {
    const argv = supervisorArgv(launchOf(), RUN, ['make', 'all'])
    expect(argv.slice(0, 5)).toEqual([
      '/opt/mirage-fuse',
      'sync',
      'exec',
      '--home',
      '/root/.mirage/sync',
    ])
    expect(argv.slice(argv.indexOf('--') + 1)).toEqual(['make', 'all'])
    expect(requestOf(argv)).toEqual({
      v: 1,
      root: 'work',
      incarnation: 'i1',
      run: 'r1',
      generation: 3,
      epoch: 2,
      head: 7,
      nonce: 'n1',
      cwd: '/work',
      scratch: { exclude: ['node_modules'], include: [] },
      env: { [PROCESS]: 't1' },
    })
  })

  it('sends what the run settles before its program', () => {
    const request: SyncExecRequest = {
      ...REQUEST,
      ack: { attempt: 'r0', sha256: 'b'.repeat(64), revision: 6 },
      discard: { attempt: 'q0', sha256: 'c'.repeat(64) },
      patch: { base: 6, archive: ARCHIVE },
      freezeMs: 250,
    }
    const run: SupervisedRun = { ...RUN, group: '/cg/t1/n1', umask: 0o22 }
    expect(requestOf(supervisorArgv(launchOf(request), run, ['true']))).toMatchObject({
      ack: { attempt: 'r0', sha256: 'b'.repeat(64), revision: 6 },
      discard_attempt: { attempt: 'q0', sha256: 'c'.repeat(64) },
      patch: { base: 6, archive: ARCHIVE },
      freeze_ms: 250,
      group: '/cg/t1/n1',
      umask: '0022',
    })
  })

  it("joins the program's stderr to its stdout when asked", () => {
    const argv = supervisorArgv(launchOf(), { ...RUN, cwd: '/', joined: true }, ['ls'])
    expect(argv.slice(argv.indexOf('--') + 1)).toEqual([...JOINED_CHILD, 'ls'])
  })
})

describe('guestArgs', () => {
  it("names the guest's cgroups only where they move", () => {
    expect(guestArgs(INSTALL)).toEqual(['--home', '/root/.mirage/sync'])
    expect(guestArgs({ fuse: 'f', home: 'h', cgroupHome: '/cg/home', cgroupRoot: '/cg' })).toEqual([
      '--home',
      'h',
      '--cgroup-home',
      '/cg/home',
      '--cgroup-root',
      '/cg',
    ])
  })
})
