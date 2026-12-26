import type { PathSpec } from '@struktoai/mirage-core/types'
import {
  PREFIXES,
  ORDER_PROPERTIES,
  SEARCH_DEPTH,
  SEARCH_PAGE_SIZE,
  SELECT_PROPERTIES,
} from './constants.ts'
import { scopePath } from './target.ts'
import { Namespace, type Property, type SearchTarget } from './types.ts'
import { dav, qname } from './xml.ts'

function propertyElement(field: Property): string {
  return `<${qname(field.namespace, field.name)}/>`
}

function everyEntry(): string {
  const collection = dav('is-collection')
  return dav('or', collection + dav('not', collection))
}

function order(field: Property): string {
  return dav('order', dav('prop', propertyElement(field)) + dav('ascending'))
}

/** One page of every file and folder under `path`. */
export function requestBody(target: SearchTarget, path: PathSpec, offset: number): string {
  const selected = SELECT_PROPERTIES.map(propertyElement).join('')
  const ordered = ORDER_PROPERTIES.map(order).join('')
  const href = scopePath(target, path)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
  const scope = dav('scope', dav('href', href) + dav('depth', SEARCH_DEPTH))
  const first = qname(Namespace.SEARCHDAV, 'firstresult')
  const limit = dav('nresults', String(SEARCH_PAGE_SIZE)) + `<${first}>${String(offset)}</${first}>`
  const basic = dav(
    'basicsearch',
    dav('select', dav('prop', selected)) +
      dav('from', scope) +
      dav('where', everyEntry()) +
      dav('orderby', ordered) +
      dav('limit', limit),
  )
  const declarations = Object.entries(PREFIXES)
    .map(([uri, prefix]) => `xmlns:${prefix}="${uri}"`)
    .join(' ')
  const root = qname(Namespace.DAV, 'searchrequest')
  return `<?xml version="1.0" encoding="UTF-8"?><${root} ${declarations}>${basic}</${root}>`
}
