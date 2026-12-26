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

import type { MongoDBClient } from '../../core/mongodb/client.ts'
import { streamAny as mongodbStream } from '../../core/mongodb/fs/read.ts'
import { readdir as mongodbReaddir } from '../../core/mongodb/fs/readdir.ts'
import { linesContaining as mongodbLinesContaining } from '../../core/mongodb/search.ts'
import { stat as mongodbStat } from '../../core/mongodb/fs/stat.ts'
import {
  follow as mongodbFollow,
  lastLines as mongodbLastLines,
  lineCount as mongodbLineCount,
} from '../../core/mongodb/fs/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { VFS } from '../base.ts'
import type { Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  <database>/
    database.json              # collection and view names
    collections/<collection>/
      schema.json              # sampled field types, validator, indexes
      documents.jsonl          # streamed BSON Extended JSON documents
    views/<view>/
      schema.json
      documents.jsonl
\`\`\`

- Read \`database.json\` first, and \`schema.json\` before a large
  \`documents.jsonl\`.
- Sizes show as \`-\`; \`wc -c\` and \`wc -l\` count on demand and may scan
  the collection.`

/**
 * MongoDB's functions over its client, which the node and browser
 * packages build over their own transport.
 */
export class MongoDBVFS extends VFS<MongoDBClient> {
  override readonly handed = {
    stat: ['entry'],
  } as const

  override readdir(path: PathSpec): Promise<FileStat[] | DirListing> {
    return mongodbReaddir(this.client, path)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async read(path: PathSpec): Promise<ByteSource> {
    return mongodbStream(this.client, path)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return mongodbStat(this.client, path, handed?.entry)
  }

  override linesContaining(path: PathSpec, text: string): Promise<ByteSource | null> {
    return mongodbLinesContaining(this.client, path, text)
  }

  override lastLines(path: PathSpec, n: number): Promise<Uint8Array | null> {
    return mongodbLastLines(this.client, path, n)
  }

  override lineCount(path: PathSpec): Promise<number | null> {
    return mongodbLineCount(this.client, path)
  }

  override follow(
    path: PathSpec,
    n: number,
    _interval: number,
  ): Promise<AsyncIterable<Uint8Array> | null> {
    return mongodbFollow(this.client, path, n)
  }
}
