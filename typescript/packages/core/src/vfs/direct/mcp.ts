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

import { validateResolvedAuth, vfsInput } from '../../auth/input.ts'
import type { Auth } from '../../auth/types.ts'
import { MCPClient } from '../../core/mcp/client.ts'
import { MCPMountConfig } from '../../core/mcp/config.ts'
import { SKILLS_DIR } from '../../core/mcp/constants.ts'
import { errorSummary } from '../../secrets/summary.ts'
import { VFSName } from '../../types.ts'
import { VFSConfigError } from '../errors.ts'
import { MCPVFS as CoreMCPVFS, SKILLS_VFS_MD, VFS_MD } from '../mcp/mcp.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState } from '../types.ts'

export class MCPVFS extends CoreMCPVFS {
  override readonly name: string = VFSName.MCP
  override vfsMd: string = VFS_MD
  readonly config: MCPMountConfig
  override readonly client: MCPClient

  /** Construct offline with resolved credentials. Use buildVfs to resolve secret pointers. */
  constructor(
    input: Omit<MCPMountConfig, 'view' | 'auth'> & {
      view?: MCPMountConfig['view']
      auth?: Auth | MCPMountConfig['auth']
    },
  ) {
    super()
    const fields = vfsInput('mcp', input)
    if (input.auth != null) validateResolvedAuth('mcp', fields)
    const parsed = MCPMountConfig.safeParse(fields)
    if (!parsed.success) throw new VFSConfigError(`mcp: ${errorSummary(parsed.error)}`)
    this.config = parsed.data as MCPMountConfig
    this.client = new MCPClient(this.config)
    if (this.config.view === 'skills') {
      this.base = [SKILLS_DIR]
      this.vfsMd = SKILLS_VFS_MD
    }
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof MCPMountConfig>>> {
    return Promise.resolve(this.configState(MCPMountConfig, this.config))
  }
}
