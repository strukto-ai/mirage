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

import { sep } from 'node:path'
import type { PathSpec } from '@struktoai/mirage-core/types'
import type { FsError } from '@struktoai/mirage-core/errors/types'
import { parent } from '@struktoai/mirage-core/utils/path'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'

// Restamp a raw node:fs error against the mount path. The disk backend
// operates on a resolved host path, so a raw ErrnoException carries that host
// path in its message and the command boundary would print it. Only the
// virtual path may ever reach a user-facing message: the host root is an
// implementation detail of the mount, and leaking it discloses the server's
// directory layout. The errno code is preserved, so the GNU strerror wording
// at the command boundary is unchanged. Errors with no errno code (a bug, not
// a filesystem condition) are returned untouched so they still surface.
export function diskError(err: unknown, spec: PathSpec): unknown {
  const code = (err as NodeJS.ErrnoException).code
  if (typeof code !== 'string') return err
  const out = new Error(spec.virtual) as FsError
  out.code = code
  out.virtualPath = spec.virtual
  return out
}

// Restamp an error a call over a chain or a tree threw at its entry. A
// recursive rm or mkdir fails at one entry of what it walks and names it by
// its host path. The entry below `host` (a file inside the tree) or above it
// (a parent the chain was making) is named as the same path below or above
// the operand, so a command can quote it as GNU does (`rm: cannot remove
// 'd/e/f'`, `mkdir: cannot create directory 'd/e'`). Any other path keeps the
// operand, and the host path never surfaces. Mirrors Python's
// disk_walk_error.
export function diskWalkError(err: unknown, host: string, spec: PathSpec): unknown {
  const code = (err as NodeJS.ErrnoException).code
  if (typeof code !== 'string') return err
  const raw = (err as NodeJS.ErrnoException).path
  const name = typeof raw === 'string' ? raw.replace(/[\\/]+$/, '') : ''
  const base = host.replace(/[\\/]+$/, '')
  let virtual = spec.virtual
  if (name !== '' && name.startsWith(base + sep)) {
    virtual = rstripSlash(spec.virtual) + name.slice(base.length).split(sep).join('/')
  } else if (name !== '' && base.startsWith(name + sep)) {
    for (let up = base.slice(name.length).split(sep).length - 1; up > 0; up -= 1) {
      virtual = parent(virtual)
    }
  }
  const out = new Error(virtual) as FsError
  out.code = code
  out.virtualPath = virtual
  return out
}
