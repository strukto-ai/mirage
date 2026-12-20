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

import type { MCPAccessor } from '../../accessor/mcp.ts'
import { read as mcpRead } from '../../core/mcp/fs/read.ts'
import { readdir as mcpReaddir } from '../../core/mcp/fs/readdir.ts'
import { stat as mcpStat } from '../../core/mcp/fs/stat.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  resources/
    <scheme>/<authority>/<path>
  skills/
    <skill>/SKILL.md
\`\`\``

export const SKILLS_VFS_MD = `\`\`\`text
{prefix}
  <skill>/SKILL.md
\`\`\``

/**
 * An MCP server's resources as read-only files: each one under `resources/`
 * by its URI, and each skill (a `skill://` resource, or a file of a skill the
 * server lists) under `skills/`; with `view: skills` only the skills, at the
 * mount's root, whose names `base` holds. Every listing asks the server
 * again; a read asks for the one URI its path names.
 */
export class MCPVFS extends BaseVFS<MCPAccessor> {
  override readonly handed = {
    stat: ['entry'],
  } as const

  base: readonly string[] = []

  override readdir(path: PathSpec): Promise<FileStat[] | DirListing> {
    return mcpReaddir(this.accessor, path, this.base)
  }

  override read(path: PathSpec): Promise<Uint8Array> {
    return mcpRead(this.accessor, path, this.base)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return mcpStat(this.accessor, path, handed?.entry ?? undefined, this.base)
  }
}
