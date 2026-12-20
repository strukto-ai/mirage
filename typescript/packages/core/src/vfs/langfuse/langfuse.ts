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

import { LangfuseAccessor } from '../../accessor/langfuse.ts'
import { HttpLangfuseTransport } from '../../core/langfuse/client.ts'
import {
  firstLines as langfuseFirstLines,
  readStream as langfuseRead,
} from '../../core/langfuse/fs/read.ts'
import { readdir as langfuseReaddir } from '../../core/langfuse/fs/readdir.ts'
import { stat as langfuseStat } from '../../core/langfuse/fs/stat.ts'
import type { ByteSource } from '../../io/types.ts'
import type { FileStat, PathSpec } from '../../types.ts'
import { VFSName, type DirListing } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'
import { LangfuseConfig } from './config.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  traces/
    <trace-id>.json
  sessions/
    <session-id>/
      <trace-id>.json
  prompts/
    <prompt-name>/
      <version>.json
  datasets/
    <dataset-name>/
      items.jsonl
      runs/
        <run-name>.jsonl
\`\`\``

export class LangfuseVFS extends BaseVFS {
  override readonly handed = {
    stat: ['entry'],
  } as const

  override readonly name: string = VFSName.LANGFUSE
  override readonly cachesReads: boolean = true
  override vfsMd: string = VFS_MD
  readonly config: LangfuseConfig
  override readonly accessor: LangfuseAccessor

  constructor(config: LangfuseConfig) {
    super()
    this.config = config
    this.accessor = new LangfuseAccessor(new HttpLangfuseTransport(config), config)
  }

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return langfuseReaddir(this.accessor, path, null, null, handed?.limit)
  }

  override read(path: PathSpec): Promise<ByteSource> {
    return Promise.resolve(langfuseRead(this.accessor, path))
  }

  override firstLines(path: PathSpec, n: number): Promise<Uint8Array | null> {
    return langfuseFirstLines(this.accessor, path, n)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return langfuseStat(this.accessor, path, handed?.entry)
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof LangfuseConfig>>> {
    return Promise.resolve(this.configState(LangfuseConfig, this.config))
  }
}
