;(function (argv, script, lazy) {
  'use strict'
  const g = globalThis
  // The engine's own modules, held before the program runs: its top-level
  // `const os = require('os')` is a global of its own, which every call
  // below would find in their place.
  const { os, std } = g
  const define = (name, value) => {
    if (!(name in g)) {
      Object.defineProperty(g, name, {
        value,
        writable: true,
        configurable: true,
      })
    }
  }

  // An error the shim raises points at its caller's line, as a builtin's
  // does, rather than at the shim's own frames.
  const ours = new WeakSet()
  const raise = (e) => {
    ours.add(e)
    return e
  }
  const api = (fn) => {
    const call = function (...args) {
      try {
        return fn.apply(this, args)
      } catch (e) {
        if (ours.has(e)) Error.captureStackTrace(e, call)
        throw e
      }
    }
    Object.defineProperty(call, 'name', { value: fn.name })
    return call
  }

  // WASI's errno numbers, the ones std.open and os report, by node's
  // code, the number node reports on Linux and the words it uses
  // (libuv's; the C library's where libuv has none).
  const CODES = {
    1: ['E2BIG', 7, 'argument list too long'],
    2: ['EACCES', 13, 'permission denied'],
    6: ['EAGAIN', 11, 'resource temporarily unavailable'],
    8: ['EBADF', 9, 'bad file descriptor'],
    10: ['EBUSY', 16, 'resource busy or locked'],
    11: ['ECANCELED', 125, 'operation canceled'],
    19: ['EDQUOT', 122],
    20: ['EEXIST', 17, 'file already exists'],
    21: ['EFAULT', 14, 'bad address in system call argument'],
    22: ['EFBIG', 27, 'file too large'],
    27: ['EINTR', 4, 'interrupted system call'],
    28: ['EINVAL', 22, 'invalid argument'],
    29: ['EIO', 5, 'i/o error'],
    31: ['EISDIR', 21, 'illegal operation on a directory'],
    32: ['ELOOP', 40, 'too many symbolic links encountered'],
    33: ['EMFILE', 24, 'too many open files'],
    34: ['EMLINK', 31, 'too many links'],
    37: ['ENAMETOOLONG', 36, 'name too long'],
    41: ['ENFILE', 23, 'file table overflow'],
    43: ['ENODEV', 19, 'no such device'],
    44: ['ENOENT', 2, 'no such file or directory'],
    48: ['ENOMEM', 12, 'not enough memory'],
    51: ['ENOSPC', 28, 'no space left on device'],
    52: ['ENOSYS', 38, 'function not implemented'],
    54: ['ENOTDIR', 20, 'not a directory'],
    55: ['ENOTEMPTY', 39, 'directory not empty'],
    58: ['ENOTSUP', 95, 'operation not supported on socket'],
    59: ['ENOTTY', 25, 'inappropriate ioctl for device'],
    60: ['ENXIO', 6, 'no such device or address'],
    61: ['EOVERFLOW', 75, 'value too large for defined data type'],
    63: ['EPERM', 1, 'operation not permitted'],
    64: ['EPIPE', 32, 'broken pipe'],
    69: ['EROFS', 30, 'read-only file system'],
    70: ['ESPIPE', 29, 'invalid seek'],
    73: ['ETIMEDOUT', 110, 'connection timed out'],
    74: ['ETXTBSY', 26, 'text file is busy'],
    75: ['EXDEV', 18, 'cross-device link not permitted'],
  }
  // A call on a descriptor (read, write, fstat, close) names no path, as
  // node's does not.
  function failure(errno, syscall, file) {
    const [code, number, words] = CODES[errno] || ['UNKNOWN', errno]
    const text = words || std.strerror(errno)
    const e = new Error(
      code +
        ': ' +
        text.charAt(0).toLowerCase() +
        text.slice(1) +
        ', ' +
        syscall +
        (file === undefined ? '' : " '" + file + "'"),
    )
    e.errno = -number
    e.code = code
    e.syscall = syscall
    if (file !== undefined) e.path = file
    return raise(e)
  }
  const check = (r, syscall, file) => {
    if (r < 0) throw failure(-r, syscall, file)
  }

  // Bytes and text. The engine has no TextDecoder, so UTF-8 goes through
  // the URI functions, with a loose decoder for bytes they refuse.
  function latin1(bytes, start, end) {
    let s = ''
    for (let i = start; i < end; i += 8192) {
      const part = bytes.subarray(i, Math.min(end, i + 8192))
      s += String.fromCharCode.apply(null, part)
    }
    return s
  }
  function codes(s, mask) {
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & mask
    return out
  }
  const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
  function utf8Bytes(text) {
    try {
      return codes(unescape(encodeURIComponent(text)), 0xff)
    } catch {
      return codes(unescape(encodeURIComponent(text.replace(LONE, '�'))), 0xff)
    }
  }
  // UTF-8 as the Encoding Standard decodes it, which node follows: each
  // lead byte admits only the second bytes that can follow it, and a
  // sequence cut short gives one U+FFFD for the bytes it took, the byte
  // that cut it read again.
  function looseText(bytes, start, end) {
    const units = []
    let s = ''
    for (let i = start; i < end;) {
      const b = bytes[i++]
      const n =
        b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : 0
      let c = b < 0x80 ? b : 0xfffd
      if (n > 0) {
        let low = b === 0xe0 ? 0xa0 : b === 0xf0 ? 0x90 : 0x80
        let high = b === 0xed ? 0x9f : b === 0xf4 ? 0x8f : 0xbf
        let got = 0
        c = b & (0x3f >> n)
        while (got < n && i < end && bytes[i] >= low && bytes[i] <= high) {
          c = (c << 6) | (bytes[i++] & 0x3f)
          low = 0x80
          high = 0xbf
          got++
        }
        if (got < n) c = 0xfffd
      }
      if (c >= 0x10000) units.push(0xd800 + ((c - 0x10000) >> 10), 0xdc00 + (c & 0x3ff))
      else units.push(c)
      if (units.length >= 8192) {
        s += String.fromCharCode.apply(null, units)
        units.length = 0
      }
    }
    return s + String.fromCharCode.apply(null, units)
  }
  function utf8Text(bytes, start, end) {
    try {
      return decodeURIComponent(escape(latin1(bytes, start, end)))
    } catch {
      return looseText(bytes, start, end)
    }
  }
  function knownEncoding(encoding) {
    const e = String(encoding).toLowerCase()
    if (e === 'utf8' || e === 'utf-8') return 'utf8'
    if (e === 'latin1' || e === 'binary') return 'latin1'
    if (['ucs2', 'ucs-2', 'utf16le', 'utf-16le'].includes(e)) return 'utf16le'
    return ['ascii', 'base64', 'base64url', 'hex'].includes(e) ? e : null
  }
  function encodingName(encoding) {
    const e = knownEncoding(encoding)
    if (e !== null) return e
    const err = new TypeError('Unknown encoding: ' + encoding)
    err.code = 'ERR_UNKNOWN_ENCODING'
    throw raise(err)
  }
  function bytesOf(text, encoding) {
    const e = encodingName(encoding)
    if (e === 'utf8') return utf8Bytes(text)
    if (e === 'utf16le') {
      const out = new Uint8Array(text.length * 2)
      for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i)
        out[2 * i] = unit & 255
        out[2 * i + 1] = unit >> 8
      }
      return out
    }
    if (e === 'hex') {
      const out = new Uint8Array(text.length >> 1)
      for (let i = 0; i < out.length; i++) {
        const v = parseInt(text.substr(i * 2, 2), 16)
        if (Number.isNaN(v)) return out.subarray(0, i)
        out[i] = v
      }
      return out
    }
    if (e === 'base64' || e === 'base64url') {
      let s = text.replace(/-/g, '+').replace(/_/g, '/')
      s = s.replace(/[^A-Za-z0-9+/]/g, '')
      if (s.length % 4 === 1) s = s.slice(0, -1)
      while (s.length % 4) s += '='
      return codes(atob(s), 0xff)
    }
    return codes(text, 0xff)
  }
  const HEX = '0123456789abcdef'
  function textOf(bytes, encoding, start, end) {
    const e = encodingName(encoding)
    if (e === 'utf8') return utf8Text(bytes, start, end)
    if (e === 'utf16le') {
      let s = ''
      for (let i = start; i + 1 < end; i += 2)
        s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8))
      return s
    }
    if (e === 'latin1') return latin1(bytes, start, end)
    if (e === 'ascii') {
      return latin1(
        bytes.map((b) => b & 0x7f),
        start,
        end,
      )
    }
    if (e === 'hex') {
      let s = ''
      for (let i = start; i < end; i++) {
        s += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15]
      }
      return s
    }
    const b64 = btoa(latin1(bytes, start, end))
    if (e === 'base64') return b64
    return rstrip(b64, '=').replace(/\+/g, '-').replace(/\//g, '_')
  }
  const view = (data) =>
    ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data)

  class Buffer extends Uint8Array {
    static from(value, encoding, length) {
      if (typeof value === 'string') {
        const bytes = bytesOf(value, encoding === undefined ? 'utf8' : encoding)
        return new Buffer(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      }
      if (value instanceof ArrayBuffer) {
        return new Buffer(value, encoding || 0, length)
      }
      return new Buffer(value)
    }
    static alloc(size, fill, encoding) {
      const b = new Buffer(size)
      if (fill === undefined) return b
      if (typeof fill === 'number') return b.fill(fill & 255)
      const bytes =
        typeof fill === 'string'
          ? bytesOf(fill, encoding === undefined ? 'utf8' : encoding)
          : view(fill)
      if (bytes.length === 0) return b
      for (let i = 0; i < size; i++) b[i] = bytes[i % bytes.length]
      return b
    }
    static isBuffer(value) {
      return value instanceof Buffer
    }
    static byteLength(value, encoding) {
      if (typeof value !== 'string') return value.byteLength
      return bytesOf(value, encoding === undefined ? 'utf8' : encoding).length
    }
    static concat(list, total) {
      const size = total === undefined ? list.reduce((n, b) => n + b.length, 0) : total
      const out = new Buffer(size)
      let at = 0
      for (const b of list) {
        if (at >= size) break
        out.set(b.subarray(0, size - at), at)
        at += Math.min(b.length, size - at)
      }
      return out
    }
    toString(encoding, start, end) {
      const size = this.length
      if (start > 0 && start >= size) return ''
      const from = start > 0 ? Math.trunc(start) : 0
      const to = end === undefined || end > size ? size : Math.trunc(end) || 0
      if (from >= to) return ''
      return textOf(this, encoding === undefined ? 'utf8' : encoding, from, to)
    }
    toJSON() {
      return { type: 'Buffer', data: Array.from(this) }
    }
    equals(other) {
      return this.length === other.length && this.every((b, i) => b === other[i])
    }
  }
  class TextEncoder {
    get encoding() {
      return 'utf-8'
    }
    encode(text) {
      return utf8Bytes(text === undefined ? '' : String(text))
    }
  }
  class TextDecoder {
    constructor(label) {
      if (label !== undefined && encodingName(label) !== 'utf8') {
        throw new RangeError('The "' + label + '" encoding is not supported')
      }
    }
    get encoding() {
      return 'utf-8'
    }
    decode(input) {
      if (input === undefined) return ''
      const bytes = view(input)
      const s = utf8Text(bytes, 0, bytes.length)
      return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
    }
  }

  // Printing as node does: util.format's placeholders, and values shown
  // the way util.inspect shows them, broken over lines past 80 columns.
  const IDENT = /^[A-Za-z_$][\w$]*$/
  function quote(s) {
    const q = s.includes("'") && !s.includes('"') ? '"' : "'"
    const body = s
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t')
      .split(q)
      .join('\\' + q)
    return q + body + q
  }
  function rstrip(s, c) {
    let end = s.length
    while (end > 0 && s[end - 1] === c) end--
    return s.slice(0, end)
  }
  function errorText(e) {
    const head = String(e)
    const stack = typeof e.stack === 'string' ? e.stack.trimEnd() : ''
    if (stack === '' || stack.startsWith(head)) return stack || head
    return head + '\n' + stack
  }
  function nameOf(value) {
    const proto = Object.getPrototypeOf(value)
    const ctor = proto && proto.constructor
    return typeof ctor === 'function' ? ctor.name : ''
  }
  function show(value, depth, seen, indent, refs = new Map()) {
    switch (typeof value) {
      case 'string':
        return quote(value)
      case 'number':
        return Object.is(value, -0) ? '-0' : String(value)
      case 'bigint':
        return value + 'n'
      case 'function': {
        const name = value.name || '(anonymous)'
        if (/^class\b/.test(Function.prototype.toString.call(value))) {
          return '[class ' + name + ']'
        }
        return value.name ? '[Function: ' + name + ']' : '[Function ' + name + ']'
      }
      case 'object':
        break
      default:
        return String(value)
    }
    if (value === null) return 'null'
    if (seen.includes(value)) {
      if (!refs.has(value)) refs.set(value, refs.size + 1)
      return '[Circular *' + refs.get(value) + ']'
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    }
    if (value instanceof RegExp) return String(value)
    if (value instanceof Buffer) {
      const shown = Array.from(value.subarray(0, 50), (b) => HEX[b >> 4] + HEX[b & 15])
      const more = value.length > 50 ? ' ... ' + (value.length - 50) + ' more bytes' : ''
      return '<Buffer' + (shown.length ? ' ' + shown.join(' ') : '') + more + '>'
    }
    if (value instanceof Promise) return 'Promise {}'
    const error = value instanceof Error
    if (depth < 0 && !error) {
      return Array.isArray(value) ? '[Array]' : '[' + (nameOf(value) || 'Object') + ']'
    }
    const inner = seen.concat([value])
    const at = (v) => show(v, depth - 1, inner, indent + 2, refs)
    let start = ''
    let open = '{'
    let close = '}'
    let parts
    if (Array.isArray(value)) {
      open = '['
      close = ']'
      parts = value.slice(0, 100).map(at)
      if (value.length > 100) {
        parts.push('... ' + (value.length - 100) + ' more items')
      }
    } else if (loaded !== null && value instanceof loaded.URL) {
      start = 'URL '
      parts = loaded.URL_FIELDS.map((k) => k + ': ' + at(value[k]))
    } else if (loaded !== null && value instanceof loaded.URLSearchParams) {
      start = 'URLSearchParams '
      parts = Array.from(value, ([k, v]) => quote(k) + ' => ' + quote(v))
    } else if (value instanceof Map) {
      start = 'Map(' + value.size + ') '
      parts = Array.from(value, ([k, v]) => at(k) + ' => ' + at(v))
    } else if (value instanceof Set) {
      start = 'Set(' + value.size + ') '
      parts = Array.from(value, at)
    } else if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      start = nameOf(value) + '(' + value.length + ') '
      open = '['
      close = ']'
      parts = Array.from(value.subarray(0, 100), at)
    } else {
      const keys = Object.keys(value).map((k) => [IDENT.test(k) ? k : quote(k), k])
      for (const s of Object.getOwnPropertySymbols(value)) {
        if (Object.prototype.propertyIsEnumerable.call(value, s)) {
          keys.push(['[' + s.toString() + ']', s])
        }
      }
      const shown = (k) => {
        const d = Object.getOwnPropertyDescriptor(value, k)
        if (d === undefined || 'value' in d) return at(value[k])
        if (d.get && d.set) return '[Getter/Setter]'
        return d.get ? '[Getter]' : '[Setter]'
      }
      parts = keys.map(([label, k]) => label + ': ' + shown(k))
      if (error) start = errorText(value) + ' '
      else if (Object.getPrototypeOf(value) === null) {
        start = '[Object: null prototype] '
      } else {
        const name = nameOf(value)
        if (name && name !== 'Object') start = name + ' '
      }
    }
    if (parts.length === 0) return error ? start.slice(0, -1) : start + open + close
    // An object a value inside it points back at is marked, as node does.
    const ref = refs.has(value) ? '<ref *' + refs.get(value) + '> ' : ''
    const width = parts.reduce((n, p) => n + p.length + 2, 0)
    const fits = width + indent + start.length + open.length + 10 <= 80
    if (fits && !start.includes('\n') && !parts.some((p) => p.includes('\n'))) {
      return ref + start + open + ' ' + parts.join(', ') + ' ' + close
    }
    const pad = '\n' + ' '.repeat(indent)
    const lines = parts.join(',' + pad + '  ')
    return ref + start + open + pad + '  ' + lines + pad + close
  }
  const inspect = (value, options) => {
    const depth = options && options.depth !== undefined ? options.depth : 2
    return show(value, depth === null ? Infinity : depth, [], 0)
  }
  function format(args) {
    if (args.length === 1 && typeof args[0] === 'string') return args[0]
    const formatted = typeof args[0] === 'string'
    let at = 0
    let head = ''
    if (formatted) {
      at = 1
      head = args[0].replace(/%[sdifjoOc%]/g, (m) => {
        if (m === '%%') return '%'
        if (at >= args.length) return m
        const v = args[at++]
        switch (m[1]) {
          case 's':
            if (typeof v === 'string') return v
            if (typeof v === 'bigint') return v + 'n'
            return typeof v === 'object' && v !== null ? show(v, 0, [], 0) : String(v)
          case 'd':
          case 'i':
          case 'f':
            if (typeof v === 'bigint') return m[1] === 'f' ? String(Number(v)) : v + 'n'
            if (typeof v === 'symbol' || (typeof v === 'object' && v !== null)) {
              return 'NaN'
            }
            return String(m[1] === 'i' ? parseInt(v) : m[1] === 'f' ? parseFloat(v) : Number(v))
          case 'j':
            try {
              return JSON.stringify(v)
            } catch {
              return '[Circular]'
            }
          case 'c':
            return ''
          default:
            return show(v, m[1] === 'o' ? 4 : 2, [], 0)
        }
      })
    }
    const rest = args.slice(at).map((v) => (typeof v === 'string' ? v : inspect(v)))
    return (formatted ? [head] : []).concat(rest).join(' ')
  }
  const printer =
    (file) =>
    (...args) => {
      file.puts(format(args) + '\n')
    }
  console.log = printer(std.out)
  console.info = console.log
  console.debug = console.log
  console.error = printer(std.err)
  console.warn = console.error
  console.dir = (value, options) => {
    std.out.puts(inspect(value, options) + '\n')
  }
  console.assert = (ok, ...message) => {
    if (!ok) {
      std.err.puts('Assertion failed' + (message.length ? ': ' + format(message) : '') + '\n')
    }
  }

  // path, POSIX only.
  const posix = {
    sep: '/',
    delimiter: ':',
    isAbsolute: (p) => String(p).startsWith('/'),
    normalize(p) {
      p = String(p)
      if (p === '') return '.'
      const absolute = p.startsWith('/')
      const out = []
      for (const part of p.split('/')) {
        if (part === '' || part === '.') continue
        if (part !== '..') out.push(part)
        else if (out.length && out[out.length - 1] !== '..') out.pop()
        else if (!absolute) out.push('..')
      }
      let r = out.join('/')
      if (r === '' && !absolute) r = '.'
      if (p.endsWith('/') && r !== '') r += '/'
      return (absolute ? '/' : '') + r
    },
    join(...parts) {
      const joined = parts
        .map(String)
        .filter((p) => p !== '')
        .join('/')
      return joined === '' ? '.' : posix.normalize(joined)
    },
    resolve(...parts) {
      let r = ''
      for (let i = parts.length - 1; i >= 0 && !r.startsWith('/'); i--) {
        const p = String(parts[i])
        if (p !== '') r = p + (r ? '/' + r : '')
      }
      if (!r.startsWith('/')) r = process.cwd() + (r ? '/' + r : '')
      const n = posix.normalize(r)
      return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n
    },
    dirname(p) {
      p = String(p)
      if (p === '') return '.'
      const s = rstrip(p, '/')
      if (s === '') return '/'
      const i = s.lastIndexOf('/')
      if (i < 0) return '.'
      return rstrip(s.slice(0, i), '/') || '/'
    },
    basename(p, ext) {
      if (ext !== undefined && String(p) === ext) return ''
      const s = rstrip(String(p), '/')
      let b = s.slice(s.lastIndexOf('/') + 1)
      if (ext !== undefined && b !== ext && b.endsWith(ext)) {
        b = b.slice(0, b.length - ext.length)
      }
      return b
    },
    extname(p) {
      const b = posix.basename(p)
      const i = b.lastIndexOf('.')
      return i <= 0 || b === '..' ? '' : b.slice(i)
    },
    relative(from, to) {
      const a = posix.resolve(from).split('/').filter(Boolean)
      const b = posix.resolve(to).split('/').filter(Boolean)
      let i = 0
      while (i < a.length && i < b.length && a[i] === b[i]) i++
      return a
        .slice(i)
        .map(() => '..')
        .concat(b.slice(i))
        .join('/')
    },
    parse(p) {
      p = String(p)
      const base = posix.basename(p)
      const ext = posix.extname(p)
      const dir = p.includes('/') ? posix.dirname(p) : ''
      return {
        root: p.startsWith('/') ? '/' : '',
        dir,
        base,
        ext,
        name: ext ? base.slice(0, -ext.length) : base,
      }
    },
    format(o) {
      const dir = o.dir || o.root || ''
      const base = o.base || (o.name || '') + (o.ext || '')
      return dir === '' ? base : dir === o.root ? dir + base : dir + '/' + base
    },
  }
  posix.posix = posix

  // fs, its synchronous calls over std and os, and the callback and
  // promise forms of each.
  // stdin, read as it arrives, at the one position fs.readFileSync(0),
  // process.stdin and readline all take from.
  let stdinEnded = false
  function stdinChunk() {
    if (stdinEnded) return null
    const buffer = new ArrayBuffer(65536)
    const n = os.read(0, buffer, 0, buffer.byteLength)
    if (n <= 0) {
      stdinEnded = true
      return null
    }
    return new Buffer(buffer, 0, n)
  }
  function stdinRest() {
    const chunks = []
    for (let c = stdinChunk(); c !== null; c = stdinChunk()) chunks.push(c)
    return Buffer.concat(chunks)
  }
  // Text from chunks, in an encoding: what ends whole now and the rest with
  // the next chunk (a character UTF-8 splits, a group of fewer than three
  // bytes base64 would pad), and all of it at null.
  function textStream(encoding) {
    const e = encodingName(encoding)
    let carry = new Uint8Array(0)
    return (chunk) => {
      let bytes = chunk === null ? carry : Buffer.concat([carry, chunk])
      let cut = bytes.length
      if (chunk !== null && e === 'utf8') {
        let i = bytes.length
        while (i > 0 && bytes.length - i < 3 && (bytes[i - 1] & 0xc0) === 0x80) {
          i--
        }
        const lead = i > 0 ? bytes[i - 1] : 0
        const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
        if (i > 0 && size > bytes.length - i + 1) cut = i - 1
      } else if (chunk !== null && e.startsWith('base64')) {
        cut -= bytes.length % 3
      } else if (chunk !== null && e === 'utf16le') {
        cut -= bytes.length % 2
        const unit = cut >= 2 ? bytes[cut - 2] | (bytes[cut - 1] << 8) : 0
        if (unit >= 0xd800 && unit <= 0xdbff) cut -= 2
      }
      carry = bytes.slice(cut)
      bytes = bytes.subarray(0, cut)
      return textOf(bytes, e, 0, bytes.length)
    }
  }
  const isStdin = (file) => file === 0 || file === '/dev/stdin'
  const encodingOf = (options) =>
    (typeof options === 'string' ? options : options && options.encoding) || null
  const flagOf = (options, fallback) =>
    (options && typeof options === 'object' && options.flag) || fallback
  function open(file, mode, syscall) {
    const e = {}
    const f = std.open(String(file), mode, e)
    if (f === null) throw failure(e.errno, syscall, file)
    return f
  }
  function lookup(stat, syscall, file) {
    const [st, errno] = stat(String(file))
    if (errno !== 0) throw failure(errno, syscall, file)
    return st
  }
  // The WASI build has no lstat or realpath: stat stands in for lstat,
  // and a path resolves to itself once it is there.
  const lstat = os.lstat || os.stat
  const TYPE = Symbol('type')
  const kind = (mode) => mode & os.S_IFMT
  class Stats {
    constructor(st) {
      for (const k of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev']) {
        this[k] = st[k]
      }
      this.size = st.size
      this.blocks = st.blocks
      this.atimeMs = st.atime
      this.mtimeMs = st.mtime
      this.ctimeMs = st.ctime
      this.atime = new Date(st.atime)
      this.mtime = new Date(st.mtime)
      this.ctime = new Date(st.ctime)
    }
    isFile() {
      return kind(this.mode) === os.S_IFREG
    }
    isDirectory() {
      return kind(this.mode) === os.S_IFDIR
    }
    isSymbolicLink() {
      return kind(this.mode) === os.S_IFLNK
    }
  }
  class Dirent {
    constructor(name, dir, mode) {
      this.name = name
      this.parentPath = dir
      this.path = dir
      Object.defineProperty(this, TYPE, { value: kind(mode) })
    }
    isFile() {
      return this[TYPE] === os.S_IFREG
    }
    isDirectory() {
      return this[TYPE] === os.S_IFDIR
    }
    isSymbolicLink() {
      return this[TYPE] === os.S_IFLNK
    }
  }
  // A directory's names, sorted, without . and ..
  function listNames(dir, file, syscall) {
    const [list, errno] = os.readdir(dir)
    if (errno !== 0) throw failure(errno, syscall, file)
    return list.filter((n) => n !== '.' && n !== '..').sort()
  }
  // An open directory read an entry at a time, as node's fs.Dir.
  const LEFT = Symbol('left')
  const BASE = Symbol('base')
  function dirClosed() {
    const e = new Error('Directory handle was closed')
    e.code = 'ERR_DIR_CLOSED'
    return raise(e)
  }
  // What run answers, to done as node's callbacks hear it (with more after
  // the result), or as a promise where there is no done.
  const settle = (done, run, ...more) => {
    if (typeof done !== 'function') return new Promise((resolve) => resolve(run()))
    let result
    let error = null
    try {
      result = run()
    } catch (e) {
      error = e
    }
    queueMicrotask(() => (error ? done(error) : done(null, result, ...more)))
  }
  class Dir {
    constructor(path, left) {
      this.path = path
      Object.defineProperty(this, LEFT, { value: left, writable: true })
      Object.defineProperty(this, BASE, { value: posix.resolve(path) })
    }
    readSync() {
      if (this[LEFT] === null) throw dirClosed()
      const name = this[LEFT].shift()
      if (name === undefined) return null
      const [st] = lstat(posix.join(this[BASE], name))
      return new Dirent(name, this.path, st ? st.mode : 0)
    }
    read(done) {
      return settle(done, () => this.readSync())
    }
    closeSync() {
      if (this[LEFT] === null) throw dirClosed()
      this[LEFT] = null
    }
    close(done) {
      return settle(done, () => this.closeSync())
    }
    async *[Symbol.asyncIterator]() {
      try {
        for (let e = this.readSync(); e !== null; e = this.readSync()) yield e
      } finally {
        if (this[LEFT] !== null) this.closeSync()
      }
    }
  }
  // Open flags as node takes them, a name or the bits fs.constants holds
  // (Linux's), in the engine's own bits.
  const O = {
    O_RDONLY: 0,
    O_WRONLY: 1,
    O_RDWR: 2,
    O_CREAT: 64,
    O_EXCL: 128,
    O_TRUNC: 512,
    O_APPEND: 1024,
  }
  const FLAGS = Object.create(null)
  for (const [names, bits] of [
    ['r rs sr', O.O_RDONLY],
    ['r+ rs+ sr+', O.O_RDWR],
    ['w', O.O_TRUNC | O.O_CREAT | O.O_WRONLY],
    ['wx xw', O.O_TRUNC | O.O_CREAT | O.O_WRONLY | O.O_EXCL],
    ['w+', O.O_TRUNC | O.O_CREAT | O.O_RDWR],
    ['wx+ xw+', O.O_TRUNC | O.O_CREAT | O.O_RDWR | O.O_EXCL],
    ['a as sa', O.O_APPEND | O.O_CREAT | O.O_WRONLY],
    ['ax xa', O.O_APPEND | O.O_CREAT | O.O_WRONLY | O.O_EXCL],
    ['a+ as+ sa+', O.O_APPEND | O.O_CREAT | O.O_RDWR],
    ['ax+ xa+', O.O_APPEND | O.O_CREAT | O.O_RDWR | O.O_EXCL],
  ]) {
    for (const name of names.split(' ')) FLAGS[name] = bits
  }
  function flagsOf(flags) {
    const bits = typeof flags === 'number' ? flags : FLAGS[flags]
    if (bits === undefined) {
      const e = new TypeError("The argument 'flags' is invalid. Received " + inspect(flags))
      e.code = 'ERR_INVALID_ARG_VALUE'
      throw raise(e)
    }
    let mine = [os.O_RDONLY, os.O_WRONLY, os.O_RDWR][bits & 3]
    if (bits & O.O_CREAT) mine |= os.O_CREAT
    if (bits & O.O_EXCL) mine |= os.O_EXCL
    if (bits & O.O_TRUNC) mine |= os.O_TRUNC
    if (bits & O.O_APPEND) mine |= os.O_APPEND
    return mine
  }
  const modeOf = (mode, fallback) =>
    mode === undefined || mode === null
      ? fallback
      : typeof mode === 'string'
        ? parseInt(mode, 8)
        : mode
  // Each descriptor openSync hands out, by the path it opened, resolved
  // where it opened: the engine has no fstat, so fstat stats that path.
  const opened = new Map()
  function openFd(file, flags, mode) {
    const fd = os.open(String(file), flagsOf(flags), modeOf(mode, 0o666))
    if (fd < 0) throw failure(-fd, 'open', file)
    opened.set(fd, posix.resolve(String(file)))
    return fd
  }
  // The host lets a descriptor go even when its close fails (a write it
  // held that would not land), so it is forgotten either way.
  function closeFd(fd) {
    const r = os.close(fd)
    opened.delete(fd)
    check(r, 'close')
  }
  // The size the descriptor's own file has now, by a seek to its end and
  // back; null where no seek answers (a pipe, a device, a directory).
  function seekSize(fd) {
    const here = os.seek(fd, 0, std.SEEK_CUR)
    if (here < 0) return null
    const end = os.seek(fd, 0, std.SEEK_END)
    os.seek(fd, here, std.SEEK_SET)
    return end < 0 ? null : end
  }
  const sizeOf = (fd) => seekSize(fd) ?? 0
  // The rest of an open file, read as node reads it: in reads up to the
  // size stat gives, or chunk by chunk to the end where it gives none.
  function readAll(fd, size) {
    let buffer = new ArrayBuffer(size > 0 ? size : 65536)
    let n = 0
    for (;;) {
      if (n === buffer.byteLength) {
        if (size > 0) break
        const grown = new Uint8Array(buffer.byteLength * 2)
        grown.set(new Uint8Array(buffer))
        buffer = grown.buffer
      }
      const r = os.read(fd, buffer, n, buffer.byteLength - n)
      if (r < 0) throw failure(-r, 'read')
      if (r === 0) break
      n += r
    }
    return new Buffer(buffer, 0, n)
  }
  function readBytes(file) {
    if (isStdin(file)) return stdinRest()
    if (typeof file === 'number') return readAll(file, sizeOf(file))
    const st = lookup(os.stat, 'open', file)
    if (kind(st.mode) === os.S_IFDIR) throw failure(31, 'read')
    const fd = os.open(String(file), os.O_RDONLY)
    if (fd < 0) throw failure(-fd, 'open', file)
    try {
      return readAll(fd, kind(st.mode) === os.S_IFREG ? sizeOf(fd) : 0)
    } finally {
      os.close(fd)
    }
  }
  // What a copy of a file carries: node's copies the size the source's
  // stat gives, so a device, which gives none, copies as an empty file.
  function copiedBytes(file) {
    const [st, errno] = os.stat(String(file))
    const type = errno === 0 ? kind(st.mode) : 0
    return type === os.S_IFCHR || type === os.S_IFBLK ? new Uint8Array(0) : readBytes(file)
  }
  // Bytes a write takes, as node's writeSync takes them.
  function bytesFor(data, encoding) {
    if (typeof data === 'string') return bytesOf(data, encoding || 'utf8')
    if (ArrayBuffer.isView(data)) return view(data)
    const e = new TypeError(
      'The "buffer" argument must be of type string or an instance of Buffer, ' +
        'TypedArray, or DataView. Received ' +
        (data === null || data === undefined
          ? String(data)
          : 'type ' + typeof data + ' (' + inspect(data) + ')'),
    )
    e.code = 'ERR_INVALID_ARG_TYPE'
    throw raise(e)
  }
  const OFFSET_BOUND = '>= 0 && <= ' + Number.MAX_SAFE_INTEGER
  // A received number as node shows it, an integer past 2 ** 32 with its
  // digits grouped by threes.
  function outOfRange(name, bound, received) {
    let shown = String(received)
    if (Number.isInteger(received) && Math.abs(received) > 2 ** 32) {
      const start = shown[0] === '-' ? 1 : 0
      let grouped = ''
      let i = shown.length
      for (; i >= start + 4; i -= 3) grouped = '_' + shown.slice(i - 3, i) + grouped
      shown = shown.slice(0, i) + grouped
    }
    const e = new RangeError(
      'The value of "' + name + '" is out of range. It must be ' + bound + '. Received ' + shown,
    )
    e.code = 'ERR_OUT_OF_RANGE'
    return raise(e)
  }
  // A position as node takes one: a whole number from 0 up.
  function checkPosition(name, value) {
    if (!Number.isInteger(value)) throw outOfRange(name, 'an integer', value)
    if (value < 0 || value > Number.MAX_SAFE_INTEGER) throw outOfRange(name, OFFSET_BOUND, value)
  }
  // At a position, a read or write that leaves the descriptor's own
  // position where it was, as pread and pwrite do; at none, one at that
  // position.
  function onFd(fd, position, syscall, io) {
    const at =
      position === undefined || position === null || position === -1 ? null : Number(position)
    const here = at === null ? 0 : os.seek(fd, 0, std.SEEK_CUR)
    if (here < 0) throw failure(-here, syscall)
    if (at !== null) check(os.seek(fd, at, std.SEEK_SET), syscall)
    try {
      const n = io()
      if (n < 0) throw failure(-n, syscall)
      return n
    } finally {
      if (at !== null) os.seek(fd, here, std.SEEK_SET)
    }
  }
  function readFd(fd, buffer, offset, length, position) {
    if (offset !== null && typeof offset === 'object') {
      ;({ offset, length, position } = offset)
    }
    const bytes = view(buffer)
    const from = offset === undefined || offset === null ? 0 : offset
    checkPosition('offset', from)
    const size = (length === undefined || length === null ? bytes.byteLength - from : length) | 0
    if (size === 0) return 0
    if (size < 0) throw outOfRange('length', '>= 0', size)
    if (from + size > bytes.byteLength) {
      throw outOfRange('length', '<= ' + (bytes.byteLength - from), size)
    }
    return onFd(fd, position, 'read', () =>
      os.read(fd, bytes.buffer, bytes.byteOffset + from, size),
    )
  }
  function writeFd(fd, data, offset, length, position) {
    let bytes
    let from = 0
    let size
    if (typeof data === 'string') {
      bytes = bytesFor(data, length)
      position = offset
      size = bytes.byteLength
    } else {
      bytes = bytesFor(data)
      if (offset !== null && typeof offset === 'object') {
        ;({ offset, length, position } = offset)
      }
      from = offset === undefined || offset === null ? 0 : offset
      size = length === undefined || length === null ? bytes.byteLength - from : length
      checkPosition('offset', from)
      if (from > bytes.byteLength) throw outOfRange('offset', '<= ' + bytes.byteLength, from)
      if (size > bytes.byteLength - from) {
        throw outOfRange('length', '<= ' + (bytes.byteLength - from), size)
      }
      if (size < 0) throw outOfRange('length', '>= 0', size)
      if (!Number.isInteger(size)) throw outOfRange('length', 'an integer', size)
    }
    const at = bytes.byteOffset + from
    // stdout and stderr go through the files console prints to, so what
    // each prints keeps its order.
    const out = fd === 1 ? std.out : fd === 2 ? std.err : null
    if (out !== null) return out.write(bytes.buffer, at, size)
    return onFd(fd, position, 'write', () => os.write(fd, bytes.buffer, at, size))
  }
  function write(file, data, options, flag) {
    const encoding = encodingOf(options)
    if (typeof file === 'number') {
      const bytes =
        ArrayBuffer.isView(data) || data instanceof ArrayBuffer
          ? view(data)
          : bytesOf(String(data), encoding || 'utf8')
      for (let at = 0, n = 1; at < bytes.byteLength && n > 0; at += n) {
        n = writeFd(file, bytes.subarray(at))
      }
      return
    }
    if (typeof data === 'string' && encoding && encodingName(encoding) !== 'utf8') {
      data = Buffer.from(data, encoding)
    }
    const f = open(file, flagOf(options, flag), 'open')
    let error = null
    try {
      if (typeof data === 'string') f.puts(data)
      else if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) {
        const bytes = view(data)
        f.write(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      } else f.puts(String(data))
      if (f.error()) error = failure(29, 'write', file)
    } catch (e) {
      error = e
    }
    const closed = f.close()
    if (error === null && closed < 0) error = failure(-closed, 'write', file)
    if (error !== null) throw error
  }
  // An entry, and what is in it first only when it is a directory with
  // entries. remove takes a link itself, never what it points at, so the
  // walk never leaves the tree through one, though stat follows links.
  function removeTree(at, file, force) {
    const r = os.remove(at)
    if (r === -44 && force) return
    if (r !== -55) return check(r, 'rm', file)
    const [names, errno] = os.readdir(at)
    if (errno === 44 && force) return
    if (errno !== 0) throw failure(errno, 'rm', file)
    for (const name of names) {
      if (name !== '.' && name !== '..') {
        removeTree(posix.join(at, name), file, force)
      }
    }
    const last = os.remove(at)
    if (!(last === -44 && force)) check(last, 'rm', file)
  }
  const fs = {
    // Text through the engine's own loader, which decodes UTF-8 natively;
    // bytes in one read of the size stat gives.
    readFileSync(file, options) {
      const encoding = encodingOf(options)
      const named = typeof file !== 'number' && !isStdin(file)
      if (encoding !== null && encodingName(encoding) === 'utf8' && named) {
        if (kind(lookup(os.stat, 'open', file).mode) === os.S_IFDIR) {
          throw failure(31, 'read')
        }
        const text = std.loadFile(String(file))
        if (text !== null) return text
        open(file, 'r', 'open').close()
        throw failure(29, 'read')
      }
      const bytes = readBytes(file)
      return encoding === null ? bytes : bytes.toString(encoding)
    },
    writeFileSync(file, data, options) {
      write(file, data, options, 'w')
    },
    appendFileSync(file, data, options) {
      write(file, data, options, 'a')
    },
    copyFileSync(from, to, mode) {
      const excl = (mode | 0) & 1
      write(to, copiedBytes(from), null, excl ? 'wx' : 'w')
    },
    existsSync(file) {
      if (isStdin(file)) return true
      return typeof file === 'string' && os.stat(file)[1] === 0
    },
    accessSync(file) {
      lookup(os.stat, 'access', file)
    },
    statSync(file, options) {
      const [st, errno] = os.stat(String(file))
      if (errno === 0) return new Stats(st)
      if (errno === 44 && options && options.throwIfNoEntry === false) return
      throw failure(errno, 'stat', file)
    },
    lstatSync(file, options) {
      const [st, errno] = lstat(String(file))
      if (errno === 0) return new Stats(st)
      if (errno === 44 && options && options.throwIfNoEntry === false) return
      throw failure(errno, 'lstat', file)
    },
    // recursive reads as node's does, directory by directory in the order
    // it meets them: names relative to file, each directory found by stat
    // (a link to one is read too), or entries whose own type says which to
    // read (a link never is).
    readdirSync(file, options) {
      const types = Boolean(options && options.withFileTypes)
      const recursive = Boolean(options && options.recursive)
      const out = []
      const queue = [[String(file), '']]
      for (let i = 0; i < queue.length; i++) {
        const [dir, under] = queue[i]
        for (const name of listNames(dir, i === 0 ? file : dir, 'scandir')) {
          const at = posix.join(dir, name)
          const relative = under + name
          let st = null
          if (types) {
            st = lstat(at)[0]
            out.push(new Dirent(name, dir, st ? st.mode : 0))
          } else {
            out.push(relative)
            if (recursive) st = os.stat(at)[0]
          }
          if (recursive && st && kind(st.mode) === os.S_IFDIR) {
            queue.push([at, relative + '/'])
          }
        }
      }
      return out
    },
    // Its failure names no path, as node's opendirSync's does not.
    opendirSync(file) {
      return new Dir(String(file), listNames(String(file), undefined, 'opendir'))
    },
    openSync(file, flags, mode) {
      return openFd(file, flags === undefined || flags === null ? 'r' : flags, mode)
    },
    closeSync(fd) {
      closeFd(fd)
    },
    readSync(fd, buffer, offset, length, position) {
      return readFd(fd, buffer, offset, length, position)
    },
    writeSync(fd, data, offset, length, position) {
      return writeFd(fd, data, offset, length, position)
    },
    fstatSync(fd) {
      const at = opened.get(fd)
      if (at === undefined) throw failure(8, 'fstat')
      const [st, errno] = os.stat(at)
      if (errno !== 0) throw failure(errno, 'fstat')
      const size = seekSize(fd)
      return new Stats(size === null ? st : Object.assign({}, st, { size }))
    },
    realpathSync(file) {
      if (os.realpath) return lookup(os.realpath, 'realpath', file)
      lookup(os.stat, 'realpath', file)
      return posix.resolve(String(file))
    },
    mkdirSync(file, options) {
      const recursive = options && typeof options === 'object' && options.recursive
      const mode = typeof options === 'number' ? options : (options && options.mode) || 0o777
      if (!recursive) return check(os.mkdir(String(file), mode), 'mkdir', file)
      const full = posix.resolve(String(file))
      let first
      let at = ''
      for (const part of full.split('/').filter(Boolean)) {
        at += '/' + part
        const [st] = os.stat(at)
        if (st === null) {
          check(os.mkdir(at, mode), 'mkdir', file)
          if (first === undefined) first = at
        } else if (kind(st.mode) !== os.S_IFDIR) {
          throw failure(at === full ? 20 : 54, 'mkdir', file)
        }
      }
      return first
    },
    rmdirSync(file) {
      const [st, errno] = os.stat(String(file))
      if (errno === 0 && kind(st.mode) !== os.S_IFDIR) {
        throw failure(54, 'rmdir', file)
      }
      check(os.remove(String(file)), 'rmdir', file)
    },
    unlinkSync(file) {
      const [st, errno] = os.stat(String(file))
      if (errno === 0 && kind(st.mode) === os.S_IFDIR) {
        throw failure(31, 'unlink', file)
      }
      check(os.remove(String(file)), 'unlink', file)
    },
    renameSync(from, to) {
      check(os.rename(String(from), String(to)), 'rename', from)
    },
    rmSync(file, options) {
      const at = String(file)
      const [st, errno] = os.stat(at)
      if (errno !== 0) {
        // A link to nothing stats as missing, and removes all the same.
        if (errno === 44 && os.remove(at) === 0) return
        if (errno === 44 && options && options.force) return
        throw failure(errno, 'rm', file)
      }
      if (kind(st.mode) === os.S_IFDIR && !(options && options.recursive)) {
        const e = new Error('Path is a directory: rm returned EISDIR ' + file)
        e.code = 'ERR_FS_EISDIR'
        throw raise(e)
      }
      removeTree(at, file, Boolean(options && options.force))
    },
    // cpSync as node's, in modules.js.
    cpSync(src, dest, options) {
      modules().cpSync(src, dest, options)
    },
  }
  for (const name of Object.keys(fs)) fs[name] = api(fs[name])
  // Each call's callback form, and its promise form where fs/promises has
  // one: there a descriptor's calls are its FileHandle's.
  const ON_FD = ['openSync', 'closeSync', 'readSync', 'writeSync', 'fstatSync']
  const callback = (done) => {
    if (typeof done !== 'function') {
      throw new TypeError('The "cb" argument must be of type function')
    }
    return done
  }
  const promises = {}
  for (const name of Object.keys(fs)) {
    if (name === 'existsSync') continue
    const sync = fs[name]
    const base = name.slice(0, -4)
    if (!ON_FD.includes(name)) {
      promises[base] = (...args) => settle(undefined, () => sync(...args))
    }
    fs[base] = (...args) => {
      const done = callback(args.pop())
      settle(done, () => sync(...args))
    }
  }
  // cp's two forms wait on what a filter promises, as node's do.
  promises.cp = (src, dest, options) => settle(undefined, () => modules().cp(src, dest, options))
  fs.cp = (src, dest, ...rest) => {
    const done = callback(rest.pop())
    modules()
      .cp(src, dest, rest[0])
      .then(() => done(null), done)
  }
  // A read's buffer and where in it, from the forms that hand an options
  // object in its place.
  function readArgs(buffer, rest) {
    if (buffer === undefined || buffer === null || !ArrayBuffer.isView(buffer)) {
      const o = buffer || {}
      return [o.buffer || Buffer.alloc(16384), [o]]
    }
    return [buffer, rest]
  }
  fs.read = (fd, ...args) => {
    const done = callback(args.pop())
    const [buffer, rest] = readArgs(args[0], args.slice(1))
    settle(done, () => fs.readSync(fd, buffer, ...rest), buffer)
  }
  fs.write = (fd, data, ...args) => {
    const done = callback(args.pop())
    settle(done, () => fs.writeSync(fd, data, ...args), data)
  }
  fs.close = (fd, done) => {
    const fallback = (e) => {
      if (e) throw e
    }
    settle(typeof done === 'function' ? done : fallback, () => fs.closeSync(fd))
  }
  fs.exists = (file, done) => {
    const found = fs.existsSync(file)
    queueMicrotask(() => done(found))
  }
  // fs/promises' open: a descriptor whose calls answer promises. A stream
  // of one holds it as its OWNER, and closing its descriptor closes it.
  const OWNER = Symbol('owner')
  class FileHandle {
    constructor(fd) {
      this.fd = fd
    }
    async read(buffer, ...rest) {
      const [into, where] = readArgs(buffer, rest)
      return { bytesRead: readFd(this.fd, into, ...where), buffer: into }
    }
    async write(data, ...rest) {
      return { bytesWritten: writeFd(this.fd, data, ...rest), buffer: data }
    }
    async readFile(options) {
      const bytes = readAll(this.fd, sizeOf(this.fd))
      const encoding = encodingOf(options)
      return encoding === null ? bytes : bytes.toString(encoding)
    }
    async writeFile(data, options) {
      write(this.fd, data, options)
    }
    async appendFile(data, options) {
      write(this.fd, data, options)
    }
    async stat() {
      return fs.fstatSync(this.fd)
    }
    async close() {
      const fd = this.fd
      this.fd = -1
      if (fd !== -1) closeFd(fd)
    }
    createReadStream(options) {
      return fs.createReadStream(null, Object.assign({}, options, { fd: this.fd, [OWNER]: this }))
    }
    createWriteStream(options) {
      return fs.createWriteStream(null, Object.assign({}, options, { fd: this.fd, [OWNER]: this }))
    }
    readLines(options) {
      return readline.createInterface({
        input: this.createReadStream(options),
        crlfDelay: Infinity,
      })
    }
  }
  promises.open = (file, flags, mode) =>
    settle(undefined, () => new FileHandle(fs.openSync(file, flags, mode)))
  fs.promises = promises
  fs.constants = Object.assign({ F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1 }, O)

  // process, and stdin as node hands it to listeners and readline.
  function writer(file, fd) {
    return {
      fd,
      isTTY: false,
      write(chunk, encoding, done) {
        if (
          typeof chunk === 'string' &&
          (typeof encoding !== 'string' || encodingName(encoding) === 'utf8')
        ) {
          file.puts(chunk)
        } else {
          const bytes = view(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
          file.write(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        }
        const callback = typeof encoding === 'function' ? encoding : done
        if (typeof callback === 'function') queueMicrotask(callback)
        return true
      },
    }
  }
  // Listeners on target, and the pump that feeds them, started by the
  // first listener for what it delivers (an error listener reads nothing)
  // or by resume(), and run one step a timer until it answers false;
  // added hears of each listener as it is added. A pump steps aside once
  // an async loop takes the stream: the loop reads only as it asks, so
  // nothing reads ahead of it or is left reading after it ends.
  function emitter(target, pump, added) {
    const listeners = {}
    let scheduled = false
    const start = () => {
      if (!scheduled) {
        scheduled = true
        os.setTimeout(() => {
          scheduled = false
          if (pump()) start()
        }, 0)
      }
    }
    const on = (event, fn) => {
      ;(listeners[event] = listeners[event] || []).push(fn)
      if (added !== undefined) added(event)
      if (event !== 'error') start()
      return target
    }
    const off = (event, fn) => {
      const list = listeners[event] || []
      const i = list.findIndex((l) => l === fn || l.listener === fn)
      if (i >= 0) list.splice(i, 1)
      return target
    }
    target.on = on
    target.addListener = on
    target.off = off
    target.removeListener = off
    target.once = (event, fn) => {
      const once = (...args) => {
        off(event, once)
        fn(...args)
      }
      once.listener = fn
      return on(event, once)
    }
    const emit = (event, ...args) => {
      for (const fn of (listeners[event] || []).slice()) fn(...args)
    }
    const has = (event) => (listeners[event] || []).length > 0
    return { emit, start, has }
  }
  // A readable stream over source, which answers the next chunk of input
  // or null once input has ended, read the way node's streams read: stdin,
  // and each file createReadStream opens. release lets go of what source
  // reads from, once the stream fails or is destroyed. readline takes
  // source (TAKE) and reads it itself, and a failure then reaches it
  // there, so the stream no longer ends the run with one; the stream still
  // ends once input has, and closes a turn later, as node's does under
  // readline, its data listeners hearing what readline reads. afterOpen
  // holds a read and a close until the open is announced. A stream that
  // lingers (autoClose false) keeps its source at its end or a failure, and
  // closes only once destroyed; release(explicit) lets the source go, which
  // a destroy always does.
  const TAKE = Symbol('take')
  function readableStream(stream, source, release, afterOpen = (fn) => fn(), lingers = false) {
    let decoder = null
    let buffered = null
    let ended = false
    // As node's: null until a data listener or resume() starts the flow,
    // which then outlasts the listener, so a once('data') reader still sees
    // the end.
    let flowing = null
    let readableListening = false
    let resumeScheduled = false
    let iterating = false
    let finished = false
    let closed = false
    let taken = false
    const close = () =>
      afterOpen(() => {
        if (!closed) {
          closed = true
          events.emit('close')
        }
      })
    const finish = () => {
      if (!finished) {
        finished = true
        events.emit('end')
        if (!lingers) close()
      }
    }
    // A failure goes to the error listeners and, with none and no reader
    // that took the source, ends the run as an uncaught error does, as
    // node's does.
    const fail = (e) => {
      if (finished) return
      finished = true
      if (release !== undefined) release(false)
      if (!events.has('error') && !taken) throw e
      afterOpen(() => {
        events.emit('error', e)
        if (!lingers) close()
      })
    }
    // The next chunk as the encoding reads it, null once input has ended.
    const next = () => {
      const chunk = source()
      if (chunk === null) ended = true
      return decoder === null ? chunk : decoder(chunk)
    }
    Object.defineProperty(stream, TAKE, {
      value: () => {
        taken = true
        return () => {
          const chunk = source()
          if (chunk !== null) {
            if (events.has('data')) events.emit('data', decoder === null ? chunk : decoder(chunk))
          } else if (!finished) {
            const tail = decoder === null || !events.has('data') ? '' : decoder(null)
            if (tail.length) events.emit('data', tail)
            finished = true
            events.emit('end')
            if (!lingers) os.setTimeout(close, 0)
          }
          return chunk
        }
      },
    })
    Object.assign(stream, {
      setEncoding(e) {
        decoder = textStream(e === undefined ? 'utf8' : e)
        return stream
      },
      resume() {
        flowing = true
        resumeScheduled = true
        events.start()
        return stream
      },
      pause() {
        flowing = false
        resumeScheduled = false
        return stream
      },
      // A read that takes the last of ended input ends the stream once its
      // caller is done with what it took.
      read() {
        const chunk = buffered
        buffered = null
        if (chunk !== null) events.emit('data', chunk)
        if (ended) queueMicrotask(finish)
        else events.start()
        return chunk
      },
      // Each chunk to dest as it comes, and dest ended after the last, as
      // node's pipe does, unless told not to or dest is stdout or stderr.
      pipe(dest, options) {
        stream.on('data', (chunk) => dest.write(chunk))
        const end = !(options && options.end === false)
        if (end && dest !== process.stdout && dest !== process.stderr) {
          stream.on('end', () => dest.end())
        }
        return dest
      },
      destroy(error) {
        if (closed) return stream
        const failing = error && !finished
        finished = true
        if (release !== undefined) release(true)
        queueMicrotask(() => {
          if (failing) {
            if (!events.has('error') && !taken) throw error
            afterOpen(() => events.emit('error', error))
          }
          close()
        })
        return stream
      },
      // A loop that stops early destroys the stream, as in node.
      async *[Symbol.asyncIterator]() {
        iterating = true
        await new Promise((resolve) => afterOpen(resolve))
        try {
          const held = buffered
          buffered = null
          if (held !== null) yield held
          for (let c = source(); c !== null; c = source()) {
            const value = decoder === null ? c : decoder(c)
            if (value.length) yield value
          }
          const tail = decoder === null ? '' : decoder(null)
          if (tail.length) yield tail
          finish()
        } finally {
          if (!finished) stream.destroy()
        }
      },
    })
    // With a readable listener, as in node, a chunk waits until read()
    // takes it, nothing more is read while it waits, and data comes only
    // from read(); without one, chunks flow to data while the stream flows.
    const events = emitter(
      stream,
      () => {
        const waiting = events.has('readable')
        // As node's, once the last readable listener has gone, the stream
        // flows on only for a data listener still on or a resume() since the
        // last step that no pause() has undone, and otherwise keeps its input
        // for the next reader.
        if (readableListening && !waiting) {
          flowing = resumeScheduled || events.has('data') ? true : null
        }
        readableListening = waiting
        resumeScheduled = false
        if (iterating || finished || taken || (waiting ? buffered !== null : flowing !== true)) {
          return false
        }
        let value = buffered
        buffered = null
        if (value === null && !ended) {
          try {
            value = next()
          } catch (e) {
            fail(e)
            return false
          }
        }
        if (value !== null && value.length) {
          if (waiting) {
            buffered = value
            events.emit('readable')
          } else events.emit('data', value)
        } else if (waiting && ended) events.emit('readable')
        if (ended && buffered === null) finish()
        return !ended
      },
      (event) => {
        if (event === 'data' && flowing === null) flowing = true
      },
    )
    return { events, fail }
  }
  const input = { fd: 0, isTTY: false }
  readableStream(input, stdinChunk)
  const fromOptions = (options) =>
    typeof options === 'string' ? { encoding: options } : options || {}
  // An encoding a stream's options name, refused before anything opens,
  // as node's is.
  function streamEncoding(o) {
    if (o.encoding === undefined || o.encoding === null || knownEncoding(o.encoding) !== null) {
      return
    }
    const e = new TypeError(
      "The argument 'encoding' is invalid encoding. Received " + inspect(o.encoding),
    )
    e.code = 'ERR_INVALID_ARG_VALUE'
    throw raise(e)
  }
  // A read stream's range and chunk size, refused as node's are before
  // anything opens.
  function readRange(o) {
    if (o.start !== undefined) checkPosition('start', o.start)
    if (o.end !== undefined && o.end !== Infinity) {
      checkPosition('end', o.end)
      if (o.start !== undefined && o.start > o.end) {
        throw outOfRange('start', '<= "end" (here: ' + o.end + ')', o.start)
      }
    }
    const hwm = o.highWaterMark
    if (hwm !== undefined && !(Number.isInteger(hwm) && hwm >= 0)) {
      const e = new TypeError(
        "The property 'options.highWaterMark' is invalid. Received " + inspect(hwm),
      )
      e.code = 'ERR_INVALID_ARG_VALUE'
      throw raise(e)
    }
  }
  function destroyed(method) {
    const e = new Error('Cannot call ' + method + ' after a stream was destroyed')
    e.code = 'ERR_STREAM_DESTROYED'
    return e
  }
  // The open a stream that opened its own file announces a turn later, as
  // node's does, and what waits for it: a stream destroyed before then
  // still announces its open, with its descriptor, and closes after.
  function opening(stream, events, fd) {
    let waiting = fd === null ? null : []
    const afterOpen = (fn) => (waiting === null ? fn() : waiting.push(fn))
    const announce = () => {
      if (waiting === null) return
      stream.pending = false
      events.emit('open', fd)
      events.emit('ready')
      const then = waiting
      waiting = null
      for (const fn of then) fn()
    }
    return { afterOpen, announce }
  }
  // The descriptor a stream opens at file, or the one options hands it,
  // and the open's failure, which the stream reports once it is listened
  // to, as node's reports its open.
  function streamFd(file, o, flags) {
    if (o.fd !== undefined && o.fd !== null) return [o.fd, null]
    try {
      return [fs.openSync(file, o.flags === undefined ? flags : o.flags, o.mode), null]
    } catch (e) {
      return [null, e]
    }
  }
  // fs.createReadStream: the file in chunks of highWaterMark bytes, from
  // start to end (end read too), its descriptor closed after the last.
  function createReadStream(file, options) {
    const o = fromOptions(options)
    streamEncoding(o)
    readRange(o)
    const size = o.highWaterMark || 65536
    const own = o.fd === undefined || o.fd === null
    const stream = { path: file, bytesRead: 0, pending: own }
    let [fd, failed] = streamFd(file, o, 'r')
    let position = o.start === undefined ? null : o.start
    let left = o.end === undefined ? Infinity : o.end - (o.start || 0) + 1
    let drained = false
    const release = (explicit) => {
      if (fd === null || (!explicit && o.autoClose === false)) return
      const was = fd
      fd = null
      if (o[OWNER] !== undefined) o[OWNER].fd = -1
      fs.closeSync(was)
    }
    const source = () => {
      if (failed !== null) throw failed
      if (fd === null || drained) return null
      const want = Math.min(size, left)
      let n = 0
      const buffer = new ArrayBuffer(want)
      try {
        if (want > 0) n = fs.readSync(fd, new Uint8Array(buffer), 0, want, position)
      } catch (e) {
        release(false)
        throw e
      }
      if (n === 0) {
        drained = true
        release(false)
        return null
      }
      if (position !== null) position += n
      left -= n
      stream.bytesRead += n
      return new Buffer(buffer, 0, n)
    }
    let announced = null
    const { events, fail } = readableStream(
      stream,
      source,
      release,
      (fn) => announced.afterOpen(fn),
      o.autoClose === false,
    )
    announced = opening(stream, events, own && failed === null ? fd : null)
    if (o.encoding) stream.setEncoding(o.encoding)
    stream.close = (done) => {
      if (typeof done === 'function') stream.once('close', done)
      return stream.destroy()
    }
    os.setTimeout(() => {
      if (failed !== null) fail(failed)
      else announced.announce()
    }, 0)
    return stream
  }
  // fs.createWriteStream: what each write hands it, gathered and written
  // in one write a turn (or at 64 KiB), since node's writes too land after
  // the call returns; end() writes the rest, closes the file, then
  // finishes.
  function createWriteStream(file, options) {
    const o = fromOptions(options)
    streamEncoding(o)
    if (o.start !== undefined) checkPosition('start', o.start)
    const own = o.fd === undefined || o.fd === null
    const stream = { path: file, bytesWritten: 0, pending: own }
    let [fd, failed] = streamFd(file, o, 'w')
    let position = o.start === undefined ? null : o.start
    let queue = []
    let queued = 0
    // The end callbacks still waiting, and how the stream ended once it has
    // (null for a finish), which an end after that hears.
    let enders = []
    let outcome
    let ending = false
    let done = false
    let destroying = false
    let closed = false
    let scheduled = false
    const events = emitter(stream, () => false)
    const { afterOpen, announce } = opening(stream, events, own && failed === null ? fd : null)
    const disown = () => {
      if (o[OWNER] !== undefined) o[OWNER].fd = -1
    }
    // At its end or a failure a stream closes its descriptor unless told
    // not to (autoClose false); a destroy closes it either way, as node's.
    const keeps = (explicit) => !explicit && o.autoClose === false
    const close = (explicit) => {
      if (fd === null || keeps(explicit)) return
      const was = fd
      fd = null
      disown()
      fs.closeSync(was)
    }
    const closeEvent = () => {
      if (!closed) {
        closed = true
        events.emit('close')
      }
    }
    // Every write and end still waiting hears how the stream ended, as
    // node's callbacks do, before its error or close.
    const conclude = (wrote, ended) => {
      outcome = ended
      for (const [, cb] of queue) if (cb) queueMicrotask(() => cb(wrote))
      for (const cb of enders) queueMicrotask(() => cb(ended))
      queue = []
      queued = 0
      enders = []
    }
    // batch is the writes a flush took that failed with it. A destroy with
    // an error ends the stream at once and tears it down a turn later.
    const fail = (e, batch) => {
      if (done) return
      done = true
      tearDown(e, batch)
    }
    const tearDown = (e, batch, explicit) => {
      if (batch !== undefined) queue = batch.concat(queue)
      // The failure is the one to report, as node's is: a close after it
      // that fails too gives way to it.
      if (fd !== null && !keeps(explicit)) {
        disown()
        os.close(fd)
        opened.delete(fd)
        fd = null
      }
      report(e, explicit)
    }
    // A failure the callbacks still waiting hear first; with no error
    // listener it then ends the run, as node's uncaught error does.
    const report = (e, explicit) => {
      if (!events.has('error')) {
        outcome = e
        for (const [, cb] of queue) if (cb) cb(e)
        for (const cb of enders) cb(e)
        queue = []
        enders = []
        throw e
      }
      conclude(e, e)
      queueMicrotask(() =>
        afterOpen(() => {
          events.emit('error', e)
          if (!keeps(explicit)) closeEvent()
        }),
      )
    }
    const flush = () => {
      scheduled = false
      if (done || failed !== null || queue.length === 0) return
      const list = queue
      queue = []
      queued = 0
      const bytes = list.length === 1 ? list[0][0] : Buffer.concat(list.map(([b]) => b))
      try {
        for (let at = 0, n = 1; at < bytes.byteLength && n > 0; at += n) {
          const where = position === null ? null : position + at
          n = fs.writeSync(fd, bytes, at, bytes.byteLength - at, where)
        }
      } catch (e) {
        return fail(e, list)
      }
      if (position !== null) position += bytes.byteLength
      stream.bytesWritten += bytes.byteLength
      for (const [, cb] of list) if (cb) queueMicrotask(() => cb(null))
    }
    Object.assign(stream, {
      write(chunk, encoding, cb) {
        if (typeof encoding === 'function') {
          cb = encoding
          encoding = undefined
        }
        const callback = typeof cb === 'function' ? cb : null
        if (ending) {
          const e = new Error('write after end')
          e.code = 'ERR_STREAM_WRITE_AFTER_END'
          queueMicrotask(() => {
            if (callback !== null) callback(e)
            fail(e)
          })
          return false
        }
        if (done) {
          if (callback !== null) queueMicrotask(() => callback(destroyed('write')))
          return false
        }
        const bytes = bytesFor(chunk, encoding || o.encoding)
        queue.push([bytes, callback])
        queued += bytes.byteLength
        if (failed !== null) return true
        if (queued >= 65536) flush()
        else if (!scheduled) {
          scheduled = true
          os.setTimeout(flush, 0)
        }
        return true
      },
      end(chunk, encoding, cb) {
        if (typeof chunk === 'function') {
          cb = chunk
          chunk = undefined
        } else if (typeof encoding === 'function') {
          cb = encoding
          encoding = undefined
        }
        if (chunk !== undefined && chunk !== null) stream.write(chunk, encoding)
        if (typeof cb === 'function') {
          if (done) queueMicrotask(() => cb(outcome))
          else enders.push(cb)
        }
        if (!ending && !done) {
          ending = true
          os.setTimeout(() => {
            flush()
            if (done) return
            try {
              close(false)
            } catch (e) {
              return fail(e)
            }
            done = true
            outcome = null
            for (const then of enders) then(null)
            enders = []
            events.emit('finish')
            if (!keeps(false)) closeEvent()
          }, 0)
        }
        return stream
      },
      close(cb) {
        if (typeof cb === 'function') stream.once('close', cb)
        if (keeps(false)) stream.once('finish', () => stream.destroy())
        return stream.end()
      },
      // A close the destroy makes that fails is reported as the stream's
      // failure, its descriptor already gone.
      destroy(error) {
        if (destroying || closed) return stream
        destroying = true
        const settled = done
        done = true
        if (error && !settled) {
          queueMicrotask(() => tearDown(error, undefined, true))
          return stream
        }
        let refused = null
        try {
          close(true)
        } catch (e) {
          refused = e
        }
        if (!settled) conclude(destroyed('write'), destroyed('end'))
        if (refused !== null) queueMicrotask(() => report(refused, true))
        else os.setTimeout(() => afterOpen(closeEvent), 0)
        return stream
      },
    })
    os.setTimeout(() => {
      if (failed !== null) fail(failed)
      else announce()
    }, 0)
    return stream
  }
  fs.createReadStream = api(createReadStream)
  fs.createWriteStream = api(createWriteStream)
  const readline = {
    // Lines from the input handed in (stdin when it is none of ours), read
    // a chunk at a time as they are asked for.
    createInterface(options) {
      const from =
        options && options[TAKE] === undefined && options.input !== undefined
          ? options.input
          : options
      const source = from && from[TAKE] !== undefined ? from[TAKE]() : stdinChunk
      let closed = false
      let iterating = false
      let rest = ''
      const text = textStream('utf8')
      // The lines the next chunk completes, and whether input has ended.
      const pull = () => {
        const chunk = source()
        const all = (rest + text(chunk)).split('\n')
        rest = chunk === null ? '' : all.pop()
        if (chunk === null && all[all.length - 1] === '') all.pop()
        const lines = all.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
        return [lines, chunk === null]
      }
      const rl = {
        close() {
          if (!closed) {
            closed = true
            lines.emit('close')
          }
        },
        async *[Symbol.asyncIterator]() {
          iterating = true
          try {
            while (!closed) {
              const [all, done] = pull()
              for (const line of all) {
                if (closed) return
                yield line
              }
              if (done) return
            }
          } finally {
            rl.close()
          }
        },
      }
      const lines = emitter(rl, () => {
        if (closed || iterating) return false
        let all
        let done
        try {
          ;[all, done] = pull()
        } catch (e) {
          if (!lines.has('error')) throw e
          lines.emit('error', e)
          return false
        }
        for (const line of all) {
          if (closed) return false
          lines.emit('line', line)
        }
        if (done) rl.close()
        return !done
      })
      return rl
    },
  }
  // What node's ERR_INVALID_ARG_TYPE says it was handed.
  function received(value) {
    if (value === null || value === undefined) return String(value)
    if (typeof value === 'function') return 'function ' + value.name
    if (typeof value === 'object') {
      const name = nameOf(value)
      return name ? 'an instance of ' + name : inspect(value, { depth: -1 })
    }
    let shown = inspect(value)
    if (shown.length > 28) shown = shown.slice(0, 25) + '...'
    return 'type ' + typeof value + ' (' + shown + ')'
  }
  function argType(what, expected, value) {
    const e = new TypeError(
      'The ' + what + ' must be ' + expected + '. Received ' + received(value),
    )
    e.code = 'ERR_INVALID_ARG_TYPE'
    return raise(e)
  }

  // events: node's EventEmitter, a constructor older code calls on its own
  // instances (EventEmitter.call(this)) as well as a class to extend. The
  // warning node prints past setMaxListeners is not printed: it names the
  // process id, which a guest has none of.
  const ERROR_MONITOR = Symbol('events.errorMonitor')
  let defaultMaxListeners = 10
  const listening = (fn) => {
    if (typeof fn !== 'function') throw argType('"listener" argument', 'of type function', fn)
  }
  function EventEmitter(options) {
    EventEmitter.init.call(this, options)
  }
  EventEmitter.init = function () {
    if (this._events === undefined || this._events === Object.getPrototypeOf(this)._events) {
      this._events = Object.create(null)
      this._eventsCount = 0
    }
    this._maxListeners = this._maxListeners || undefined
  }
  function listen(target, type, listener, prepend) {
    listening(listener)
    if (target._events === undefined) EventEmitter.init.call(target)
    if (target._events.newListener !== undefined) {
      target.emit('newListener', type, listener.listener ? listener.listener : listener)
    }
    const all = target._events
    const had = all[type]
    if (had === undefined) {
      all[type] = listener
      target._eventsCount++
    } else if (typeof had === 'function') {
      all[type] = prepend ? [listener, had] : [had, listener]
    } else if (prepend) {
      had.unshift(listener)
    } else {
      had.push(listener)
    }
    return target
  }
  function onceOf(target, type, listener) {
    let fired = false
    const once = function (...args) {
      if (fired) return undefined
      target.removeListener(type, once)
      fired = true
      return listener.apply(target, args)
    }
    once.listener = listener
    return once
  }
  function listenersOf(target, type, unwrap) {
    const all = target._events
    const list = all === undefined ? undefined : all[type]
    if (list === undefined) return []
    const fns = typeof list === 'function' ? [list] : list.slice()
    return unwrap ? fns.map((fn) => fn.listener || fn) : fns
  }
  Object.assign(EventEmitter.prototype, {
    _events: undefined,
    _eventsCount: 0,
    _maxListeners: undefined,
    setMaxListeners(n) {
      if (typeof n !== 'number') throw argType('"setMaxListeners" argument', 'of type number', n)
      if (n < 0 || Number.isNaN(n)) throw outOfRange('setMaxListeners', '>= 0', n)
      this._maxListeners = n
      return this
    },
    getMaxListeners() {
      return this._maxListeners === undefined ? defaultMaxListeners : this._maxListeners
    },
    emit(type, ...args) {
      const all = this._events
      if (type === 'error' && all !== undefined && all[ERROR_MONITOR] !== undefined) {
        this.emit(ERROR_MONITOR, ...args)
      }
      const handler = all === undefined ? undefined : all[type]
      if (handler === undefined) {
        if (type !== 'error') return false
        const er = args[0]
        if (er instanceof Error) throw er
        const e = new Error('Unhandled error. (' + inspect(er) + ')')
        e.code = 'ERR_UNHANDLED_ERROR'
        e.context = er
        throw e
      }
      if (typeof handler === 'function') handler.apply(this, args)
      else for (const fn of handler.slice()) fn.apply(this, args)
      return true
    },
    addListener(type, listener) {
      return listen(this, type, listener, false)
    },
    on(type, listener) {
      return listen(this, type, listener, false)
    },
    prependListener(type, listener) {
      return listen(this, type, listener, true)
    },
    once(type, listener) {
      listening(listener)
      return this.on(type, onceOf(this, type, listener))
    },
    prependOnceListener(type, listener) {
      listening(listener)
      return this.prependListener(type, onceOf(this, type, listener))
    },
    removeListener(type, listener) {
      listening(listener)
      const all = this._events
      const list = all === undefined ? undefined : all[type]
      if (list === undefined) return this
      if (list === listener || list.listener === listener) {
        if (--this._eventsCount === 0) {
          this._events = Object.create(null)
        } else {
          delete all[type]
          if (all.removeListener !== undefined) {
            this.emit('removeListener', type, list.listener || listener)
          }
        }
        return this
      }
      if (typeof list === 'function') return this
      let at = -1
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] === listener || list[i].listener === listener) {
          at = i
          break
        }
      }
      if (at < 0) return this
      list.splice(at, 1)
      if (list.length === 1) all[type] = list[0]
      if (all.removeListener !== undefined) this.emit('removeListener', type, listener)
      return this
    },
    off(type, listener) {
      return this.removeListener(type, listener)
    },
    removeAllListeners(type) {
      const all = this._events
      if (all === undefined) return this
      if (all.removeListener === undefined) {
        if (type === undefined) {
          this._events = Object.create(null)
          this._eventsCount = 0
        } else if (all[type] !== undefined) {
          if (--this._eventsCount === 0) this._events = Object.create(null)
          else delete all[type]
        }
        return this
      }
      if (type === undefined) {
        for (const key of Reflect.ownKeys(all)) {
          if (key !== 'removeListener') this.removeAllListeners(key)
        }
        this.removeAllListeners('removeListener')
        this._events = Object.create(null)
        this._eventsCount = 0
        return this
      }
      const list = all[type]
      if (typeof list === 'function') this.removeListener(type, list)
      else if (list !== undefined) {
        for (let i = list.length - 1; i >= 0; i--) this.removeListener(type, list[i])
      }
      return this
    },
    listeners(type) {
      return listenersOf(this, type, true)
    },
    rawListeners(type) {
      return listenersOf(this, type, false)
    },
    listenerCount(type, listener) {
      const fns = listenersOf(this, type, false)
      if (listener === undefined || listener === null) return fns.length
      return fns.filter((fn) => fn === listener || fn.listener === listener).length
    },
    eventNames() {
      return this._eventsCount > 0 ? Reflect.ownKeys(this._events) : []
    },
  })
  EventEmitter.EventEmitter = EventEmitter
  EventEmitter.errorMonitor = ERROR_MONITOR
  Object.defineProperty(EventEmitter, 'defaultMaxListeners', {
    enumerable: true,
    get: () => defaultMaxListeners,
    set: (n) => {
      if (typeof n !== 'number' || n < 0 || Number.isNaN(n)) {
        throw outOfRange('defaultMaxListeners', 'a non-negative number', n)
      }
      defaultMaxListeners = n
    },
  })
  EventEmitter.once = (emitter, name) =>
    new Promise((resolve, reject) => {
      const failed = (err) => {
        emitter.removeListener(name, done)
        reject(err)
      }
      const done = (...args) => {
        if (name !== 'error') emitter.removeListener('error', failed)
        resolve(args)
      }
      emitter.once(name, done)
      if (name !== 'error') emitter.once('error', failed)
    })
  EventEmitter.listenerCount = (emitter, type) => emitter.listenerCount(type)
  function inherits(ctor, superCtor) {
    if (typeof ctor !== 'function') throw argType('"ctor" argument', 'of type function', ctor)
    if (typeof superCtor !== 'function') {
      throw argType('"superCtor" argument', 'of type function', superCtor)
    }
    if (superCtor.prototype === undefined) {
      throw argType('"superCtor.prototype" property', 'of type object', superCtor.prototype)
    }
    Object.defineProperty(ctor, 'super_', {
      value: superCtor,
      writable: true,
      configurable: true,
    })
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
  }

  // The larger modules (modules.js: os, string_decoder, structuredClone,
  // crypto, url, fs.cpSync), compiled the first time a program reaches
  // one, so a program that uses none starts no slower for them.
  let loaded = null
  function modules() {
    if (loaded === null) {
      loaded = std.evalScript(lazy)({
        os,
        std,
        g,
        raise,
        nameOf,
        outOfRange,
        argType,
        knownEncoding,
        textOf,
        view,
        Buffer,
        bytesOf,
        utf8Bytes,
        utf8Text,
        LONE,
        HEX,
        failure,
        CODES,
        posix,
        process,
        fs,
        lstat,
        kind,
        listNames,
        check,
        write,
        copiedBytes,
        received,
      })
    }
    return loaded
  }
  // hrtime: a monotonic clock in nanoseconds, off qjs's microsecond one.
  const nanos = () => BigInt(Math.round(os.now() * 1000)) * 1000n
  function hrtime(time) {
    const now = nanos()
    if (time === undefined) return [Number(now / 1000000000n), Number(now % 1000000000n)]
    if (!Array.isArray(time)) throw argType('"time" argument', 'an instance of Array', time)
    if (time.length !== 2) throw outOfRange('time', 2, time.length)
    const gone = now - (BigInt(time[0]) * 1000000000n + BigInt(time[1]))
    return [Number(gone / 1000000000n), Number(gone % 1000000000n)]
  }
  hrtime.bigint = nanos
  // process is an EventEmitter, as node's is. process.exit() emits
  // 'exit'; a program that runs out of work ends without it, since qjs
  // tells the shim nothing when its loop stops.
  let exiting = false
  const process = {
    argv,
    argv0: argv[0],
    execArgv: [],
    platform: 'linux',
    arch: 'x64',
    hrtime,
    env: std.getenviron(),
    exitCode: undefined,
    exit(code) {
      if (code !== undefined) process.exitCode = code
      if (!exiting) {
        exiting = true
        process.emit('exit', process.exitCode === undefined ? 0 : process.exitCode)
      }
      std.exit((process.exitCode === undefined ? 0 : process.exitCode) | 0)
    },
    cwd() {
      return os.getcwd()[0]
    },
    chdir(dir) {
      check(os.chdir(String(dir)), 'chdir', dir)
    },
    nextTick(fn, ...args) {
      queueMicrotask(() => fn(...args))
    },
    stdin: input,
    stdout: writer(std.out, 1),
    stderr: writer(std.err, 2),
  }
  Object.setPrototypeOf(process, EventEmitter.prototype)
  EventEmitter.init.call(process)

  // Timers, which node keeps as globals and qjs keeps under os.
  const later = (repeat, fn, ms, args) => {
    if (typeof fn !== 'function') {
      throw new TypeError('The "callback" argument must be of type function')
    }
    const delay = Math.max(1, Number(ms) || 0)
    return (repeat ? os.setInterval : os.setTimeout)(() => fn(...args), delay)
  }
  const clear = (handle) => {
    if (handle !== undefined && handle !== null) os.clearTimeout(handle)
  }
  define('setTimeout', (fn, ms, ...args) => later(false, fn, ms, args))
  define('setInterval', (fn, ms, ...args) => later(true, fn, ms, args))
  define('setImmediate', (fn, ...args) => later(false, fn, 0, args))
  define('clearTimeout', clear)
  define('clearInterval', clear)
  define('clearImmediate', clear)

  // require: the modules above, and files by path, JavaScript run as
  // CommonJS and JSON parsed.
  const promisify = (fn) =>
    function (...args) {
      return new Promise((resolve, reject) => {
        fn.call(this, ...args, (e, value) => (e ? reject(e) : resolve(value)))
      })
    }
  const builtins = {
    buffer: { Buffer },
    events: EventEmitter,
    fs,
    'fs/promises': promises,
    path: posix,
    process,
    readline,
    util: { format: (...args) => format(args), inspect, inherits, promisify },
  }
  // The modules modules.js holds, each made the first time it is required.
  const onDemand = {
    crypto: (m) => m.crypto,
    os: (m) => m.machine,
    string_decoder: (m) => ({ StringDecoder: m.StringDecoder }),
    url: (m) => m.urlModule,
  }
  const owns = (table, name) => Object.prototype.hasOwnProperty.call(table, name)
  const cache = {}
  function locate(full, id) {
    const tries = [full, full + '.js', full + '.json', full + '/index.js']
    for (const file of tries) {
      const [st] = os.stat(file)
      if (st !== null && kind(st.mode) === os.S_IFREG) return file
    }
    const e = new Error("Cannot find module '" + id + "'")
    e.code = 'MODULE_NOT_FOUND'
    throw raise(e)
  }
  function load(file, main) {
    if (cache[file]) return cache[file].exports
    const module = { id: file, filename: file, loaded: false, exports: {} }
    cache[file] = module
    try {
      const source = fs.readFileSync(file, 'utf8')
      if (file.endsWith('.json')) module.exports = JSON.parse(source)
      else {
        const body = source.startsWith('#!') ? '//' + source.slice(2) : source
        const run = std.evalScript(
          '(function (exports, require, module, __filename, __dirname) {' + body + '\n})',
          { backtrace_barrier: true },
        )
        const dir = posix.dirname(file)
        run.call(module.exports, module.exports, requirer(dir, main), module, file, dir)
      }
    } catch (e) {
      delete cache[file]
      throw e
    }
    module.loaded = true
    return module.exports
  }
  function requirer(dir, main) {
    const require = api(function require(id) {
      id = String(id)
      const name = id.startsWith('node:') ? id.slice(5) : id
      if (!owns(builtins, name) && owns(onDemand, name)) builtins[name] = onDemand[name](modules())
      if (owns(builtins, name)) return builtins[name]
      if (/^\.{0,2}\//.test(id)) {
        return load(locate(posix.resolve(dir, id), id), main)
      }
      const e = new Error(
        "Cannot find module '" +
          id +
          "': quickjs has " +
          [...new Set([...Object.keys(builtins), ...Object.keys(onDemand)])].sort().join(', ') +
          ' and files by path, no npm',
      )
      e.code = 'MODULE_NOT_FOUND'
      throw raise(e)
    })
    require.resolve = (id) => locate(posix.resolve(dir, String(id)), id)
    require.cache = cache
    require.main = main
    return require
  }

  const main = {
    id: '.',
    filename: script === null ? '[eval]' : script,
    loaded: false,
    exports: {},
  }
  if (script !== null) cache[script] = main
  define('global', g)
  define('process', process)
  define('Buffer', Buffer)
  define('TextEncoder', TextEncoder)
  define('TextDecoder', TextDecoder)
  // A global modules.js holds is made the first time it is read.
  const globalOnDemand = (name, pick) => {
    if (name in g) return
    const settle = (value) =>
      Object.defineProperty(g, name, { value, writable: true, configurable: true })
    Object.defineProperty(g, name, {
      configurable: true,
      get() {
        const value = pick(modules())
        settle(value)
        return value
      },
      set: settle,
    })
  }
  globalOnDemand('URL', (m) => m.URL)
  globalOnDemand('URLSearchParams', (m) => m.URLSearchParams)
  globalOnDemand('structuredClone', (m) => m.structuredClone)
  globalOnDemand('crypto', (m) => ({
    getRandomValues: m.getRandomValues,
    randomUUID: m.randomUUID,
  }))
  define('module', main)
  define('exports', main.exports)
  define('require', requirer(script === null ? process.cwd() : posix.dirname(script), main))
  define('__filename', main.filename)
  define('__dirname', script === null ? '.' : posix.dirname(script))
})
