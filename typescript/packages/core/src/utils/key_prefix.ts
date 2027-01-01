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

import { lstripSlash, rstripSlash, stripSlash, compareCodePoints } from '../stdlib/str.ts'
import { PathSpec } from '../types.ts'
import { QUOTED_CHARS } from './constants.ts'

/** Iterate a prefix range in already sorted keys. */
export function* sortedPrefix(keys: readonly string[], prefix: string): IterableIterator<string> {
  let lo = 0
  let hi = keys.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (compareCodePoints(keys[mid] ?? '', prefix) < 0) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < keys.length; i++) {
    const key = keys[i]
    if (!key?.startsWith(prefix)) break
    yield key
  }
}

/**
 * Normalize a key prefix, the one rule every object-key backend applies on
 * both hosts: strip leading slashes and ensure one trailing slash. A prefix
 * that is empty once its leading slashes are gone ('', '/') is no prefix at
 * all, so a root-spelled prefix never puts a slash in front of every key.
 * Mirrors Python `normalize` (`utils/key_prefix.py`).
 */
export function normalize(raw: string | undefined): string {
  const stripped = lstripSlash(raw ?? '')
  if (stripped === '') return ''
  return stripped.endsWith('/') ? stripped : `${stripped}/`
}

export function normalizeKeyPrefix(raw: string | undefined): string | undefined {
  return normalize(raw) || undefined
}

/**
 * Normalize a configured root folder to an absolute path with no trailing
 * slash, `/` for the whole backend; a `..` segment is refused. Mirrors
 * Python's `normalize_root_path`.
 */
export function normalizeRootPath(value: string): string {
  const parts = value.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.includes('..')) throw new Error("root_path must not contain '..' segments")
  return `/${parts.join('/')}`
}

/** Prepend a normalized prefix to a virtual path. */
export function apply(prefix: string, path: string): string {
  return prefix + lstripSlash(path)
}

/** Same as apply() but guarantees a trailing slash for LIST-style ops. */
export function applyDir(prefix: string, path: string): string {
  const key = apply(prefix, path)
  if (key === '' || key.endsWith('/')) return key
  return `${key}/`
}

/** Strip a normalized prefix from a backend-returned key. */
export function strip(prefix: string, key: string): string {
  if (prefix !== '' && key.startsWith(prefix)) return key.slice(prefix.length)
  return key
}

/**
 * Remove a mount prefix from a virtual path at a path boundary.
 *
 * A sibling that only shares the prefix as a string (`/database` vs a
 * `/data` prefix) is left untouched.
 *
 * Example:
 *   stripMount('/data/sub/x.txt', '/data')  -> '/sub/x.txt'
 *   stripMount('/database/x.txt', '/data')  -> '/database/x.txt'
 *   stripMount('/data', '/data')            -> '/'
 *   stripMount('/x.txt', '')                -> '/x.txt'
 *
 * A glob word's quote marks (`glob_walk.markGlobs`) read as the characters
 * they stand for, one for one: a quoted prefix still names its mount
 * (`'/team+'/*`), and the rest keeps its marks.
 */
export function stripMount(virtual: string, prefix: string): string {
  const head = virtual.slice(0, prefix.length)
  if (
    prefix !== '' &&
    (head === prefix || Array.from(head, (c) => QUOTED_CHARS[c] ?? c).join('') === prefix)
  ) {
    const rest = virtual.slice(prefix.length)
    if (prefix.endsWith('/') || rest === '' || rest.startsWith('/')) {
      return rest === '' ? '/' : rest
    }
  }
  return virtual
}

/**
 * Where the bytes of a path live, as one name from every mount that reaches
 * them: its store's, then the path in that. A store at its root (`disk:/`) and
 * a path that is its mount's own each end in a slash, which would keep two
 * names of one file apart, and is left out.
 *
 * Example:
 *   storedAt('disk:/srv', '/data', '/data/x')   -> 'disk:/srv/x'
 *   storedAt('disk:/', '/host', '/host/srv/x')  -> 'disk:/srv/x'
 *   storedAt('disk:/srv', '/data', '/data/')    -> 'disk:/srv'
 */
export function storedAt(storage: string, prefix: string, virtual: string): string {
  return rstripSlash(storage) + rstripSlash(stripMount(virtual, rstripSlash(prefix)))
}

