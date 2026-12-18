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
import {
  COPY_OPS,
  DESTINATION_OPS,
  DISPATCH_READ_OPS,
  DISPATCH_WRITE_OPS,
  ENTRY_CREATE_OPS,
  FILE_CREATE_OPS,
  HIDDEN_CREATE_OPS,
  HIDE_FILTERED_OPS,
  NAMESPACE_TABLE_OPS,
  NATIVE_WALK_OPS,
  NO_FOLLOW_OPS,
  POLICY_WRITE_OPS,
  SERIAL_WRITE_OPS,
  STAMP_WRITE_OPS,
  SUBTREE_OPS,
} from './constants.ts'

const sorted = (names: ReadonlySet<string>): string[] => [...names].sort()

describe('dispatcher op sets', () => {
  it('follows the declarations', () => {
    // Every class is read off what the functions declare; this pins the
    // result so a declaration that moves an op between classes is seen.
    // A link-entry op never follows (lstat semantics) and a removal
    // stamps no mtime.
    const writes = ['append', 'create', 'pwrite', 'truncate', 'write']
    expect(sorted(DISPATCH_READ_OPS)).toEqual(['read'])
    expect(sorted(DISPATCH_WRITE_OPS)).toEqual(
      [...writes, 'copy', 'dir_copy', 'mkdir', 'rename', 'rm_r', 'rmdir', 'unlink'].sort(),
    )
    expect(sorted(POLICY_WRITE_OPS)).toEqual(
      [...DISPATCH_WRITE_OPS, 'removexattr', 'setattr', 'setxattr', 'symlink'].sort(),
    )
    expect(sorted(NAMESPACE_TABLE_OPS)).toEqual(['readlink', 'symlink'])
    expect(sorted(SERIAL_WRITE_OPS)).toEqual([...writes, 'copy', 'rename', 'unlink'].sort())
    expect(sorted(FILE_CREATE_OPS)).toEqual(writes)
    expect(sorted(ENTRY_CREATE_OPS)).toEqual(['mkdir', 'symlink'])
    expect(sorted(HIDDEN_CREATE_OPS)).toEqual([...writes, 'mkdir', 'symlink'].sort())
    expect(sorted(NO_FOLLOW_OPS)).toEqual([
      'readlink',
      'rename',
      'rm_r',
      'rmdir',
      'symlink',
      'unlink',
    ])
    expect(sorted(STAMP_WRITE_OPS)).toEqual([...writes, 'mkdir'].sort())
    expect(sorted(COPY_OPS)).toEqual(['copy', 'dir_copy'])
    expect(sorted(DESTINATION_OPS)).toEqual(['copy', 'dir_copy', 'rename'])
    const subtree = [
      'dir_copy',
      'files_containing',
      'read_tree',
      'rename',
      'rm_r',
      'search',
      'search_files',
      'walk_tree',
    ]
    expect(sorted(SUBTREE_OPS)).toEqual(subtree)
    expect(sorted(NATIVE_WALK_OPS)).toEqual(
      [...subtree.filter((name) => name !== 'rename'), 'copy'].sort(),
    )
    expect(sorted(HIDE_FILTERED_OPS)).toEqual([
      'files_containing',
      'read_tree',
      'search',
      'search_files',
    ])
  })
})
