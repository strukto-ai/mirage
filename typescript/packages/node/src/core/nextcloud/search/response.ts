import { isRecord } from '@struktoai/mirage-core/utils/records'
import { CONTENT_LENGTH, LAST_MODIFIED, RESOURCE_TYPE } from './constants.ts'
import { relativePath } from './target.ts'
import type { Property, SearchEntry, SearchTarget, XmlElement } from './types.ts'

export async function parseXml(content: string): Promise<unknown> {
  const { XMLParser } = await import('fast-xml-parser')
  return new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,
    trimValues: false,
  }).parse(content)
}

export function records(value: unknown): XmlElement[] {
  if (Array.isArray(value)) return value.filter(isRecord)
  return isRecord(value) ? [value] : []
}

function stringValue(value: unknown): string | null {
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  return null
}

export function successfulStatus(status: string): boolean {
  return status.split(/\s+/)[1] === '200'
}

function successfulProperties(response: XmlElement): XmlElement[] {
  const properties: XmlElement[] = []
  for (const propstat of records(response.propstat)) {
    const status = stringValue(propstat.status) ?? ''
    if (successfulStatus(status) && isRecord(propstat.prop)) properties.push(propstat.prop)
  }
  if (properties.length === 0) {
    throw new Error('Nextcloud Files Search result has no successful properties')
  }
  return properties
}

function findText(properties: XmlElement[], field: Property): string | null {
  for (const propertySet of properties) {
    const value = stringValue(propertySet[field.name])
    if (value !== null) return value
  }
  return null
}

function hasCollection(properties: XmlElement[]): boolean {
  return properties.some((propertySet) => {
    const resourceType = propertySet[RESOURCE_TYPE.name]
    return isRecord(resourceType) && 'collection' in resourceType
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
  const href = stringValue(response.href)
  if (href === null) throw new Error('Nextcloud Files Search result is missing href')
  const properties = successfulProperties(response)
  const folder = hasCollection(properties)
  return {
    key: relativePath(href, target),
    kind: folder ? 'd' : 'f',
    size: folder ? null : contentLength(properties),
    modified: modifiedText(findText(properties, LAST_MODIFIED)),
  }
}

export async function parsePage(content: string, target: SearchTarget): Promise<SearchEntry[]> {
  const { SyntaxValidator } = await import('fast-xml-validator')
  try {
    const validation = SyntaxValidator.validate(content)
    if (validation !== true) throw new Error(validation.err.msg)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`invalid Nextcloud Files Search XML: ${message}`, { cause: error })
  }
  const parsed = await parseXml(content)
  if (!isRecord(parsed) || !('multistatus' in parsed)) {
    throw new Error('invalid Nextcloud Files Search response')
  }
  const multistatus = parsed.multistatus
  if (multistatus === '') return []
  if (!isRecord(multistatus)) throw new Error('invalid Nextcloud Files Search response')
  return records(multistatus.response).map((response) => parseResponse(response, target))
}
