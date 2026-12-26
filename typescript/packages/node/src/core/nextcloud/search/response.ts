import { pickString, records } from '@struktoai/mirage-core/utils/records'
import { CONTENT_LENGTH, LAST_MODIFIED, RESOURCE_TYPE } from './constants.ts'
import { relativePath } from './target.ts'
import type { Property, SearchEntry, SearchTarget, XmlElement } from './types.ts'
import { parseXml, successfulProperties } from './xml.ts'

function findText(properties: XmlElement[], field: Property): string | null {
  for (const propertySet of properties) {
    const value = pickString(propertySet, field.name)
    if (value !== null) return value
  }
  return null
}

function hasCollection(properties: XmlElement[]): boolean {
  return properties.some((propertySet) => {
    return records(propertySet[RESOURCE_TYPE.name]).some((type) => 'collection' in type)
  })
}

// A getlastmodified value as the time a listing records: RFC 3339 in UTC to the
// second, which is all the header carries.
function modifiedText(value: string | null): string | null {
  if (value === null) return null
  const milliseconds = Date.parse(value)
  if (Number.isNaN(milliseconds)) {
    throw new Error(`invalid Nextcloud Files Search timestamp: ${value}`)
  }
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function contentLength(properties: XmlElement[]): number | null {
  const value = findText(properties, CONTENT_LENGTH)
  if (value === null) return null
  const size = Number(value)
  if (!Number.isInteger(size)) throw new Error(`invalid Nextcloud Files Search size: ${value}`)
  return size
}

function parseResponse(response: XmlElement, target: SearchTarget): SearchEntry {
  const href = pickString(response, 'href')
  if (href === null) throw new Error('Nextcloud Files Search result is missing href')
  const properties = successfulProperties(response)
  if (properties.length === 0) {
    throw new Error('Nextcloud Files Search result has no successful properties')
  }
  const folder = hasCollection(properties)
  return {
    key: relativePath(href, target),
    kind: folder ? 'd' : 'f',
    size: folder ? null : contentLength(properties),
    modified: modifiedText(findText(properties, LAST_MODIFIED)),
  }
}

export async function parsePage(content: string, target: SearchTarget): Promise<SearchEntry[]> {
  const root = await parseXml(content, { search: true })
  return records(root.response).map((response) => parseResponse(response, target))
}
