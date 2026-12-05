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

import type { FindingState, MachineFinding } from '../execution/machine/types.ts'
import type { MachineName } from '../execution/types.ts'
import {
  DOCTOR_MARK,
  FUSE_DEVICE_FIX,
  FUSERMOUNT_FIX,
  MACFUSE_FIX,
  MIRAGE_FUSE_FIX,
  SSH_ON_MAC,
  SSH_ON_MAC_FIX,
  SSHFS_FIX,
} from './constants.ts'
import type { MountType } from './types.ts'
import { FSPROTO_VERSION } from '../mount/constants.ts'

/**
 * The doctor's line's rows (`DOCTOR_LINE`), by key; a line that is no row of
 * its, such as a message a provider mixed in, is left out. Mirrors Python's
 * `doctor_rows`.
 *
 * @param said what the line printed.
 */
export function doctorRows(said: string): Map<string, string> {
  const rows = new Map<string, string>()
  for (const line of said.split(/\r?\n/)) {
    const space = line.indexOf(' ')
    if (space < 0 || line.slice(0, space) !== DOCTOR_MARK) continue
    const rest = line.slice(space + 1)
    if (rest === '') continue
    const gap = rest.indexOf(' ')
    rows.set(gap < 0 ? rest : rest.slice(0, gap), gap < 0 ? '' : rest.slice(gap + 1).trim())
  }
  return rows
}

/** Whether a row names a tool: a path, not `no` or nothing. */
function present(value: string | undefined): value is string {
  return value !== undefined && value !== '' && value !== 'no'
}

/**
 * What the doctor's line says of a machine it reached: what serving the
 * workspace there needs, by its `mountType`, then whether its runs can join a
 * cgroup of their own.
 *
 * A tool Mirage installs at the first mount (sshfs, and the fusermount it
 * brings, through a package manager with root or sudo; mirage-fuse with uv,
 * npm, or tar with curl or wget) is missing with no fix; one it cannot install
 * names how to put it in the image. The host serves through sshfs under `ssh` and through
 * mirage-fuse under `mirage` and `both`; a Mac refuses `ssh` outright, so it
 * is told to take `mirage`, and what that needs is checked instead. Mirrors
 * Python's `doctor_findings`.
 *
 * @param name the machine.
 * @param said what the doctor's line printed there.
 * @param mountType how the workspace is served there; null or `own` for not
 *   at all.
 */
export function doctorFindings(
  name: MachineName,
  said: string,
  mountType: MountType | null,
): MachineFinding[] {
  const rows = doctorRows(said)
  const darwin = rows.get('system') === 'Darwin'
  const privileged = rows.get('sudo') === 'root' || rows.get('sudo') === 'yes'
  let serves: readonly string[] =
    mountType === 'ssh'
      ? ['sshfs']
      : mountType === 'mirage' || mountType === 'both'
        ? ['mirage-fuse']
        : []
  const found: MachineFinding[] = []
  const finding = (
    check: string,
    state: FindingState,
    detail: string,
    fix: string | null = null,
  ): void => {
    found.push({ name, check, state, detail, fix })
  }
  if (darwin && mountType === 'ssh') {
    finding('mount_type', 'failed', SSH_ON_MAC, SSH_ON_MAC_FIX)
    serves = ['mirage-fuse']
  }
  const packages = rows.get('packages') ?? ''
  const installsSshfs =
    serves.includes('sshfs') &&
    !present(rows.get('sshfs')) &&
    privileged &&
    packages !== '' &&
    !darwin
  if (serves.includes('sshfs')) {
    const sshfs = rows.get('sshfs')
    if (present(sshfs)) finding('sshfs', 'ok', sshfs)
    else if (installsSshfs)
      finding('sshfs', 'missing', `installed with ${packages} at the first mount`)
    else
      finding(
        'sshfs',
        'missing',
        'Mirage cannot install it here: that takes root or sudo without a password, and apt-get, apk, dnf or yum',
        SSHFS_FIX,
      )
  }
  if (serves.includes('mirage-fuse')) {
    const fuse = rows.get('mirage-fuse')
    const installer = ['uv', 'npm', 'curl', 'wget'].find((tool) => present(rows.get(tool))) ?? null
    if (present(fuse)) finding('mirage-fuse', 'ok', `fsproto ${String(FSPROTO_VERSION)}: ${fuse}`)
    else if (installer !== null)
      finding('mirage-fuse', 'missing', `installed with ${installer} at the first mount`)
    else
      finding(
        'mirage-fuse',
        'missing',
        `none speaking fsproto ${String(FSPROTO_VERSION)}, and no uv, npm, or tar with curl or wget to install one`,
        MIRAGE_FUSE_FIX,
      )
  }
  if (serves.length > 0 && darwin) {
    if (rows.get('macfuse') === 'yes') finding('macFUSE', 'ok', 'installed')
    else finding('macFUSE', 'missing', 'a mount on a Mac takes macFUSE', MACFUSE_FIX)
  } else if (serves.length > 0) {
    if (rows.get('fuse') === 'yes') finding('/dev/fuse', 'ok', 'present')
    else finding('/dev/fuse', 'missing', 'a FUSE mount takes the device', FUSE_DEVICE_FIX)
    const fusermount = rows.get('fusermount')
    if (present(fusermount)) finding('fusermount', 'ok', fusermount)
    else if (installsSshfs)
      finding('fusermount', 'missing', 'installed with sshfs at the first mount')
    else finding('fusermount', 'missing', 'a FUSE mount is unmounted with it', FUSERMOUNT_FIX)
  }
  if (darwin) return found
  const cgroup = rows.get('cgroup') ?? ''
  if (cgroup === 'rw' && privileged) finding('cgroup', 'ok', 'each run joins a cgroup of its own')
  else if (cgroup === 'rw')
    finding(
      'cgroup',
      'missing',
      'joining one takes root or sudo without a password, so a stop scans /proc',
    )
  else if (cgroup === 'ro')
    finding('cgroup', 'missing', 'the cgroup tree is read-only, so a stop scans /proc')
  else finding('cgroup', 'missing', 'no cgroup v2 tree, so a stop scans /proc')
  return found
}
