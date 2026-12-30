import { describeFile } from '../../commands/builtin/file_sniff.ts'
import type { Files } from '../files.ts'
import { decode } from './io_text.ts'
import { ContentType, FileStat, FileType } from '../../types.ts'

const READ_FILE_MIME = Object.freeze({
  BINARY: 'application/octet-stream',
  CSV: 'text/csv',
  HTML: 'text/html',
  IMAGE_GIF: 'image/gif',
  IMAGE_JPEG: 'image/jpeg',
  IMAGE_PNG: 'image/png',
  IMAGE_WEBP: 'image/webp',
  JSON: 'application/json',
  MARKDOWN: 'text/markdown',
  PDF: 'application/pdf',
  PLAIN_TEXT: 'text/plain',
  SVG: 'image/svg+xml',
} as const)

type ReadFileMime = (typeof READ_FILE_MIME)[keyof typeof READ_FILE_MIME]

const TEXT_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt',
  'yaml',
  'yml',
  'tsv',
  'xml',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'rb',
  'rs',
  'go',
  'java',
  'c',
  'cpp',
  'h',
  'hpp',
  'sh',
  'bash',
  'zsh',
  'sql',
  'log',
  'env',
  'ini',
  'toml',
  'conf',
  'cfg',
])

const MIME_FOR_EXTENSION: Readonly<Record<string, ReadFileMime>> = Object.freeze({
  json: READ_FILE_MIME.JSON,
  jsonl: READ_FILE_MIME.JSON,
  csv: READ_FILE_MIME.CSV,
  html: READ_FILE_MIME.HTML,
  htm: READ_FILE_MIME.HTML,
  md: READ_FILE_MIME.MARKDOWN,
  svg: READ_FILE_MIME.SVG,
  png: READ_FILE_MIME.IMAGE_PNG,
  jpg: READ_FILE_MIME.IMAGE_JPEG,
  jpeg: READ_FILE_MIME.IMAGE_JPEG,
  gif: READ_FILE_MIME.IMAGE_GIF,
  webp: READ_FILE_MIME.IMAGE_WEBP,
  pdf: READ_FILE_MIME.PDF,
})

const MIME_FOR_FILE_TYPE: Readonly<Partial<Record<ContentType, ReadFileMime>>> = Object.freeze({
  [ContentType.JSON]: READ_FILE_MIME.JSON,
  [ContentType.CSV]: READ_FILE_MIME.CSV,
  [ContentType.TEXT]: READ_FILE_MIME.PLAIN_TEXT,
  [ContentType.IMAGE_PNG]: READ_FILE_MIME.IMAGE_PNG,
  [ContentType.IMAGE_JPEG]: READ_FILE_MIME.IMAGE_JPEG,
  [ContentType.IMAGE_GIF]: READ_FILE_MIME.IMAGE_GIF,
  [ContentType.PDF]: READ_FILE_MIME.PDF,
})

const MODEL_IMAGE_MIMES: ReadonlySet<ReadFileMime> = new Set([
  READ_FILE_MIME.IMAGE_JPEG,
  READ_FILE_MIME.IMAGE_PNG,
  READ_FILE_MIME.IMAGE_GIF,
  READ_FILE_MIME.IMAGE_WEBP,
])

interface WorkspaceFileBase {
  path: string
  mimeType: ReadFileMime
  bytes: number
}

export type WorkspaceFileReadResult =
  | (WorkspaceFileBase & { kind: 'text'; content: string })
  | (WorkspaceFileBase & { kind: 'image'; data: Uint8Array })
  | (WorkspaceFileBase & { kind: 'file'; data: Uint8Array; filename: string })
  | (WorkspaceFileBase & { kind: 'binary'; note: string })

export type WorkspaceMediaRead = Extract<WorkspaceFileReadResult, { kind: 'image' | 'file' }>

export type WorkspaceFileReader = (path: string) => Promise<Uint8Array>

function extOf(path: string): string {
  const dot = path.lastIndexOf('.')
  const slash = path.lastIndexOf('/')
  if (dot < 0 || dot < slash) return ''
  return path.slice(dot + 1).toLowerCase()
}

function filenameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  const filename = slash < 0 ? path : path.slice(slash + 1)
  return filename === '' ? 'file' : filename
}

