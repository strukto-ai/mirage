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
import { VFS } from '../../vfs/base.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { MountRegistry } from './registry.ts'
import { makeStorageKey } from './storage.ts'

class StoreVFS extends VFS {
  override readonly name = 'ram'
}

// A VFS pinned by config, the way disk/s3/redis are: two instances
// naming one target must compare equal.
class RootedVFS extends VFS {
  override readonly name = 'disk'
  constructor(readonly root: string) {
    super()
  }
  override storageLocation(): string {
    return `${this.name}:${this.root}`
  }
}

// Two instances naming one store, the way two redis mounts on one keyspace do.
class SharedStoreVFS extends VFS {
  override readonly name = 'ram'
  override storageLocation(): string {
    return 'ram:shared'
  }
}

const spec = (virtual: string): PathSpec =>
  new PathSpec({
    virtual,
    directory: virtual.slice(0, virtual.lastIndexOf('/')) || '/',
    vfsPath: virtual.replace(/^\/+/, ''),
  })

const keyFor = (mounts: Record<string, VFS>): ((p: PathSpec) => string) =>
  makeStorageKey(new MountRegistry(mounts, MountMode.WRITE))

describe('makeStorageKey', () => {
  it('keeps distinct mounts distinct so a real move still works', () => {
    const key = keyFor({ '/m1': new StoreVFS(), '/m2': new StoreVFS() })
    expect(key(spec('/m1/x.txt'))).not.toBe(key(spec('/m2/x.txt')))
  })

  it('keeps different roots separate', () => {
    const key = keyFor({ '/d1': new RootedVFS('/tmp/a'), '/d2': new RootedVFS('/tmp/b') })
    expect(key(spec('/d1/x.txt'))).not.toBe(key(spec('/d2/x.txt')))
  })

  it('preserves the ancestor boundary cp/mv test with startsWith(key + "/")', () => {
    const key = keyFor({ '/m1': new SharedStoreVFS(), '/m2': new SharedStoreVFS() })
    expect(key(spec('/m2/dir/sub')).startsWith(`${key(spec('/m1/dir'))}/`)).toBe(true)
    expect(key(spec('/m2/dirty')).startsWith(`${key(spec('/m1/dir'))}/`)).toBe(false)
  })

  it('resolves nested backings onto one key', () => {
    // /a rooted at /srv/data and /b at /srv/data/sub make /a/sub/x and
    // /b/x one file; separate key components kept them apart.
    const key = keyFor({
      '/a': new RootedVFS('/srv/data'),
      '/b': new RootedVFS('/srv/data/sub'),
    })
    expect(key(spec('/a/sub/x.txt'))).toBe(key(spec('/b/x.txt')))
  })

  it('resolves a folder onto one key with the root of its disk', () => {
    const key = keyFor({ '/host': new RootedVFS('/'), '/b': new RootedVFS('/srv') })
    expect(key(spec('/host/srv/x.txt'))).toBe(key(spec('/b/x.txt')))
    expect(key(spec('/host/srv'))).toBe(key(spec('/b')))
    expect(key(spec('/b')).startsWith(`${key(spec('/host'))}/`)).toBe(true)
  })

  it('does not fuse roots that merely share a name prefix', () => {
    const key = keyFor({
      '/a': new RootedVFS('/srv/data'),
      '/b': new RootedVFS('/srv/dataX'),
    })
    expect(key(spec('/a/y.txt'))).not.toBe(key(spec('/b/y.txt')))
  })

  it('is the same for every mount of one store that does not know where it is', () => {
    const store = new StoreVFS()
    const [here, there] = [keyFor({ '/m1': store }), keyFor({ '/m2': store })]
    expect(here(spec('/m1/x.txt'))).toBe(there(spec('/m2/x.txt')))
  })
})
