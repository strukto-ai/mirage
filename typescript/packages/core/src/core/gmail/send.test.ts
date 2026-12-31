import { afterEach, expect, it, vi } from 'vitest'
import { decodeBase64 } from '../../stdlib/base64.ts'
import { TokenManager } from '../google/client.ts'
import { forwardMessage, sendMessage } from './send.ts'

afterEach(() => vi.unstubAllGlobals())

it('sends a UTF-8 body with legal MIME lines and refuses multi-line headers', async () => {
  const post = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', post)
  const tm = new TokenManager({ accessToken: 'token' })
  const body = 'café ☕'.repeat(40)
  await sendMessage(tm, 'reader@example.org', 'Hello', body)
  const posted = post.mock.calls[0]?.[1]?.body
  if (typeof posted !== 'string') throw new Error('expected a JSON message body')
  const { raw } = JSON.parse(posted) as { raw: string }
  const mime = new TextDecoder().decode(decodeBase64(raw.replaceAll('-', '+').replaceAll('_', '/')))
  const [headers, encoded = ''] = mime.split('\r\n\r\n')
  expect(headers).toContain('Content-Transfer-Encoding: base64')
  const lines = encoded.split('\r\n')
  expect(lines.every((line) => line.length <= 76)).toBe(true)
  expect(new TextDecoder().decode(decodeBase64(lines.join('')))).toBe(body)
  await expect(sendMessage(tm, 'reader@example.org', 'one\r\ntwo', body)).rejects.toThrow()
  expect(post).toHaveBeenCalledTimes(1)
})

function sentMime(post: { mock: { calls: unknown[][] } }): string {
  const posted = (post.mock.calls.at(-1)?.[1] as RequestInit).body
  if (typeof posted !== 'string') throw new Error('expected a JSON message body')
  const { raw } = JSON.parse(posted) as { raw: string }
  return new TextDecoder().decode(decodeBase64(raw.replaceAll('-', '+').replaceAll('_', '/')))
}

it('adds recipients and files', async () => {
  const post = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', post)
  const tm = new TokenManager({ accessToken: 'token' })
  const data = new TextEncoder().encode('hi')
  await sendMessage(tm, 'bob@example.com', 'Hello', 'See =_part', {
    to: 'dan@example.com',
    cc: 'ann@example.com',
    bcc: 'eve@example.com',
    attachments: [
      { filename: 'packet.pdf', mimeType: 'application/pdf', data },
      { filename: 'café.txt', mimeType: '', data },
    ],
  })
  const mime = sentMime(post)
  expect(mime).toContain('To: bob@example.com, dan@example.com\r\n')
  expect(mime).toContain('Cc: ann@example.com\r\nBcc: eve@example.com\r\n')
  expect(mime).toContain('Content-Type: multipart/mixed; boundary="=_part_"')
  expect(mime.split('--=_part_').length).toBe(5)
  expect(mime).toContain('Content-Disposition: attachment; filename="packet.pdf"\r\n\r\naGk=')
  expect(mime).toContain("filename*=utf-8''caf%C3%A9.txt")
  expect(mime).toContain('Content-Type: text/plain\r\n')
})

it('writes an attachment name that holds a line break as one parameter', async () => {
  const post = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', post)
  const data = new TextEncoder().encode('hi')
  await sendMessage(new TokenManager({ accessToken: 'token' }), 'bob@example.com', 'Hello', 'x', {
    to: '',
    cc: '',
    bcc: '',
    attachments: [{ filename: 'a\r\nX-Added: 1.txt', mimeType: 'text/plain', data }],
  })
  const mime = sentMime(post)
  expect(mime).not.toContain('\r\nX-Added')
  expect(mime).toContain("filename*=utf-8''a%0D%0AX-Added%3A%201.txt")
})

it('forwards the original files under a note', async () => {
  const message = {
    id: 'm1',
    payload: {
      headers: [{ name: 'Subject', value: 'Photos' }],
      parts: [
        { mimeType: 'text/plain', body: { data: 'SGk=' } },
        {
          parts: [{ mimeType: 'text/plain', filename: 'note.txt', body: { data: 'eW8=' } }],
        },
        { parts: [{ parts: [{ filename: 'walk.png', body: { attachmentId: 'a1', size: 2 } }] }] },
      ],
    },
  }
  const post = vi.fn((url: string) =>
    Promise.resolve(
      new Response(JSON.stringify(url.includes('/attachments/') ? { data: 'aGk=' } : message)),
    ),
  )
  vi.stubGlobal('fetch', post)
  await forwardMessage(new TokenManager({ accessToken: 'token' }), 'm1', 'bob@example.com', 'FYI')
  const mime = sentMime(post)
  expect(mime).toContain('Subject: Fwd: Photos')
  expect(mime).toContain('FYI\r\n\r\n---------- Forwarded message')
  expect(mime).toContain('filename="walk.png"\r\n\r\naGk=')
  expect(mime).toContain('filename="note.txt"\r\n\r\neW8=')
})
