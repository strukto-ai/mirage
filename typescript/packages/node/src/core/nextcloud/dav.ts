import type { PathSpec } from '@struktoai/mirage-core/types'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import type { NextcloudClient } from './client.ts'
import { auth } from './search/client.ts'
import { records, successfulStatus } from './search/response.ts'
import type { XmlElement } from './search/types.ts'
import { nextcloudKey } from './util.ts'

/** The WebDAV URL of a path, its segments percent-encoded; `folder` ends it with a slash, as a collection's. */
export function davUrl(client: NextcloudClient, path: PathSpec, folder = false): string {
  const key = rstripSlash(nextcloudKey(path)).split('/').map(encodeURIComponent).join('/')
  const url = rstripSlash(client.config.url) + (key === '' ? '' : `/${key}`)
  return folder ? `${url}/` : url
}

/**
 * The collection the mount's user uploads chunks into,
 * `<server>/remote.php/dav/uploads/<user>`, or null for a URL that names no
 * user. Mirrors Python's `uploads_url`.
 */
export function uploadsUrl(client: NextcloudClient): string | null {
  const url = new URL(client.config.url)
  let [head, rest] = url.pathname.split('/remote.php/dav/files/', 2)
  let user = rest?.split('/')[0] ?? ''
  if (rest === undefined) {
    ;[head, rest] = url.pathname.split('/remote.php/webdav', 2)
    user = rest === undefined ? '' : encodeURIComponent(client.config.username ?? '')
  }
  if (user === '') return null
  return `${url.origin}${head ?? ''}/remote.php/dav/uploads/${user}`
}

/** Send one WebDAV request with the mount's credentials. */
export async function davRequest(
  client: NextcloudClient,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string | Uint8Array<ArrayBuffer> | Blob,
): Promise<Response> {
  const basic = auth(client)
  return fetch(url, {
    method,
    headers: basic === null ? headers : { ...headers, Authorization: basic },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout((client.config.timeout ?? 30) * 1000),
  })
}

/**
 * A property's text from a group the server answered 200 for, null when no
 * such group holds it. Mirrors Python's `answered`.
 */
export function answered(tree: XmlElement, name: string): string | null {
  const groups = records(tree.multistatus)
    .flatMap((multistatus) => records(multistatus.response))
    .flatMap((answer) => records(answer.propstat))
  for (const propstat of groups) {
    const prop = records(propstat.prop)[0]
    const status = typeof propstat.status === 'string' ? propstat.status : ''
    if (prop === undefined || !(name in prop) || !successfulStatus(status)) continue
    const value = prop[name]
    return typeof value === 'string' ? value.trim() : ''
  }
  return null
}
