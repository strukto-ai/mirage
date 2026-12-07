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

import type { ConfigOf } from '@struktoai/mirage-core/vfs/secrets'
import * as z from '@struktoai/mirage-core/zod'
import { secretStr } from '@struktoai/mirage-core/vfs/secrets'

export const SSHConfig = z.object({
  host: z.string().describe('DNS name or IP address of the remote.'),
  hostname: z.string().optional().describe('Address to connect to instead of `host`.'),
  port: z.number().optional().meta({ description: 'SSH port.', default: 22 }),
  username: z.string().optional().describe('Login user; unset uses the local user name.'),
  password: secretStr()
    .optional()
    .describe('Password for password authentication; prefer `identityFile`.'),
  identityFile: z
    .string()
    .optional()
    .describe(
      'Path to a private key; `~` is expanded. With its public key beside it (`<path>.pub`), the SSH agent offers only that key. With neither this nor `privateKey` set, the SSH agent and the default keys in `~/.ssh` (`id_ed25519`, `id_ecdsa`, `id_rsa`, `id_dsa`) are tried.',
    ),
  privateKey: secretStr()
    .optional()
    .describe(
      "A private key's own text, such as one a credential pointer reads from a secret store; offered after `identityFile`'s. When set, the SSH agent is not tried.",
    ),
  passphrase: secretStr()
    .optional()
    .describe(
      'Passphrase of an encrypted private key, from `identityFile`, `privateKey` or a default key.',
    ),
  root: z
    .string()
    .optional()
    .meta({ description: 'Path on the remote that becomes the mount root.', default: '/' }),
  timeout: z.number().optional().meta({
    description: 'Seconds to wait for the connection to be ready, authentication included.',
    default: 30,
  }),
  sshConfig: z.boolean().optional().meta({
    description: 'Accepted but not applied: this backend never reads `~/.ssh/config`.',
    default: true,
  }),
  knownHosts: z
    .string()
    .optional()
    .describe(
      "Path to a `known_hosts` file the server's host key is checked against; `~` is expanded. Unset checks no host key.",
    ),
})

export type SSHConfig = ConfigOf<typeof SSHConfig>
