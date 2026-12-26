import { isRecord, records, stringOf } from '@struktoai/mirage-core/utils/records'
import { PREFIXES } from './constants.ts'
import { Namespace, type XmlElement } from './types.ts'

export function qname(namespace: keyof typeof PREFIXES, name: string): string {
  return `${PREFIXES[namespace]}:${name}`
}

/** A DAV element containing already escaped text or child markup. */
export function dav(name: string, content?: string): string {
  const tag = qname(Namespace.DAV, name)
  return content === undefined ? `<${tag}/>` : `<${tag}>${content}</${tag}>`
}

/** SEARCH requires a well-formed multistatus. Other DAV methods probe for
 * individual properties and tolerate a response that has none. */
export async function parseXml(
  content: string,
  { search = false }: { search?: boolean } = {},
): Promise<XmlElement> {
  if (search) {
    const { SyntaxValidator } = await import('fast-xml-validator')
    try {
      const validation = SyntaxValidator.validate(content)
      if (validation !== true) throw new Error(validation.err.msg)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`invalid Nextcloud Files Search XML: ${message}`, { cause: error })
    }
  }
  const { XMLParser } = await import('fast-xml-parser')
  const parsed: unknown = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,
    trimValues: false,
    isArray: (name) => ['response', 'propstat', 'resourcetype', 'checksums'].includes(name),
  }).parse(content)
  const root = isRecord(parsed) ? parsed.multistatus : undefined
  if (isRecord(root)) return root
  if (search && root !== '') throw new Error('invalid Nextcloud Files Search response')
  return {}
}

/** Property groups answered with HTTP 200, in document order. */
export function successfulProperties(root: XmlElement): XmlElement[] {
  const responses = 'response' in root ? records(root.response) : [root]
  const properties: XmlElement[] = []
  for (const response of responses) {
    for (const group of records(response.propstat)) {
      if (stringOf(group, 'status').split(/\s+/)[1] !== '200') continue
      if (isRecord(group.prop)) properties.push(group.prop)
    }
  }
  return properties
}
