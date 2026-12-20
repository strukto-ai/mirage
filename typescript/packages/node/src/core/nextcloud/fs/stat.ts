import type { Metadata } from 'opendal'
import { FileStat, FileType } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { enoent } from '@struktoai/mirage-core/errors/fs'
import { contentTypeForPath } from '@struktoai/mirage-core/utils/filetype'
import { rawPathOf } from '@struktoai/mirage-core/utils/key_prefix'
import { stripSlash } from '@struktoai/mirage-core/utils/slash'
import type { NextcloudAccessor } from '../../../accessor/nextcloud.ts'
import { isNotFound } from '../util.ts'

/**
 * A listed row as `stat` renders it, the same from a listing and from a
 * search. Mirrors Python's `stat_of`.
 */
export function statOf(
  name: string,
  folder: boolean,
  size: number | null,
  modified: string,
): FileStat {
  if (folder) {
    return new FileStat({ name, type: FileType.DIRECTORY, modified: modified || null })
  }
  return new FileStat({
    name,
    size,
    modified: modified || null,
    type: FileType.FILE,
    content: contentTypeForPath(name),
  })
}

/** What is at `path`, asked by its WebDAV path. Mirrors Python's `stat`. */
export async function stat(accessor: NextcloudAccessor, path: PathSpec): Promise<FileStat> {
  const raw = rawPathOf(path)
  const key = stripSlash(raw)
  if (key === '') return new FileStat({ name: '/', type: FileType.DIRECTORY })
  const op = await accessor.operator()
  let metadata: Metadata
  try {
    metadata = await op.stat(key)
  } catch (error) {
    if (isNotFound(error)) throw enoent(path)
    throw error
  }
  if (metadata.isDirectory()) {
    return new FileStat({
      name: key.split('/').pop() ?? '/',
      type: FileType.DIRECTORY,
      modified: metadata.lastModified,
    })
  }
  const etag = metadata.etag
  return new FileStat({
    name: key.split('/').pop() ?? key,
    size: metadata.contentLength !== null ? Number(metadata.contentLength) : null,
    modified: metadata.lastModified,
    type: FileType.FILE,
    content: contentTypeForPath(raw),
    fingerprint: etag,
    extra: etag !== null && etag !== '' ? { etag } : {},
  })
}
