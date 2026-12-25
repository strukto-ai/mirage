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

import { TokenAccessor } from './base.ts'
import { KeyLock } from '../cache/lock.ts'
import type { CommandKey } from '../context/session_context.ts'
import type { DropboxTokenManager } from '../core/dropbox/client.ts'
import { normalizeRootPath } from '../utils/key_prefix.ts'

/**
 * Normalize a subfolder-mount root to the Dropbox API convention:
 * `''` for the account root (the API rejects `'/'`), otherwise
 * `/seg/seg` with no trailing slash.
 */
export function normalizeDropboxRootPath(value: string | undefined): string {
  const root = normalizeRootPath(value ?? '')
  return root === '/' ? '' : root
}

export class DropboxAccessor extends TokenAccessor {
  override readonly tokenManager: DropboxTokenManager
  readonly rootPath: string
  /** The folders each running command has found spelled exactly. */
  readonly proven = new WeakMap<CommandKey, Set<string>>()
  /** The lock a command's reads share one question about a folder under. */
  readonly checks = new KeyLock()

  constructor(opts: { tokenManager: DropboxTokenManager; rootPath?: string }) {
    super()
    this.tokenManager = opts.tokenManager
    this.rootPath = normalizeDropboxRootPath(opts.rootPath)
  }
}
