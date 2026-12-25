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

import { decodeBase64 } from '../../utils/base64.ts'
import type { AskFn } from '../api/client.ts'
import { type TokenManager, gmailBase, googleGet, googleRequest } from '../google/client.ts'
import { compactJsonBytes } from '../render/json.ts'

const QUOTED = /"(?:\\.|[^"\\])*"/g

interface GmailBody {
  data?: string
  size?: number
  attachmentId?: string
}

export interface GmailPayload {
  mimeType?: string
  body?: GmailBody
  headers?: { name?: string; value?: string }[]
  filename?: string
  parts?: GmailPayload[]
}

export interface GmailMessageRaw {
  id?: string
  threadId?: string
  internalDate?: string
  labelIds?: string[]
  snippet?: string
  sizeEstimate?: number
  payload?: GmailPayload
}

export interface GmailMessageStub {
  id: string
  threadId?: string
}

export interface ListMessagesOptions {
  labelId?: string | null
  query?: string | null
  maxResults?: number
}

/**
 * One page of message stubs for a label or query, and the next page's token,
 * null on the last page. Gmail may return fewer than `maxResults` stubs and
 * still name a next page. Mirrors Python's `list_message_page`.
 */
export async function listMessagePage(
  tokenManager: TokenManager,
  opts: ListMessagesOptions = {},
  ask?: AskFn,
): Promise<[GmailMessageStub[], string | null]> {
  const params: Record<string, string | number> = { maxResults: opts.maxResults ?? 50 }
  if (opts.labelId !== undefined && opts.labelId !== null && opts.labelId !== '') {
    params.labelIds = opts.labelId
  }
  if (opts.query !== undefined && opts.query !== null && opts.query !== '') {
    params.q = opts.query
  }
  const url = `${gmailBase(tokenManager)}/users/me/messages`
  const data = (await googleGet(tokenManager, url, params, ask)) as {
    messages?: GmailMessageStub[]
    nextPageToken?: string
  }
  return [data.messages ?? [], data.nextPageToken ?? null]
}

export async function listMessages(
  tokenManager: TokenManager,
  opts: ListMessagesOptions = {},
  ask?: AskFn,
): Promise<GmailMessageStub[]> {
  const [stubs] = await listMessagePage(tokenManager, opts, ask)
  return stubs.slice(0, opts.maxResults ?? 50)
}

export async function getMessageRaw(
  tokenManager: TokenManager,
  messageId: string,
  ask?: AskFn,
): Promise<GmailMessageRaw> {
  const url = `${gmailBase(tokenManager)}/users/me/messages/${messageId}?format=full`
  return (await googleGet(tokenManager, url, undefined, ask)) as GmailMessageRaw
}

export function base64UrlDecodeToBytes(input: string): Uint8Array {
  const padded = input + '=='.slice((input.length + 2) % 4)
  return decodeBase64(padded.replace(/-/g, '+').replace(/_/g, '/'))
}

const DECODER = new TextDecoder('utf-8', { fatal: false })

/** Find the first body of this type outside any attached MIME subtree. */
export function decodeBody(payload: GmailPayload | undefined, mimeType = 'text/plain'): string {
  if (!payload || payload.filename || payload.body?.attachmentId) return ''
  const disposition = extractHeader(payload.headers, 'Content-Disposition')
  if (disposition.split(';', 1)[0]?.trim().toLowerCase() === 'attachment') return ''
  const data = payload.body?.data
  if (payload.mimeType === mimeType && data) return DECODER.decode(base64UrlDecodeToBytes(data))
  for (const part of payload.parts ?? []) {
    const text = decodeBody(part, mimeType)
    if (text !== '') return text
  }
  return ''
}

