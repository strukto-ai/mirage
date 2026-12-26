import { Namespace, type Property } from './types.ts'

export const PREFIXES = {
  [Namespace.DAV]: 'd',
  [Namespace.OWNCLOUD]: 'oc',
  [Namespace.SEARCHDAV]: 'sd',
} as const

export const DISPLAY_NAME: Property = {
  namespace: Namespace.DAV,
  name: 'displayname',
}
export const RESOURCE_TYPE: Property = {
  namespace: Namespace.DAV,
  name: 'resourcetype',
}
export const CONTENT_LENGTH: Property = {
  namespace: Namespace.DAV,
  name: 'getcontentlength',
}
export const LAST_MODIFIED: Property = {
  namespace: Namespace.DAV,
  name: 'getlastmodified',
}
export const SIZE: Property = {
  namespace: Namespace.OWNCLOUD,
  name: 'size',
}
export const SELECT_PROPERTIES = [RESOURCE_TYPE, CONTENT_LENGTH, LAST_MODIFIED]
export const ORDER_PROPERTIES = [DISPLAY_NAME, LAST_MODIFIED, SIZE]
export const SEARCH_METHOD = 'SEARCH'
export const SEARCH_ENDPOINT_PATH = '/remote.php/dav/'
export const SEARCH_DEPTH = 'infinity'
export const SEARCH_PAGE_SIZE = 1000
export const SEARCH_HEADERS = {
  Accept: 'application/xml',
  'Content-Type': 'text/xml; charset=utf-8',
}
// The answers that mean there is no search here, so the caller walks: no such
// path, a server without the search, and the 500 Nextcloud answers for a scope
// that is a file ("Search is only supported on directories").
export const UNAVAILABLE_STATUS_CODES = new Set([404, 405, 500, 501])
