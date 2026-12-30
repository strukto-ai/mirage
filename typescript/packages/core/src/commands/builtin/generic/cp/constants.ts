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

import { FileType, type CopyDeref } from '../../../../types.ts'

export const UPDATE_MODES = ['all', 'none', 'none-fail', 'older'] as const
// What --sparse and --reflink take, in the order cp lists each.
export const SPARSE_MODES = ['never', 'auto', 'always'] as const
export const REFLINK_MODES = ['auto', 'always', 'never'] as const
export const CONTEXT_IGNORED =
  'cp: warning: ignoring --context; it requires an SELinux-enabled kernel'
// What --preserve and --no-preserve name, in the order cp lists them.
export const PRESERVE_ATTRS = [
  'mode',
  'timestamps',
  'ownership',
  'links',
  'context',
  'xattr',
  'all',
] as const
// What -p and a bare --preserve keep; -a keeps every one.
export const DEFAULT_KEEP: ReadonlySet<string> = new Set(['mode', 'ownership', 'timestamps'])
export const ALL_KEEP: ReadonlySet<string> = new Set(
  PRESERVE_ATTRS.filter((word) => word !== 'all'),
)
export const NO_SELINUX = 'cp: cannot preserve security context without an SELinux-enabled kernel'
// What cp's option loop checks as it takes each option, in the order typed.
export const LOOP_CHECKED = [
  'update',
  'sparse',
  'reflink',
  'context',
  'preserve',
  'no_preserve',
  'target_directory',
]
export const SPECIAL_FILE_NOUNS: ReadonlyMap<FileType, string> = new Map([
  [FileType.FIFO, 'fifo'],
  [FileType.CHAR_DEVICE, 'special file'],
  [FileType.BLOCK_DEVICE, 'special file'],
  [FileType.SOCKET, 'special file'],
])

// Each option of cp's link policy, and what it asks for; the last typed wins
// (coreutils 9.7: `-L -P` copies the link, `-P -L` what it names).
export const DEREF_OPTIONS: Readonly<Record<string, CopyDeref>> = {
  dereference: 'always',
  no_dereference: 'never',
  H: 'command_line',
  d: 'never',
  archive: 'never',
}