function decodedSubject(value: string): string {
  let end = -1
  return value.replace(
    /([ \t\r\n]*)=\?([^?\s]+)\?([bq])\?([^?\s]+)\?=/gi,
    (
      word: string,
      space: string,
      charset: string,
      encoding: string,
      payload: string,
      offset: number,
    ) => {
      if (
        /[^!-~]/.test(payload) ||
        (encoding.toLowerCase() === 'q'
          ? /=(?![0-9a-f]{2})/i.test(payload)
          : payload.length % 4 !== 0)
      )
        return word
      try {
        const bytes =
          encoding.toLowerCase() === 'b'
            ? decodeBase64(payload)
            : Uint8Array.from(
                payload
                  .replace(/_/g, ' ')
                  .replace(/=([0-9a-f]{2})/gi, (_, hex: string) =>
                    String.fromCharCode(Number.parseInt(hex, 16)),
                  ),
                (c) => c.charCodeAt(0),
              )
        // TextDecoder maps these ASCII labels to Windows-1252. MIME ASCII is 7-bit.
        if (/^(?:us-ascii|ascii|ansi_x3\.4-1968)$/i.test(charset) && bytes.some((b) => b > 0x7f))
          return word
        const decoded = new TextDecoder(charset, { fatal: true }).decode(bytes)
        if (decoded.includes('\r') || decoded.includes('\n') || decoded.includes('\0')) return word
        const prefix = end === offset ? '' : space
        end = offset + word.length
        return prefix + decoded
      } catch {
        return word
      }
    },
  )
}

export function extractHeader(headers: GmailPayload['headers'], name: string): string {
  if (headers === undefined) return ''
  const lower = name.toLowerCase()
  for (const h of headers) {
    if ((h.name ?? '').toLowerCase() === lower) {
      const value = h.value ?? ''
      return lower === 'subject' && value.includes('=?') ? decodedSubject(value) : value
    }
  }
  return ''
}

export function parseAddress(raw: string) {
  const bare = raw.replace(QUOTED, (quoted) => ' '.repeat(quoted.length))
  const lt = bare.indexOf('<')
  const gt = bare.indexOf('>')
  if (lt > -1 && lt < gt) {
    const name = raw.slice(0, lt).trim().replace(/^"|"$/g, '')
    const email = raw.slice(lt + 1, gt).trim()
    return { name, email }
  }
  return { name: '', email: raw.trim() }
}

function parseAddressList(raw: string): ReturnType<typeof parseAddress>[] {
  if (raw === '') return []
  return raw.split(',').map((a) => parseAddress(a.trim()))
}

export async function getAttachment(
  tokenManager: TokenManager,
  messageId: string,
  attachmentId: string,
  size: number,
): Promise<Uint8Array> {
  const url = `${gmailBase(tokenManager)}/users/me/messages/${messageId}/attachments/${attachmentId}`
  const data = (await googleRequest(tokenManager, 'GET', url, {
    maxBodyBytes: Math.ceil((size * 4) / 3) + 1024,
  })) as { data?: string }
  const raw = data.data ?? ''
  return base64UrlDecodeToBytes(raw)
}

export function extractAttachments(payload: GmailPayload | undefined) {
  const attachments: { filename: string; attachmentId: string; size: number; mimeType: string }[] =
    []
  for (const part of payload?.parts ?? []) {
    const filename = part.filename ?? ''
    const body = part.body ?? {}
    const attachmentId = body.attachmentId ?? ''
    if (filename !== '' && attachmentId !== '') {
      attachments.push({
        filename,
        attachmentId,
        size: body.size ?? 0,
        mimeType: part.mimeType ?? '',
      })
    }
    attachments.push(...extractAttachments(part))
  }
  return attachments
}

export async function getMessageProcessed(tokenManager: TokenManager, messageId: string) {
  const raw = await getMessageRaw(tokenManager, messageId)
  return processMessage(raw)
}

export function processMessage(raw: GmailMessageRaw) {
  const headers = raw.payload?.headers ?? []
  const bodyText = decodeBody(raw.payload)
  return {
    id: raw.id ?? '',
    thread_id: raw.threadId ?? '',
    from: parseAddress(extractHeader(headers, 'From')),
    to: parseAddressList(extractHeader(headers, 'To')),
    cc: parseAddressList(extractHeader(headers, 'Cc')),
    subject: extractHeader(headers, 'Subject'),
    date: extractHeader(headers, 'Date'),
    body_text: bodyText,
    snippet: raw.snippet ?? '',
    labels: raw.labelIds ?? [],
    attachments: extractAttachments(raw.payload).map((a) => ({
      id: a.attachmentId,
      filename: a.filename,
      path: `attachments/${a.attachmentId}_${a.filename}`,
      mime_type: a.mimeType,
      size: a.size,
    })),
  }
}

// The single renderer behind both read and the readdir-time size, so
// stat().size == len(read()) by construction.
export function messageJsonBytes(raw: GmailMessageRaw): Uint8Array {
  return compactJsonBytes(processMessage(raw))
}