/**
 * Whether `candidate` is `root` itself or sits below it.
 *
 * A boundary-aware prefix test, so a sibling that merely shares the string
 * (`/data/xy` against `/data/x`) is not counted. Both sides are compared
 * without a trailing slash, because a backend may have keyed a directory
 * either way. Mirrors Python `under_path` (`utils/key_prefix.py`).
 *
 * Example:
 *   underPath('/data/x/y', '/data/x')  -> true
 *   underPath('/data/x', '/data/x/')   -> true
 *   underPath('/data/xy', '/data/x')   -> false
 */
export function underPath(candidate: string, root: string): boolean {
  const base = rstripSlash(root)
  if (base === '') return true
  return rstripSlash(candidate) === base || candidate.startsWith(`${base}/`)
}

/**
 * Backend key for a virtual path under a mount prefix.
 *
 * Example:
 *   mountKey('/data/sub/x.txt', '/data')  -> 'sub/x.txt'
 *   mountKey('/data', '/data')            -> ''
 *   mountKey('/x.txt', '')                -> 'x.txt'
 */
export function mountKey(virtual: string, prefix: string): string {
  return stripSlash(stripMount(virtual, prefix))
}

/**
 * Backend key for a child virtual path, derived from its parent.
 *
 * A child shares the parent's mount prefix, so its key is the child
 * virtual path with the same prefix removed. The prefix length is
 * recovered from the parent's `virtual`/`vfsPath` pair, so no mount
 * context is needed.
 *
 * Example:
 *   rekey('/data/sub', 'sub', '/data/sub/x.txt')  -> 'sub/x.txt'
 *   rekey('/data', '', '/data/x.txt')             -> 'x.txt'
 */
export function rekey(parentVirtual: string, parentVfsPath: string, child: string): string {
  const prefixLen = rstripSlash(parentVirtual).length - parentVfsPath.length
  return stripSlash(child.slice(prefixLen))
}

/**
 * Recover a mount prefix from a virtual path and its backend key.
 *
 * The inverse of stamping: given a path's virtual form and the key the
 * mount stamped, return the mount prefix that was stripped off.
 *
 * Example:
 *   mountPrefixOf('/data/sub', 'sub')  -> '/data'
 *   mountPrefixOf('/data', '')         -> '/data'
 *   mountPrefixOf('/x.txt', 'x.txt')   -> ''
 */
export function mountPrefixOf(virtual: string, vfsPath: string): string {
  const prefixLen = rstripSlash(virtual).length - vfsPath.length
  return rstripSlash(virtual.slice(0, prefixLen))
}

/**
 * The path below the mount prefix, spelled as the virtual path is: `/` for
 * the mount root, else the slash-led remainder with any trailing slash kept.
 * Mirrors Python's `raw_path_of`.
 */
export function rawPathOf(path: PathSpec): string {
  const prefix = mountPrefixOf(path.virtual, path.vfsPath)
  return prefix !== '' && path.virtual.startsWith(prefix)
    ? path.virtual.slice(prefix.length) || '/'
    : path.virtual
}

// A PathSpec for a mount-local key, addressed like `root`. Rebuilds the
// virtual path from the mount prefix `root` sits behind, so a backend holding
// only a key (an ancestor it walked to, say) can name it the way the user
// would see it. Mirrors Python's mounted_path.
export function mountedPath(root: PathSpec, mountPath: string): PathSpec {
  const prefix = mountPrefixOf(root.virtual, root.vfsPath)
  const virtual = prefix !== '' ? prefix + mountPath : mountPath
  return PathSpec.fromStrPath(virtual, stripSlash(mountPath))
}

/** The path a backend key under `keyPrefix` names, addressed like `root`. Mirrors Python `key_path`. */
export function keyPath(root: PathSpec, keyPrefix: string, key: string): PathSpec {
  return mountedPath(root, `/${strip(keyPrefix, key).replace(/^\/+/, '')}`)
}

// `path` spelled as `rawPath`, every other field kept: Python's
// `dataclasses.replace(path, raw_path=...)`.
export function respelled(path: PathSpec, rawPath: string): PathSpec {
  return new PathSpec({
    virtual: path.virtual,
    directory: path.directory,
    vfsPath: path.vfsPath,
    pattern: path.pattern,
    resolved: path.resolved,
    rawPath,
    dotted: path.dotted,
    walkError: path.walkError,
  })
}

/** The path of `name` inside the directory `spec`, on its mount. Mirrors Python's `child_spec`. */
export function childSpec(spec: PathSpec, name: string): PathSpec {
  const base = rstripSlash(spec.virtual)
  const key = rstripSlash(spec.vfsPath)
  return new PathSpec({
    virtual: `${base}/${name}`,
    directory: `${base}/`,
    vfsPath: key === '' ? name : `${key}/${name}`,
  })
}