function mimeForExtension(path: string): ReadFileMime | undefined {
  const ext = extOf(path)
  return (
    MIME_FOR_EXTENSION[ext] ??
    (TEXT_FILE_EXTENSIONS.has(ext) ? READ_FILE_MIME.PLAIN_TEXT : undefined)
  )
}

/**
 * The read MIME type of bytes whose name gives none: the mount's content hint,
 * else what `file -i` says of them, where a text charset makes a type the
 * read tool has no name for plain text. An empty file reads as empty text.
 */
function sniffedMime(bytes: Uint8Array, stat: FileStat): ReadFileMime {
  if (stat.content !== null && stat.content !== ContentType.BINARY) {
    return MIME_FOR_FILE_TYPE[stat.content] ?? READ_FILE_MIME.BINARY
  }
  if (bytes.byteLength === 0) return READ_FILE_MIME.PLAIN_TEXT
  const said = describeFile(bytes, bytes.byteLength, null, true)
  const at = said.indexOf('; charset=')
  const type = at === -1 ? said : said.slice(0, at)
  const known = Object.values(READ_FILE_MIME).find((mime) => mime === type)
  if (known !== undefined) return known
  return at === -1 || said.endsWith('; charset=binary')
    ? READ_FILE_MIME.BINARY
    : READ_FILE_MIME.PLAIN_TEXT
}

function mimeFor(path: string, bytes: Uint8Array, stat: FileStat): ReadFileMime {
  const extensionMime = mimeForExtension(path)
  if (extensionMime !== undefined) return extensionMime
  if (extOf(path) !== '') return READ_FILE_MIME.BINARY
  return sniffedMime(bytes, stat)
}

export function mayBeMedia(path: string): boolean {
  const ext = extOf(path)
  if (ext === '') return true
  const mime = MIME_FOR_EXTENSION[ext]
  return mime !== undefined && (MODEL_IMAGE_MIMES.has(mime) || mime === READ_FILE_MIME.PDF)
}

/**
 * A file a model takes as media, from the bytes already read: an image
 * the models read, or a PDF. Its extension decides; a name with none is
 * sniffed from its bytes alone, so no stat is needed beyond the read.
 * Undefined for anything else, which the text read answers.
 */
export function mediaOf(path: string, data: Uint8Array): WorkspaceMediaRead | undefined {
  const ext = extOf(path)
  const mimeType =
    ext === ''
      ? sniffedMime(data, new FileStat({ name: filenameOf(path), type: FileType.FILE }))
      : MIME_FOR_EXTENSION[ext]
  if (mimeType === undefined) return undefined
  const base = { path, mimeType, bytes: data.byteLength }
  if (MODEL_IMAGE_MIMES.has(mimeType)) return { ...base, kind: 'image', data }
  if (mimeType === READ_FILE_MIME.PDF) {
    return { ...base, kind: 'file', data, filename: filenameOf(path) }
  }
  return undefined
}

function isTextMime(mimeType: ReadFileMime): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === READ_FILE_MIME.JSON ||
    mimeType === READ_FILE_MIME.SVG
  )
}

export async function readWorkspaceFile(
  vfs: Files,
  path: string,
  reader?: WorkspaceFileReader,
): Promise<WorkspaceFileReadResult> {
  const stat = await vfs.stat(path)
  if (stat.type === FileType.DIRECTORY) {
    throw new Error(`Cannot read directory as a file: ${path}`)
  }
  const data = reader === undefined ? await vfs.read(path, { raw: true }) : await reader(path)
  const mimeType = mimeFor(path, data, stat)
  const base = { path, mimeType, bytes: data.byteLength }

  if (isTextMime(mimeType)) {
    return {
      ...base,
      kind: 'text',
      content: decode(data),
    }
  }
  if (MODEL_IMAGE_MIMES.has(mimeType)) {
    return { ...base, kind: 'image', data }
  }
  if (mimeType === READ_FILE_MIME.PDF) {
    return { ...base, kind: 'file', data, filename: filenameOf(path) }
  }
  return {
    ...base,
    kind: 'binary',
    note:
      `Binary file ${path} (${mimeType}, ${String(data.byteLength)} bytes). ` +
      'Use the shell tool with commands such as head, file, wc and od to inspect it.',
  }
}
