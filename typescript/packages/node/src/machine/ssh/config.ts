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

import type { ConfigFields } from '@struktoai/mirage-core/runtime/config'
import { MachineConfig } from '@struktoai/mirage-core/machine/config'

/**
 * How to reach the machine that runs captured lines.
 *
 * The same knobs as the ssh VFS's config minus `root` (a runtime
 * has no mount root) and password auth (an exec surface holds keys,
 * never a password). `host` doubles as the address unless `hostname`
 * overrides it, mirroring OpenSSH's Host / HostName split.
 */
export interface SSHMachineConfig extends MachineConfig {
  /** The machine to reach; also the address unless hostname is set. */
  host: string
  /** The real address when host is a label. */
  hostname?: string
  /** sshd port; absent means 22. */
  port?: number
  /** Login user; absent lets the client pick. */
  username?: string
  /**
   * Private key path (`~` expands); with its public key beside it, the
   * agent offers only that key.
   */
  identityFile?: string
  /**
   * A private key's own text, such as one a credential pointer reads from
   * a secret store; offered after `identityFile`'s. When set, the SSH
   * agent is not tried.
   */
  privateKey?: string
  /** Accepted but not applied: this machine never reads `~/.ssh/config`. */
  sshConfig?: boolean
  /**
   * Path to a `known_hosts` file (`~` expands) the server's host key is
   * checked against; absent checks no host key.
   */
  knownHosts?: string
  /** Connect timeout in seconds; absent means 30. */
  timeout?: number
}

export const SSHMachineConfig = {
  ...MachineConfig,
  host: { type: 'string', required: true },
  hostname: { type: 'string' },
  port: { type: 'number' },
  username: { type: 'string' },
  identityFile: { type: 'string' },
  privateKey: { type: 'string' },
  sshConfig: { type: 'boolean', default: true },
  knownHosts: { type: 'string' },
  timeout: { type: 'number', default: 30 },
} satisfies ConfigFields<SSHMachineConfig>
