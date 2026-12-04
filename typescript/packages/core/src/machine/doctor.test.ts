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
import { MachineName } from '../execution/types.ts'
import type { MachineFinding } from '../execution/machine/types.ts'
import { MIRAGE_FUSE_VERSION } from './constants.ts'
import { doctorFindings, doctorRows } from './doctor.ts'
import { FSPROTO_VERSION } from '../mount/constants.ts'

const BOX = MachineName.parse('docker:box')

function said(rows: Record<string, string> = {}): string {
  const base: Record<string, string> = {
    system: 'Linux',
    sudo: 'root',
    fuse: 'no',
    fusermount: 'no',
    sshfs: 'no',
    'mirage-fuse': 'no',
    uv: 'no',
    npm: 'no',
    curl: 'no',
    wget: 'no',
    packages: 'apt-get',
    macfuse: 'no',
    cgroup: 'ro',
    ...rows,
  }
  return Object.entries(base)
    .map(([key, value]) => `D ${key} ${value}\n`)
    .join('')
}

function shown(found: MachineFinding[]): [string, string, string | null][] {
  return found.map((f) => [f.check, f.state, f.fix])
}

describe('doctorFindings', () => {
  // A message a provider mixed into the line's output is no row of it.
  it("leaves out of the doctor's rows what is no row", () => {
    const text = 'sudo: unable to resolve host box\nD sudo yes\nD packages \n'
    expect([...doctorRows(text)]).toEqual([
      ['sudo', 'yes'],
      ['packages', ''],
    ])
  })

  // A default container as root: sshfs, and the fusermount it brings, come
  // with apt-get at the first mount; the FUSE device is the image's to give,
  // and a read-only cgroup tree leaves a stop to the /proc scan.
  it('serves a default container over ssh once given the device', () => {
    const found = doctorFindings(BOX, said(), 'ssh')
    expect(shown(found)).toEqual([
      ['sshfs', 'missing', null],
      ['/dev/fuse', 'missing', 'give the machine /dev/fuse (docker run --device /dev/fuse)'],
      ['fusermount', 'missing', null],
      ['cgroup', 'missing', null],
    ])
    expect(found[0]?.detail).toBe('installed with apt-get at the first mount')
    expect(found.at(-1)?.detail).toBe('the cgroup tree is read-only, so a stop scans /proc')
  })

  // Without root or sudo, or without a package manager, sshfs is the image's
  // to hold.
  it.each([{ sudo: 'no' }, { packages: '' }])(
    "names the image's fix for sshfs Mirage cannot install (%j)",
    (rows) => {
      const found = doctorFindings(BOX, said({ fuse: 'yes', ...rows }), 'ssh')
      expect(shown(found).slice(0, 3)).toEqual([
        ['sshfs', 'missing', 'apt-get update && apt-get install sshfs'],
        ['/dev/fuse', 'ok', null],
        ['fusermount', 'missing', 'apt-get install fuse3'],
      ])
    },
  )

  // mirage-fuse comes with uv, npm, curl or wget at the first mount; with
  // none, the fix names this release's, so the two hosts speak one fsproto.
  it.each(['uv', 'npm', 'curl', 'wget'])('installs mirage-fuse with %s', (tool) => {
    const found = doctorFindings(BOX, said({ [tool]: `/usr/bin/${tool}` }), 'mirage')
    expect([found[0]?.state, found[0]?.detail, found[0]?.fix]).toEqual([
      'missing',
      `installed with ${tool} at the first mount`,
      null,
    ])
  })
  it("names this release's mirage-fuse for a machine that cannot install it", () => {
    const bare = doctorFindings(BOX, said(), 'mirage')
    expect([bare[0]?.check, bare[0]?.fix]).toEqual([
      'mirage-fuse',
      `uv tool install mirage-fuse==${MIRAGE_FUSE_VERSION}`,
    ])
    const held = doctorFindings(
      BOX,
      said({ 'mirage-fuse': '/root/.mirage/bin/mirage-fuse' }),
      'mirage',
    )
    expect([held[0]?.state, held[0]?.detail]).toEqual([
      'ok',
      `fsproto ${String(FSPROTO_VERSION)}: /root/.mirage/bin/mirage-fuse`,
    ])
  })

  // A privileged container that holds every tool: each check is ok, and its
  // runs join a cgroup of their own.
  // Under `both` the host serves what it serves through mirage-fuse, so
  // sshfs is not asked for.
  it('finds a machine with every tool ok for both mount types', () => {
    const found = doctorFindings(
      BOX,
      said({
        fuse: 'yes',
        fusermount: '/usr/bin/fusermount3',
        'mirage-fuse': '/usr/local/bin/mirage-fuse',
        cgroup: 'rw',
      }),
      'both',
    )
    expect(found.map((f) => [f.check, f.state])).toEqual([
      ['mirage-fuse', 'ok'],
      ['/dev/fuse', 'ok'],
      ['fusermount', 'ok'],
      ['cgroup', 'ok'],
    ])
  })

  // A machine the workspace is not served into is asked only of its cgroup; a
  // writable tree still takes root or sudo to join.
  it.each([
    [
      { cgroup: 'rw', sudo: 'no' },
      'joining one takes root or sudo without a password, so a stop scans /proc',
    ],
    [{ cgroup: '' }, 'no cgroup v2 tree, so a stop scans /proc'],
  ])('asks an unserved machine only of its cgroup (%j)', (rows, detail) => {
    for (const mountType of [null, 'own'] as const) {
      const found = doctorFindings(BOX, said(rows), mountType)
      expect(found.map((f) => [f.check, f.state, f.detail])).toEqual([
        ['cgroup', 'missing', detail],
      ])
    }
  })

  // A Mac mounts through macFUSE and has no cgroups to ask of.
  it('asks a Mac for macFUSE and not for cgroups', () => {
    const missing = doctorFindings(BOX, said({ system: 'Darwin', uv: 'uv' }), 'mirage')
    expect(shown(missing)).toEqual([
      ['mirage-fuse', 'missing', null],
      ['macFUSE', 'missing', 'brew install --cask macfuse'],
    ])
    const held = doctorFindings(
      BOX,
      said({ system: 'Darwin', macfuse: 'yes', 'mirage-fuse': '/opt/homebrew/bin/mirage-fuse' }),
      'mirage',
    )
    expect(held.map((f) => [f.check, f.state])).toEqual([
      ['mirage-fuse', 'ok'],
      ['macFUSE', 'ok'],
    ])
  })

  // A Mac refuses mount_type ssh whatever it holds, sshfs included: the
  // doctor says to take mirage, and checks what that needs.
  it('tells a Mac under ssh to take mirage', () => {
    const found = doctorFindings(
      BOX,
      said({ system: 'Darwin', macfuse: 'yes', sshfs: '/opt/homebrew/bin/sshfs' }),
      'ssh',
    )
    expect(shown(found)).toEqual([
      ['mount_type', 'failed', 'set mount_type: mirage for this machine'],
      ['mirage-fuse', 'missing', `uv tool install mirage-fuse==${MIRAGE_FUSE_VERSION}`],
      ['macFUSE', 'ok', null],
    ])
    expect(found[0]?.detail).toBe(
      'mount_type ssh needs a Linux machine; a Mac takes mount_type mirage',
    )
  })
})
