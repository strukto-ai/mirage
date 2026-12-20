;(function (shim) {
  'use strict'
  // Node's larger modules, which shim.js compiles the first time a
  // program reaches one rather than as every program starts: os,
  // string_decoder, structuredClone, crypto, url and fs.cpSync. What
  // they share with the shim comes in as shim.
  const {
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
  } = shim

  // os: the machine every host names, as uname, hostname and nproc answer
  // it (Linux on x86_64, one processor, named mirage), so no host detail
  // leaks. What a sandbox has no source for reads as libuv reports it
  // when /proc says nothing: an unknown processor model, no memory, no
  // load.
  const SIGNALS = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGILL: 4,
    SIGTRAP: 5,
    SIGABRT: 6,
    SIGIOT: 6,
    SIGBUS: 7,
    SIGFPE: 8,
    SIGKILL: 9,
    SIGUSR1: 10,
    SIGSEGV: 11,
    SIGUSR2: 12,
    SIGPIPE: 13,
    SIGALRM: 14,
    SIGTERM: 15,
    SIGCHLD: 17,
    SIGSTKFLT: 16,
    SIGCONT: 18,
    SIGSTOP: 19,
    SIGTSTP: 20,
    SIGTTIN: 21,
    SIGTTOU: 22,
    SIGURG: 23,
    SIGXCPU: 24,
    SIGXFSZ: 25,
    SIGVTALRM: 26,
    SIGPROF: 27,
    SIGWINCH: 28,
    SIGIO: 29,
    SIGPOLL: 29,
    SIGPWR: 30,
    SIGSYS: 31,
  }
  const ERRNOS = {}
  for (const [code, number] of Object.values(CODES)) ERRNOS[code] = number
  const machine = {
    EOL: '\n',
    devNull: '/dev/null',
    constants: { signals: SIGNALS, errno: ERRNOS },
    platform: () => 'linux',
    type: () => 'Linux',
    arch: () => 'x64',
    machine: () => 'x86_64',
    release: () => 'mirage',
    hostname: () => 'mirage',
    endianness: () => 'LE',
    homedir: () => process.env.HOME || '/',
    tmpdir() {
      const env = process.env
      const dir = env.TMPDIR || env.TMP || env.TEMP || '/tmp'
      return dir.length > 1 && dir.endsWith('/') ? dir.slice(0, -1) : dir
    },
    availableParallelism: () => 1,
    cpus: () => [
      { model: 'unknown', speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } },
    ],
    loadavg: () => [0, 0, 0],
    totalmem: () => 0,
    freemem: () => 0,
  }

  // string_decoder: text from bytes that may stop mid-character, the
  // incomplete tail held for the next write; end() flushes it, decoded
  // as a buffer's text would be.
  const HELD = Symbol('held')
  function decoderEncoding(encoding) {
    const known = knownEncoding(encoding === undefined || encoding === null ? 'utf8' : encoding)
    if (known !== null) return known
    const err = new TypeError('Unknown encoding: ' + encoding)
    err.code = 'ERR_UNKNOWN_ENCODING'
    throw raise(err)
  }
  // How many bytes at the end of bytes begin a character they do not end.
  function heldBack(encoding, bytes) {
    const n = bytes.length
    if (encoding === 'base64' || encoding === 'base64url') return n % 3
    if (encoding === 'utf16le') {
      const odd = n % 2
      const end = n - odd
      const unit = end >= 2 ? bytes[end - 2] | (bytes[end - 1] << 8) : 0
      return odd + (unit >= 0xd800 && unit <= 0xdbff ? 2 : 0)
    }
    if (encoding !== 'utf8') return 0
    for (let back = 1; back <= Math.min(3, n); back++) {
      const b = bytes[n - back]
      if (b >> 6 === 2) continue
      const need = b >> 5 === 6 ? 2 : b >> 4 === 14 ? 3 : b >> 3 === 30 ? 4 : 1
      return need > back ? back : 0
    }
    return 0
  }
  const decodedAs = (encoding, bytes, end) => (end === 0 ? '' : textOf(bytes, encoding, 0, end))
  class StringDecoder {
    constructor(encoding) {
      this.encoding = decoderEncoding(encoding)
      Object.defineProperty(this, HELD, { value: new Uint8Array(0), writable: true })
    }
    write(buf) {
      if (typeof buf === 'string') return buf
      if (!ArrayBuffer.isView(buf)) {
        throw argType('"buf" argument', 'an instance of Buffer, TypedArray, or DataView', buf)
      }
      const more = view(buf)
      const bytes = new Uint8Array(this[HELD].length + more.length)
      bytes.set(this[HELD])
      bytes.set(more, this[HELD].length)
      const keep = heldBack(this.encoding, bytes)
      this[HELD] = bytes.slice(bytes.length - keep)
      return decodedAs(this.encoding, bytes, bytes.length - keep)
    }
    end(buf) {
      const s = buf === undefined ? '' : this.write(buf)
      const held = this[HELD]
      this[HELD] = new Uint8Array(0)
      return s + decodedAs(this.encoding, held, held.length)
    }
  }

  // structuredClone: the HTML structured clone as V8 makes it. An object
  // of any class comes back plain, an error as the built-in its name
  // names, and what cannot be cloned (a function, a symbol, a promise)
  // fails with a DataCloneError.
  const ERROR_NAMES = [
    'Error',
    'EvalError',
    'RangeError',
    'ReferenceError',
    'SyntaxError',
    'TypeError',
    'URIError',
  ]
  const UNCLONEABLE = [Promise, WeakMap, WeakSet, WeakRef]
  // A view's buffer and bounds as the built-in getters give them, which a
  // subclass's own cannot stand in for.
  const getter = (proto, key) => Object.getOwnPropertyDescriptor(proto, key).get
  const TYPED = Object.getPrototypeOf(Uint8Array.prototype)
  const TYPED_VIEW = ['buffer', 'byteOffset', 'length'].map((key) => getter(TYPED, key))
  const DATA_VIEW = ['buffer', 'byteOffset', 'byteLength'].map((key) =>
    getter(DataView.prototype, key),
  )
  const BUFFER_DETACHED = getter(ArrayBuffer.prototype, 'detached')
  const BUFFER_LENGTH = getter(ArrayBuffer.prototype, 'byteLength')
  const BUFFER_RESIZABLE = getter(ArrayBuffer.prototype, 'resizable')
  const BUFFER_MAX = getter(ArrayBuffer.prototype, 'maxByteLength')
  const BUFFER_TRANSFER = ArrayBuffer.prototype.transfer
  function cloneError(message) {
    const e = new Error(message)
    e.name = 'DataCloneError'
    e.code = 25
    return raise(e)
  }
  function cloneOptions(message) {
    const e = new TypeError("Failed to execute 'structuredClone': " + message)
    e.code = 'ERR_INVALID_ARG_TYPE'
    return raise(e)
  }
  function cloneFailure(value) {
    const shown =
      typeof value === 'symbol'
        ? value.toString()
        : typeof value === 'function'
          ? Function.prototype.toString.call(value)
          : '#<' + nameOf(value) + '>'
    return cloneError(shown + ' could not be cloned.')
  }
  // A buffer the clone copies keeps its bytes and, if it can grow, its
  // most.
  function bufferCopy(buffer) {
    const size = BUFFER_LENGTH.call(buffer)
    const copy = BUFFER_RESIZABLE.call(buffer)
      ? new ArrayBuffer(size, { maxByteLength: BUFFER_MAX.call(buffer) })
      : new ArrayBuffer(size)
    new Uint8Array(copy).set(new Uint8Array(buffer))
    return copy
  }
  // A clone reads the value once, as V8 serializes it, into records of
  // what it found; the copy is built from them only after the moved
  // buffers are taken, so it holds each as the reading left it (resized,
  // or emptied by a getter that detached it), and a view that no longer
  // fits in its buffer fails as V8's does.
  function recorded(value, records, moved) {
    if (typeof value === 'symbol' || typeof value === 'function') throw cloneFailure(value)
    if (typeof value !== 'object' || value === null) return { kind: 'made', value }
    if (records.has(value)) return records.get(value)
    const record = { kind: 'object' }
    records.set(value, record)
    const made = (out) => Object.assign(record, { kind: 'made', value: out })
    const read = (v) => recorded(v, records, moved)
    if (UNCLONEABLE.some((type) => value instanceof type)) throw cloneFailure(value)
    if (value instanceof Symbol) throw cloneError('[object Symbol] could not be cloned.')
    if (value instanceof Boolean) return made(Object(Boolean.prototype.valueOf.call(value)))
    if (value instanceof Number) return made(Object(Number.prototype.valueOf.call(value)))
    if (value instanceof String) return made(Object(String.prototype.valueOf.call(value)))
    if (value instanceof BigInt) return made(Object(BigInt.prototype.valueOf.call(value)))
    if (value instanceof Date) return made(new Date(value.getTime()))
    if (value instanceof RegExp) return made(new RegExp(value.source, value.flags))
    if (value instanceof ArrayBuffer) {
      if (moved.includes(value)) return Object.assign(record, { kind: 'moved', buffer: value })
      if (BUFFER_DETACHED.call(value))
        throw cloneError('An ArrayBuffer is detached and could not be cloned.')
      return made(bufferCopy(value))
    }
    if (ArrayBuffer.isView(value)) {
      const data = value instanceof DataView
      const [buffer, offset, size] = data ? DATA_VIEW : TYPED_VIEW
      const within = buffer.call(value)
      return Object.assign(record, {
        kind: 'view',
        type: data ? DataView : g[Object.prototype.toString.call(value).slice(8, -1)],
        buffer: read(within),
        bounds: BUFFER_DETACHED.call(within) ? null : [offset.call(value), size.call(value)],
      })
    }
    if (value instanceof Map) {
      Object.assign(record, { kind: 'map', entries: [] })
      for (const [k, v] of value) record.entries.push([read(k), read(v)])
      return record
    }
    if (value instanceof Set) {
      Object.assign(record, { kind: 'set', entries: [] })
      for (const v of value) record.entries.push(read(v))
      return record
    }
    record.fields = []
    if (value instanceof Error) {
      record.kind = 'error'
      record.name = ERROR_NAMES.includes(value.name) ? value.name : 'Error'
      for (const key of ['message', 'stack', 'cause']) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          const v = key === 'cause' ? read(value[key]) : { kind: 'made', value: String(value[key]) }
          record.fields.push([key, v])
        }
      }
      return record
    }
    if (Array.isArray(value)) record.length = value.length
    for (const key of Object.keys(value)) record.fields.push([key, read(value[key])])
    return record
  }
  function built(record, made, taken) {
    if (record.kind === 'made') return record.value
    if (record.kind === 'moved') return taken.get(record.buffer)
    if (made.has(record)) return made.get(record)
    const keep = (out) => {
      made.set(record, out)
      return out
    }
    const build = (r) => built(r, made, taken)
    if (record.kind === 'view') {
      const buffer = build(record.buffer)
      const [offset, size] = record.bounds || [0, 0]
      const unit = record.type.BYTES_PER_ELEMENT || 1
      if (record.bounds === null || offset + size * unit > BUFFER_LENGTH.call(buffer)) {
        throw raise(new Error('Unable to deserialize cloned data.'))
      }
      return keep(new record.type(buffer, offset, size))
    }
    if (record.kind === 'map') {
      const out = keep(new Map())
      for (const [k, v] of record.entries) out.set(build(k), build(v))
      return out
    }
    if (record.kind === 'set') {
      const out = keep(new Set())
      for (const v of record.entries) out.add(build(v))
      return out
    }
    const error = record.kind === 'error'
    const out = keep(
      error ? new g[record.name]() : 'length' in record ? new Array(record.length) : {},
    )
    for (const [key, v] of record.fields) {
      Object.defineProperty(out, key, {
        value: build(v),
        writable: true,
        enumerable: !error,
        configurable: true,
      })
    }
    return out
  }
  // The buffers a clone moves rather than copies: each an ArrayBuffer,
  // listed once and not yet detached.
  function transferred(options) {
    if (options === undefined || options === null) return []
    if (typeof options !== 'object' && typeof options !== 'function') {
      throw cloneOptions('Options cannot be converted to a dictionary')
    }
    const list = options.transfer
    if (list === undefined) return []
    if (list === null || typeof list !== 'object' || typeof list[Symbol.iterator] !== 'function') {
      throw cloneOptions('transfer in Options can not be converted to sequence.')
    }
    const out = []
    for (const buffer of list) {
      if (!(buffer instanceof ArrayBuffer)) throw cloneError('Found invalid value in transferList.')
      if (out.includes(buffer)) throw cloneError('Transfer list contains duplicate ArrayBuffer')
      if (BUFFER_DETACHED.call(buffer))
        throw cloneError('Cannot transfer object of unsupported type.')
      out.push(buffer)
    }
    return out
  }
  function structuredClone(value, options) {
    if (arguments.length === 0) {
      const e = new TypeError(
        'The "The value argument must be specified" argument must be specified',
      )
      e.code = 'ERR_MISSING_ARGS'
      throw raise(e)
    }
    // A moved buffer is taken once the value is read, so the copy gets
    // what it held then; one a getter detached comes back empty.
    const moved = transferred(options)
    const record = recorded(value, new Map(), moved)
    const taken = new Map(
      moved.map((buffer) => [
        buffer,
        BUFFER_DETACHED.call(buffer) ? new ArrayBuffer(0) : BUFFER_TRANSFER.call(buffer),
      ]),
    )
    return built(record, new Map(), taken)
  }

  // crypto: digests worked out here from their published definitions
  // (MD5, SHA-1, SHA-224/256, SHA-384/512), and random bytes the kernel
  // hands out at /dev/urandom, where node's come from too. The SHA-2
  // constants are the fractional parts of the primes' roots, worked out
  // once in integers.
  let sha2 = null
  function sha2Constants() {
    if (sha2 !== null) return sha2
    const primes = []
    for (let c = 2; primes.length < 80; c++) if (primes.every((p) => c % p !== 0)) primes.push(c)
    const root = (x, k) => {
      const big = BigInt(k)
      let r = BigInt(Math.ceil(Math.pow(Number(x), 1 / k)))
      r += (r >> 40n) + 1n
      for (;;) {
        const next = ((big - 1n) * r + x / r ** (big - 1n)) / big
        if (next >= r) return r
        r = next
      }
    }
    const MASK = (1n << 64n) - 1n
    const words = (values) => {
      const out = new Int32Array(values.length * 2)
      values.forEach((v, i) => {
        out[2 * i] = Number((v >> 32n) & 0xffffffffn) | 0
        out[2 * i + 1] = Number(v & 0xffffffffn) | 0
      })
      return out
    }
    const k = words(primes.map((p) => root(BigInt(p) << 192n, 3) & MASK))
    const iv = words(primes.slice(0, 16).map((p) => root(BigInt(p) << 128n, 2) & MASK))
    sha2 = {
      k512: k,
      k256: Int32Array.from({ length: 64 }, (_, i) => k[2 * i]),
      iv512: iv.slice(0, 16),
      iv384: iv.slice(16, 32),
      iv256: Int32Array.from({ length: 8 }, (_, i) => iv[2 * i]),
      iv224: Int32Array.from({ length: 8 }, (_, i) => iv[16 + 2 * i + 1]),
    }
    return sha2
  }
  const MD5_K = Int32Array.from({ length: 64 }, (_, i) =>
    Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296),
  )
  const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
  const rotl = (x, n) => (x << n) | (x >>> (32 - n))
  const be32 = (b, j) => (b[j] << 24) | (b[j + 1] << 16) | (b[j + 2] << 8) | b[j + 3]
  function md5Block(h, w, b, at) {
    for (let i = 0; i < 16; i++) {
      const j = at + i * 4
      w[i] = b[j] | (b[j + 1] << 8) | (b[j + 2] << 16) | (b[j + 3] << 24)
    }
    let [a, bb, c, d] = h
    for (let i = 0; i < 64; i++) {
      let f
      let g
      if (i < 16) {
        f = (bb & c) | (~bb & d)
        g = i
      } else if (i < 32) {
        f = (d & bb) | (~d & c)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        f = bb ^ c ^ d
        g = (3 * i + 5) % 16
      } else {
        f = c ^ (bb | ~d)
        g = (7 * i) % 16
      }
      f = (f + a + MD5_K[i] + w[g]) | 0
      a = d
      d = c
      c = bb
      bb = (bb + rotl(f, MD5_S[(i >> 4) * 4 + (i % 4)])) | 0
    }
    h[0] = (h[0] + a) | 0
    h[1] = (h[1] + bb) | 0
    h[2] = (h[2] + c) | 0
    h[3] = (h[3] + d) | 0
  }
  function sha1Block(h, w, b, at) {
    for (let i = 0; i < 16; i++) w[i] = be32(b, at + i * 4)
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    let [a, bb, c, d, e] = h
    for (let i = 0; i < 80; i++) {
      let f
      let k
      if (i < 20) {
        f = (bb & c) | (~bb & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = bb ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (bb & c) | (bb & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = bb ^ c ^ d
        k = 0xca62c1d6
      }
      const t = (rotl(a, 5) + f + e + k + w[i]) | 0
      e = d
      d = c
      c = rotl(bb, 30)
      bb = a
      a = t
    }
    h[0] = (h[0] + a) | 0
    h[1] = (h[1] + bb) | 0
    h[2] = (h[2] + c) | 0
    h[3] = (h[3] + d) | 0
    h[4] = (h[4] + e) | 0
  }
  const rotr = (x, n) => (x >>> n) | (x << (32 - n))
  function sha256Block(h, w, b, at) {
    const K = sha2.k256
    for (let i = 0; i < 16; i++) w[i] = be32(b, at + i * 4)
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]
      const y = w[i - 2]
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let [a, bb, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const t1 =
        (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0
      hh = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = bb
      bb = a
      a = (t1 + t2) | 0
    }
    const v = [a, bb, c, d, e, f, g, hh]
    for (let i = 0; i < 8; i++) h[i] = (h[i] + v[i]) | 0
  }
  // SHA-512 on 64-bit words held as (high, low) pairs of 32-bit ints.
  function sha512Block(h, w, b, at) {
    const K = sha2.k512
    for (let i = 0; i < 32; i++) w[i] = be32(b, at + i * 4)
    for (let i = 16; i < 80; i++) {
      const xh = w[2 * (i - 15)]
      const xl = w[2 * (i - 15) + 1]
      const yh = w[2 * (i - 2)]
      const yl = w[2 * (i - 2) + 1]
      const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7)
      const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25))
      const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6)
      const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26))
      const lo =
        (w[2 * (i - 16) + 1] >>> 0) + (s0l >>> 0) + (w[2 * (i - 7) + 1] >>> 0) + (s1l >>> 0)
      w[2 * i] = (w[2 * (i - 16)] + s0h + w[2 * (i - 7)] + s1h + Math.floor(lo / 4294967296)) | 0
      w[2 * i + 1] = lo | 0
    }
    const s = Array.from(h)
    for (let i = 0; i < 80; i++) {
      const [ah, al, bh, bl, ch, cl, dh, dl, eh, el, fh, fl, gh, gl, hh, hl] = s
      const S1h =
        ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23))
      const S1l =
        ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23))
      const chh = (eh & fh) ^ (~eh & gh)
      const chl = (el & fl) ^ (~el & gl)
      const t1lo =
        (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K[2 * i + 1] >>> 0) + (w[2 * i + 1] >>> 0)
      const t1h = (hh + S1h + chh + K[2 * i] + w[2 * i] + Math.floor(t1lo / 4294967296)) | 0
      const t1l = t1lo | 0
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25))
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25))
      const mh = (ah & bh) ^ (ah & ch) ^ (bh & ch)
      const ml = (al & bl) ^ (al & cl) ^ (bl & cl)
      const t2lo = (S0l >>> 0) + (ml >>> 0)
      const t2h = (S0h + mh + Math.floor(t2lo / 4294967296)) | 0
      const t2l = t2lo | 0
      const elo = (dl >>> 0) + (t1l >>> 0)
      const alo = (t1l >>> 0) + (t2l >>> 0)
      s[15] = gl
      s[14] = gh
      s[13] = fl
      s[12] = fh
      s[11] = el
      s[10] = eh
      s[9] = elo | 0
      s[8] = (dh + t1h + Math.floor(elo / 4294967296)) | 0
      s[7] = cl
      s[6] = ch
      s[5] = bl
      s[4] = bh
      s[3] = al
      s[2] = ah
      s[1] = alo | 0
      s[0] = (t1h + t2h + Math.floor(alo / 4294967296)) | 0
    }
    for (let i = 0; i < 16; i += 2) {
      const lo = (h[i + 1] >>> 0) + (s[i + 1] >>> 0)
      h[i] = (h[i] + s[i] + Math.floor(lo / 4294967296)) | 0
      h[i + 1] = lo | 0
    }
  }
  const DIGESTS = {
    md5: {
      block: 64,
      words: 16,
      little: true,
      size: 16,
      init: () => Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476),
      run: md5Block,
    },
    sha1: {
      block: 64,
      words: 80,
      size: 20,
      init: () => Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0),
      run: sha1Block,
    },
    sha224: {
      block: 64,
      words: 64,
      size: 28,
      init: () => sha2Constants().iv224.slice(),
      run: sha256Block,
    },
    sha256: {
      block: 64,
      words: 64,
      size: 32,
      init: () => sha2Constants().iv256.slice(),
      run: sha256Block,
    },
    sha384: {
      block: 128,
      words: 160,
      size: 48,
      init: () => sha2Constants().iv384.slice(),
      run: sha512Block,
    },
    sha512: {
      block: 128,
      words: 160,
      size: 64,
      init: () => sha2Constants().iv512.slice(),
      run: sha512Block,
    },
  }
  const digestOf = (algorithm) =>
    DIGESTS[
      String(algorithm)
        .toLowerCase()
        .replace(/^rsa-/, '')
        .replace(/^sha-(\d)/, 'sha$1')
    ]
  const STATE = Symbol('state')
  function finalized() {
    const e = new Error('Digest already called')
    e.code = 'ERR_CRYPTO_HASH_FINALIZED'
    return raise(e)
  }
  // A string's bytes in the encoding named, UTF-8 for one node does not
  // know, as its hash reads them.
  function hashInput(data, encoding) {
    if (typeof data === 'string') {
      const known = knownEncoding(encoding) ?? 'utf8'
      if (known === 'hex' && data.length % 2 !== 0) {
        const e = new TypeError(
          "The argument 'encoding' is invalid for data of length " +
            data.length +
            ". Received 'hex'",
        )
        e.code = 'ERR_INVALID_ARG_VALUE'
        throw raise(e)
      }
      return bytesOf(data, known)
    }
    if (ArrayBuffer.isView(data)) return view(data)
    throw argType(
      '"data" argument',
      'of type string or an instance of Buffer, TypedArray, or DataView',
      data,
    )
  }
  // A digest as text in the encoding named, or as a Buffer where none
  // is named or node knows no such encoding.
  function digestText(bytes, encoding) {
    const out = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const known = encoding === undefined || encoding === null ? null : knownEncoding(encoding)
    return known === null ? out : out.toString(known)
  }
  class Hash {
    constructor(algorithm, copied) {
      const spec = copied ? copied.spec : digestOf(algorithm)
      if (spec === undefined) throw raise(new Error('Digest method not supported'))
      Object.defineProperty(this, STATE, {
        value: copied
          ? {
              spec,
              h: copied.h.slice(),
              w: new Int32Array(spec.words),
              pending: copied.pending.slice(),
              filled: copied.filled,
              length: copied.length,
              done: false,
            }
          : {
              spec,
              h: spec.init(),
              w: new Int32Array(spec.words),
              pending: new Uint8Array(spec.block),
              filled: 0,
              length: 0,
              done: false,
            },
      })
    }
    update(data, encoding) {
      const st = this[STATE]
      if (st.done) throw finalized()
      const bytes = hashInput(data, encoding)
      const { block, run } = st.spec
      st.length += bytes.length
      let at = 0
      if (st.filled > 0) {
        const take = Math.min(block - st.filled, bytes.length)
        st.pending.set(bytes.subarray(0, take), st.filled)
        st.filled += take
        at = take
        if (st.filled < block) return this
        run(st.h, st.w, st.pending, 0)
        st.filled = 0
      }
      for (; at + block <= bytes.length; at += block) run(st.h, st.w, bytes, at)
      st.pending.set(bytes.subarray(at), 0)
      st.filled = bytes.length - at
      return this
    }
    digest(encoding) {
      const st = this[STATE]
      if (st.done) throw finalized()
      st.done = true
      const { block, run, little, size } = st.spec
      const room = block === 128 ? 16 : 8
      const tail = new Uint8Array(st.filled + 1 + room <= block ? block : 2 * block)
      tail.set(st.pending.subarray(0, st.filled))
      tail[st.filled] = 0x80
      const bits = st.length * 8
      const high = Math.floor(bits / 4294967296)
      const low = bits >>> 0
      const end = tail.length
      if (little) {
        for (let i = 0; i < 4; i++) {
          tail[end - 8 + i] = (low >>> (8 * i)) & 255
          tail[end - 4 + i] = (high >>> (8 * i)) & 255
        }
      } else {
        for (let i = 0; i < 4; i++) {
          tail[end - 1 - i] = (low >>> (8 * i)) & 255
          tail[end - 5 - i] = (high >>> (8 * i)) & 255
        }
      }
      for (let at = 0; at < end; at += block) run(st.h, st.w, tail, at)
      const out = new Uint8Array(size)
      for (let i = 0; i < size; i++) {
        const word = st.h[i >> 2]
        out[i] = little ? (word >>> (8 * (i & 3))) & 255 : (word >>> (24 - 8 * (i & 3))) & 255
      }
      return digestText(out, encoding)
    }
    copy() {
      const st = this[STATE]
      if (st.done) throw finalized()
      return new Hash(undefined, st)
    }
  }
  const PAD = Symbol('pad')
  class Hmac {
    constructor(algorithm, key) {
      if (typeof key !== 'string' && !(key instanceof ArrayBuffer) && !ArrayBuffer.isView(key)) {
        throw argType(
          '"key" argument',
          'of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey',
          key,
        )
      }
      const spec = digestOf(algorithm)
      if (spec === undefined) {
        const e = new TypeError('Invalid digest: ' + algorithm)
        e.code = 'ERR_CRYPTO_INVALID_DIGEST'
        throw raise(e)
      }
      let k = typeof key === 'string' ? utf8Bytes(key) : view(key)
      if (k.length > spec.block) k = view(new Hash(algorithm).update(k).digest())
      const pad = new Uint8Array(spec.block)
      pad.set(k)
      const inner = new Hash(algorithm).update(pad.map((b) => b ^ 0x36))
      Object.defineProperty(this, PAD, {
        value: { algorithm, outer: pad.map((b) => b ^ 0x5c), inner, done: false },
      })
    }
    update(data, encoding) {
      this[PAD].inner.update(data, encoding)
      return this
    }
    // A second digest is empty, as node's Hmac answers one.
    digest(encoding) {
      const st = this[PAD]
      if (st.done) return digestText(new Uint8Array(0), encoding)
      st.done = true
      const done = new Hash(st.algorithm).update(st.outer).update(st.inner.digest()).digest()
      return digestText(done, encoding)
    }
  }
  let entropy = null
  function randomInto(bytes) {
    if (bytes.length === 0) return bytes
    if (entropy === null) {
      const err = {}
      entropy = std.open('/dev/urandom', 'rb', err)
      if (entropy === null) throw failure(err.errno, 'open', '/dev/urandom')
    }
    for (let at = 0; at < bytes.length;) {
      const n = entropy.read(bytes.buffer, bytes.byteOffset + at, bytes.length - at)
      if (n <= 0) throw failure(29, 'read', '/dev/urandom')
      at += n
    }
    return bytes
  }
  const soon = (done, ...args) => os.setTimeout(() => done(...args), 0)
  function randomSize(size) {
    if (typeof size !== 'number') throw argType('"size" argument', 'of type number', size)
    if (!(size >= 0 && size <= 2147483647)) throw outOfRange('size', '>= 0 && <= 2147483647', size)
  }
  // The bytes randomFillSync fills, from and how many, its offset and
  // size counted in the buffer's own elements and checked as node's are.
  function fillWindow(buf, offset, size) {
    if (!(buf instanceof ArrayBuffer) && !ArrayBuffer.isView(buf)) {
      throw argType('"buf" argument', 'an instance of ArrayBuffer or ArrayBufferView', buf)
    }
    const element = buf.BYTES_PER_ELEMENT || 1
    const length = buf.byteLength
    if (typeof offset !== 'number') throw argType('"offset" argument', 'of type number', offset)
    const start = offset * element
    if (Number.isNaN(start) || start > length || start < 0) {
      throw outOfRange('offset', '>= 0 && <= ' + length, start)
    }
    if (size === undefined) return [start >>> 0, length - (start >>> 0)]
    if (typeof size !== 'number') throw argType('"size" argument', 'of type number', size)
    const count = size * element
    if (Number.isNaN(count) || count > 2147483647 || count < 0) {
      throw outOfRange('size', '>= 0 && <= 2147483647', count)
    }
    if (count + start > length) throw outOfRange('size + offset', '<= ' + length, count + start)
    return [start >>> 0, count >>> 0]
  }
  function randomUUID() {
    const b = randomInto(new Uint8Array(16))
    b[6] = (b[6] & 0x0f) | 0x40
    b[8] = (b[8] & 0x3f) | 0x80
    const hex = Array.from(b, (x) => HEX[x >> 4] + HEX[x & 15]).join('')
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-')
  }
  function getRandomValues(array) {
    if (
      !ArrayBuffer.isView(array) ||
      array instanceof DataView ||
      array instanceof Float32Array ||
      array instanceof Float64Array
    ) {
      const e = new TypeError('The data argument must be an integer-type TypedArray')
      e.code = 'ERR_INVALID_ARG_TYPE'
      throw raise(e)
    }
    if (array.byteLength > 65536) {
      const e = new Error(
        "Failed to execute 'getRandomValues' on 'Crypto': The ArrayBufferView's byte length (" +
          array.byteLength +
          ') exceeds the number of bytes of entropy available via this API (65536)',
      )
      e.name = 'QuotaExceededError'
      e.code = 22
      throw raise(e)
    }
    randomInto(view(array))
    return array
  }
  const crypto = {
    createHash: (algorithm) => new Hash(algorithm),
    createHmac: (algorithm, key) => new Hmac(algorithm, key),
    hash: (algorithm, data, encoding = 'hex') => new Hash(algorithm).update(data).digest(encoding),
    getHashes: () => Object.keys(DIGESTS),
    randomBytes(size, done) {
      randomSize(size)
      const bytes = randomInto(Buffer.alloc(size))
      if (typeof done !== 'function') return bytes
      soon(done, null, bytes)
      return undefined
    },
    randomFillSync(buf, offset = 0, size) {
      const [start, count] = fillWindow(buf, offset, size)
      randomInto(view(buf).subarray(start, start + count))
      return buf
    },
    randomUUID,
    getRandomValues,
    randomInt(min, max, done) {
      if (max === undefined || typeof max === 'function') {
        done = max
        max = min
        min = 0
      }
      if (!Number.isSafeInteger(min)) throw argType('"min" argument', 'a safe integer', min)
      if (!Number.isSafeInteger(max)) throw argType('"max" argument', 'a safe integer', max)
      if (max <= min) {
        throw outOfRange('max', 'greater than the value of "min" (' + min + ')', max)
      }
      const range = max - min
      if (range > 2 ** 48) throw outOfRange('max - min', '<= 281474976710655', range)
      const bytes = new Uint8Array(6)
      const limit = 2 ** 48 - (2 ** 48 % range)
      let n
      do {
        randomInto(bytes)
        n = bytes.reduce((acc, b) => acc * 256 + b, 0)
      } while (n >= limit)
      const value = min + (n % range)
      if (typeof done !== 'function') return value
      soon(done, null, value)
      return undefined
    },
    timingSafeEqual(a, b) {
      const x = view(a)
      const y = view(b)
      if (x.length !== y.length) {
        const e = new RangeError('Input buffers must have the same byte length')
        e.code = 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH'
        throw raise(e)
      }
      let diff = 0
      for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
      return diff === 0
    },
  }

  // url: the WHATWG URL parser as node follows it, written from the URL
  // standard's state machine: special schemes with an authority, IPv4 and
  // IPv6 hosts, dot segments and the percent-encode sets. A name outside
  // ASCII is lower-cased and punycoded, without the rest of UTS #46.
  const SPECIAL_PORTS = { ftp: 21, file: null, http: 80, https: 443, ws: 80, wss: 443 }
  const special = (scheme) => Object.prototype.hasOwnProperty.call(SPECIAL_PORTS, scheme)
  const C0_SET = (c) => c < 0x20 || c > 0x7e
  const FRAGMENT_SET = (c) =>
    C0_SET(c) || c === 0x20 || c === 0x22 || c === 0x3c || c === 0x3e || c === 0x60
  const QUERY_SET = (c) =>
    C0_SET(c) || c === 0x20 || c === 0x22 || c === 0x23 || c === 0x3c || c === 0x3e
  const SPECIAL_QUERY_SET = (c) => QUERY_SET(c) || c === 0x27
  const PATH_SET = (c) =>
    QUERY_SET(c) || c === 0x3f || c === 0x5e || c === 0x60 || c === 0x7b || c === 0x7d
  const USERINFO_SET = (c) =>
    PATH_SET(c) ||
    c === 0x2f ||
    c === 0x3a ||
    c === 0x3b ||
    c === 0x3d ||
    c === 0x40 ||
    (c >= 0x5b && c <= 0x5e) ||
    c === 0x7c
  const FORM_SET = (c) =>
    USERINFO_SET(c) ||
    (c >= 0x24 && c <= 0x26) ||
    c === 0x2b ||
    c === 0x2c ||
    c === 0x21 ||
    (c >= 0x27 && c <= 0x29) ||
    c === 0x7e
  const HEXU = '0123456789ABCDEF'
  function encoded(text, set, spaceAsPlus = false) {
    let out = ''
    for (const ch of text) {
      const c = ch.codePointAt(0)
      if (spaceAsPlus && c === 0x20) out += '+'
      else if (!set(c)) out += ch
      else for (const b of utf8Bytes(ch)) out += '%' + HEXU[b >> 4] + HEXU[b & 15]
    }
    return out
  }
  function percentDecoded(text) {
    const bytes = utf8Bytes(text)
    const out = new Uint8Array(bytes.length)
    let n = 0
    for (let i = 0; i < bytes.length; i++) {
      const hex = i + 2 < bytes.length ? String.fromCharCode(bytes[i + 1], bytes[i + 2]) : ''
      if (bytes[i] === 0x25 && /^[0-9A-Fa-f]{2}$/.test(hex)) {
        out[n++] = parseInt(hex, 16)
        i += 2
      } else {
        out[n++] = bytes[i]
      }
    }
    return out.subarray(0, n)
  }
  const decodedText = (text) => {
    const bytes = percentDecoded(text)
    return utf8Text(bytes, 0, bytes.length)
  }

  // Punycode (RFC 3492) for one label outside ASCII.
  function punycode(label) {
    const points = Array.from(label, (ch) => ch.codePointAt(0))
    const digit = (d) => String.fromCharCode(d < 26 ? 97 + d : 22 + d)
    const adapt = (delta, count, first) => {
      delta = first ? Math.floor(delta / 700) : delta >> 1
      delta += Math.floor(delta / count)
      let k = 0
      while (delta > 455) {
        delta = Math.floor(delta / 35)
        k += 36
      }
      return k + Math.floor((36 * delta) / (delta + 38))
    }
    let out = points
      .filter((c) => c < 0x80)
      .map((c) => String.fromCharCode(c))
      .join('')
    const basic = out.length
    if (basic > 0) out += '-'
    let n = 0x80
    let delta = 0
    let bias = 72
    for (let h = basic; h < points.length; n++, delta++) {
      const m = Math.min(...points.filter((c) => c >= n))
      delta += (m - n) * (h + 1)
      n = m
      for (const c of points) {
        if (c < n) delta++
        if (c !== n) continue
        let q = delta
        for (let k = 36; ; k += 36) {
          const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
          if (q < t) break
          out += digit(t + ((q - t) % (36 - t)))
          q = Math.floor((q - t) / (36 - t))
        }
        out += digit(q)
        bias = adapt(delta, h + 1, h === basic)
        delta = 0
        h++
      }
    }
    return out
  }
  const FORBIDDEN_HOST = /[\u0000\t\n\r #/:<>?@[\\\]^|]/
  const FORBIDDEN_DOMAIN = /[\u0000-\u001f #%/:<>?@[\\\]^|\u007f]/
  function ipv4Number(part) {
    if (part === '') return null
    let radix = 10
    if (/^0[xX]/.test(part)) {
      radix = 16
      part = part.slice(2)
    } else if (part.length > 1 && part[0] === '0') {
      radix = 8
      part = part.slice(1)
    }
    if (part === '') return 0
    const valid = radix === 16 ? /^[0-9a-fA-F]+$/ : radix === 8 ? /^[0-7]+$/ : /^[0-9]+$/
    return valid.test(part) ? parseInt(part, radix) : null
  }
  function endsInNumber(domain) {
    const parts = domain.split('.')
    if (parts[parts.length - 1] === '') {
      if (parts.length === 1) return false
      parts.pop()
    }
    const last = parts[parts.length - 1]
    return /^[0-9]+$/.test(last) || ipv4Number(last) !== null
  }
  function ipv4(domain) {
    const parts = domain.split('.')
    if (parts[parts.length - 1] === '' && parts.length > 1) parts.pop()
    if (parts.length > 4) return null
    const numbers = parts.map(ipv4Number)
    if (numbers.includes(null)) return null
    const last = numbers.pop()
    if (numbers.some((x) => x > 255) || last >= 256 ** (4 - numbers.length)) return null
    let address = last
    numbers.forEach((x, i) => (address += x * 256 ** (3 - i)))
    return [24, 16, 8, 0].map((s) => Math.floor(address / 2 ** s) % 256).join('.')
  }
  function ipv6(input) {
    const address = [0, 0, 0, 0, 0, 0, 0, 0]
    let piece = 0
    let compress = null
    let p = 0
    const at = (i) => input[i]
    const isHex = (c) => c !== undefined && /[0-9a-fA-F]/.test(c)
    const isDigit = (c) => c !== undefined && /[0-9]/.test(c)
    if (at(p) === ':') {
      if (at(p + 1) !== ':') return null
      p += 2
      compress = ++piece
    }
    while (p < input.length) {
      if (piece === 8) return null
      if (at(p) === ':') {
        if (compress !== null) return null
        p++
        compress = ++piece
        continue
      }
      let value = 0
      let length = 0
      while (length < 4 && isHex(at(p))) {
        value = value * 16 + parseInt(at(p), 16)
        p++
        length++
      }
      if (at(p) === '.') {
        if (length === 0 || piece > 6) return null
        p -= length
        let seen = 0
        while (p < input.length) {
          let v4 = null
          if (seen > 0) {
            if (at(p) === '.' && seen < 4) p++
            else return null
          }
          if (!isDigit(at(p))) return null
          while (isDigit(at(p))) {
            const d = Number(at(p))
            if (v4 === null) v4 = d
            else if (v4 === 0) return null
            else v4 = v4 * 10 + d
            if (v4 > 255) return null
            p++
          }
          address[piece] = address[piece] * 0x100 + v4
          seen++
          if (seen === 2 || seen === 4) piece++
        }
        if (seen !== 4) return null
        break
      } else if (at(p) === ':') {
        p++
        if (p >= input.length) return null
      } else if (p < input.length) {
        return null
      }
      address[piece++] = value
    }
    if (compress !== null) {
      let swaps = piece - compress
      piece = 7
      while (piece !== 0 && swaps > 0) {
        const other = compress + swaps - 1
        ;[address[piece], address[other]] = [address[other], address[piece]]
        piece--
        swaps--
      }
    } else if (piece !== 8) {
      return null
    }
    let best = -1
    let bestLength = 1
    for (let i = 0; i < 8;) {
      let j = i
      while (j < 8 && address[j] === 0) j++
      if (j - i > bestLength) {
        best = i
        bestLength = j - i
      }
      i = j === i ? i + 1 : j
    }
    let out = ''
    for (let i = 0; i < 8; i++) {
      if (i === best) {
        out += i === 0 ? '::' : ':'
        i += bestLength - 1
        continue
      }
      out += address[i].toString(16) + (i === 7 ? '' : ':')
    }
    return '[' + out + ']'
  }
  function parsedHost(input, opaque) {
    if (input.startsWith('[')) return input.endsWith(']') ? ipv6(input.slice(1, -1)) : null
    if (opaque) return FORBIDDEN_HOST.test(input) ? null : encoded(input, C0_SET)
    const domain = decodedText(input).normalize('NFC').toLowerCase()
    const ascii = domain
      .split('.')
      .map((label) => (/[^\u0000-\u007f]/.test(label) ? 'xn--' + punycode(label) : label))
      .join('.')
    if (ascii === '' || FORBIDDEN_DOMAIN.test(ascii)) return null
    return endsInNumber(ascii) ? ipv4(ascii) : ascii
  }
  const singleDot = (s) => s === '.' || s.toLowerCase() === '%2e'
  const doubleDot = (s) => ['..', '.%2e', '%2e.', '%2e%2e'].includes(s.toLowerCase())
  const driveLetter = (s) => /^[A-Za-z][:|]$/.test(s)
  const startsWithDrive = (points, p) =>
    points.length - p >= 2 &&
    /^[A-Za-z]$/.test(points[p]) &&
    (points[p + 1] === ':' || points[p + 1] === '|') &&
    (points.length - p === 2 || '/\\?#'.includes(points[p + 2]))
  function shorten(url) {
    const path = url.path
    if (url.scheme === 'file' && path.length === 1 && /^[A-Za-z]:$/.test(path[0])) return
    path.pop()
  }
  const S = {
    SCHEME_START: 1,
    SCHEME: 2,
    NO_SCHEME: 3,
    SPECIAL_RELATIVE_OR_AUTHORITY: 4,
    PATH_OR_AUTHORITY: 5,
    RELATIVE: 6,
    RELATIVE_SLASH: 7,
    SPECIAL_AUTHORITY_SLASHES: 8,
    SPECIAL_AUTHORITY_IGNORE_SLASHES: 9,
    AUTHORITY: 10,
    HOST: 11,
    HOSTNAME: 12,
    PORT: 13,
    FILE: 14,
    FILE_SLASH: 15,
    FILE_HOST: 16,
    PATH_START: 17,
    PATH: 18,
    OPAQUE_PATH: 19,
    QUERY: 20,
    FRAGMENT: 21,
  }
  // The basic URL parser: a URL record, or null for a failure. With an
  // override it sets one part of url in place, as a setter does.
  function parseURL(input, base, url, override) {
    if (url === undefined) {
      url = {
        scheme: '',
        username: '',
        password: '',
        host: null,
        port: null,
        path: [],
        query: null,
        fragment: null,
      }
      input = input.replace(/^[\u0000- ]+|[\u0000- ]+$/g, '')
    }
    const points = Array.from(input.replace(/[\t\n\r]/g, ''))
    let state = override || S.SCHEME_START
    let buffer = ''
    let atSign = false
    let brackets = false
    let passwordToken = false
    const isSpecial = () => special(url.scheme)
    const ends = (c) =>
      c === undefined || c === '/' || c === '?' || c === '#' || (isSpecial() && c === '\\')
    for (let p = 0; ; p++) {
      const c = points[p]
      switch (state) {
        case S.SCHEME_START:
          if (c !== undefined && /[A-Za-z]/.test(c)) {
            buffer += c.toLowerCase()
            state = S.SCHEME
          } else if (!override) {
            state = S.NO_SCHEME
            p--
          } else return null
          break
        case S.SCHEME:
          if (c !== undefined && /[A-Za-z0-9+\-.]/.test(c)) {
            buffer += c.toLowerCase()
          } else if (c === ':') {
            if (override) {
              if (special(url.scheme) !== special(buffer)) return url
              if (
                (url.username !== '' || url.password !== '' || url.port !== null) &&
                buffer === 'file'
              )
                return url
              if (url.scheme === 'file' && url.host === '') return url
            }
            url.scheme = buffer
            if (override) {
              if (url.port === SPECIAL_PORTS[url.scheme]) url.port = null
              return url
            }
            buffer = ''
            if (url.scheme === 'file') state = S.FILE
            else if (isSpecial() && base && base.scheme === url.scheme) {
              state = S.SPECIAL_RELATIVE_OR_AUTHORITY
            } else if (isSpecial()) state = S.SPECIAL_AUTHORITY_SLASHES
            else if (points[p + 1] === '/') {
              state = S.PATH_OR_AUTHORITY
              p++
            } else {
              url.path = ''
              state = S.OPAQUE_PATH
            }
          } else if (!override) {
            buffer = ''
            state = S.NO_SCHEME
            p = -1
          } else return null
          break
        case S.NO_SCHEME:
          if (!base || (typeof base.path === 'string' && c !== '#')) return null
          if (typeof base.path === 'string') {
            url.scheme = base.scheme
            url.path = base.path
            url.query = base.query
            url.fragment = ''
            state = S.FRAGMENT
          } else {
            state = base.scheme !== 'file' ? S.RELATIVE : S.FILE
            p--
          }
          break
        case S.SPECIAL_RELATIVE_OR_AUTHORITY:
          if (c === '/' && points[p + 1] === '/') {
            state = S.SPECIAL_AUTHORITY_IGNORE_SLASHES
            p++
          } else {
            state = S.RELATIVE
            p--
          }
          break
        case S.PATH_OR_AUTHORITY:
          if (c === '/') state = S.AUTHORITY
          else {
            state = S.PATH
            p--
          }
          break
        case S.RELATIVE:
          url.scheme = base.scheme
          if (c === '/' || (isSpecial() && c === '\\')) state = S.RELATIVE_SLASH
          else {
            url.username = base.username
            url.password = base.password
            url.host = base.host
            url.port = base.port
            url.path = base.path.slice()
            url.query = base.query
            if (c === '?') {
              url.query = ''
              state = S.QUERY
            } else if (c === '#') {
              url.fragment = ''
              state = S.FRAGMENT
            } else if (c !== undefined) {
              url.query = null
              shorten(url)
              state = S.PATH
              p--
            }
          }
          break
        case S.RELATIVE_SLASH:
          if (isSpecial() && (c === '/' || c === '\\')) state = S.SPECIAL_AUTHORITY_IGNORE_SLASHES
          else if (c === '/') state = S.AUTHORITY
          else {
            url.username = base.username
            url.password = base.password
            url.host = base.host
            url.port = base.port
            state = S.PATH
            p--
          }
          break
        case S.SPECIAL_AUTHORITY_SLASHES:
          state = S.SPECIAL_AUTHORITY_IGNORE_SLASHES
          if (c === '/' && points[p + 1] === '/') p++
          else p--
          break
        case S.SPECIAL_AUTHORITY_IGNORE_SLASHES:
          if (c !== '/' && c !== '\\') {
            state = S.AUTHORITY
            p--
          }
          break
        case S.AUTHORITY:
          if (c === '@') {
            if (atSign) buffer = '%40' + buffer
            atSign = true
            for (const ch of buffer) {
              if (ch === ':' && !passwordToken) {
                passwordToken = true
                continue
              }
              if (passwordToken) url.password += encoded(ch, USERINFO_SET)
              else url.username += encoded(ch, USERINFO_SET)
            }
            buffer = ''
          } else if (ends(c)) {
            if (atSign && buffer === '') return null
            p -= Array.from(buffer).length + 1
            buffer = ''
            state = S.HOST
          } else buffer += c
          break
        case S.HOST:
        case S.HOSTNAME:
          if (override && url.scheme === 'file') {
            p--
            state = S.FILE_HOST
          } else if (c === ':' && !brackets) {
            if (buffer === '' || override === S.HOSTNAME) return null
            const host = parsedHost(buffer, !isSpecial())
            if (host === null) return null
            url.host = host
            buffer = ''
            state = S.PORT
          } else if (ends(c)) {
            p--
            if (isSpecial() && buffer === '') return null
            if (
              override &&
              buffer === '' &&
              (url.username !== '' || url.password !== '' || url.port !== null)
            ) {
              return null
            }
            const host = parsedHost(buffer, !isSpecial())
            if (host === null) return null
            url.host = host
            buffer = ''
            state = S.PATH_START
            if (override) return url
          } else {
            if (c === '[') brackets = true
            if (c === ']') brackets = false
            buffer += c
          }
          break
        case S.PORT:
          if (c !== undefined && /[0-9]/.test(c)) buffer += c
          else if (ends(c) || override) {
            if (buffer !== '') {
              const port = parseInt(buffer, 10)
              if (port > 65535) return null
              url.port = port === SPECIAL_PORTS[url.scheme] ? null : port
              buffer = ''
            }
            if (override) return url
            state = S.PATH_START
            p--
          } else return null
          break
        case S.FILE:
          url.scheme = 'file'
          url.host = ''
          if (c === '/' || c === '\\') state = S.FILE_SLASH
          else if (base && base.scheme === 'file') {
            url.host = base.host
            url.path = base.path.slice()
            url.query = base.query
            if (c === '?') {
              url.query = ''
              state = S.QUERY
            } else if (c === '#') {
              url.fragment = ''
              state = S.FRAGMENT
            } else if (c !== undefined) {
              url.query = null
              if (!startsWithDrive(points, p)) shorten(url)
              else url.path = []
              state = S.PATH
              p--
            }
          } else {
            state = S.PATH
            p--
          }
          break
        case S.FILE_SLASH:
          if (c === '/' || c === '\\') state = S.FILE_HOST
          else {
            if (base && base.scheme === 'file') {
              url.host = base.host
              if (!startsWithDrive(points, p) && /^[A-Za-z]:$/.test(base.path[0] || '')) {
                url.path.push(base.path[0])
              }
            }
            state = S.PATH
            p--
          }
          break
        case S.FILE_HOST:
          if (c === undefined || '/\\?#'.includes(c)) {
            p--
            if (!override && driveLetter(buffer)) state = S.PATH
            else if (buffer === '') {
              url.host = ''
              if (override) return url
              state = S.PATH_START
            } else {
              let host = parsedHost(buffer, false)
              if (host === null) return null
              if (host === 'localhost') host = ''
              url.host = host
              if (override) return url
              buffer = ''
              state = S.PATH_START
            }
          } else buffer += c
          break
        case S.PATH_START:
          if (isSpecial()) {
            state = S.PATH
            if (c !== '/' && c !== '\\') p--
          } else if (!override && c === '?') {
            url.query = ''
            state = S.QUERY
          } else if (!override && c === '#') {
            url.fragment = ''
            state = S.FRAGMENT
          } else if (c !== undefined) {
            state = S.PATH
            if (c !== '/') p--
          } else if (override && url.host === null) {
            url.path.push('')
          }
          break
        case S.PATH:
          if (
            c === undefined ||
            c === '/' ||
            (isSpecial() && c === '\\') ||
            (!override && (c === '?' || c === '#'))
          ) {
            const slash = c === '/' || (isSpecial() && c === '\\')
            if (doubleDot(buffer)) {
              shorten(url)
              if (!slash) url.path.push('')
            } else if (singleDot(buffer) && !slash) {
              url.path.push('')
            } else if (!singleDot(buffer)) {
              if (url.scheme === 'file' && url.path.length === 0 && driveLetter(buffer)) {
                buffer = buffer[0] + ':'
              }
              url.path.push(buffer)
            }
            buffer = ''
            if (c === '?') {
              url.query = ''
              state = S.QUERY
            }
            if (c === '#') {
              url.fragment = ''
              state = S.FRAGMENT
            }
          } else buffer += encoded(c, PATH_SET)
          break
        case S.OPAQUE_PATH:
          if (c === '?') {
            url.query = ''
            state = S.QUERY
          } else if (c === '#') {
            url.fragment = ''
            state = S.FRAGMENT
          } else if (c !== undefined) url.path += encoded(c, C0_SET)
          break
        case S.QUERY:
          if ((!override && c === '#') || c === undefined) {
            url.query += encoded(buffer, isSpecial() ? SPECIAL_QUERY_SET : QUERY_SET)
            buffer = ''
            if (c === '#') {
              url.fragment = ''
              state = S.FRAGMENT
            }
          } else buffer += c
          break
        case S.FRAGMENT:
          if (c !== undefined) url.fragment += encoded(c, FRAGMENT_SET)
          break
      }
      if (p >= points.length) return url
    }
  }
  const pathText = (url) =>
    typeof url.path === 'string' ? url.path : url.path.map((s) => '/' + s).join('')
  function serialized(url, noFragment) {
    let out = url.scheme + ':'
    if (url.host !== null) {
      out += '//'
      if (url.username !== '' || url.password !== '') {
        out += url.username + (url.password !== '' ? ':' + url.password : '') + '@'
      }
      out += url.host + (url.port !== null ? ':' + url.port : '')
    } else if (typeof url.path !== 'string' && url.path.length > 1 && url.path[0] === '') {
      out += '/.'
    }
    out += pathText(url)
    if (url.query !== null) out += '?' + url.query
    if (!noFragment && url.fragment !== null) out += '#' + url.fragment
    return out
  }
  function originOf(url) {
    if (url.scheme === 'blob') {
      const inner = typeof url.path === 'string' ? parseURL(url.path) : null
      return inner !== null && (inner.scheme === 'http' || inner.scheme === 'https')
        ? originOf(inner)
        : 'null'
    }
    if (!special(url.scheme) || url.scheme === 'file') return 'null'
    return url.scheme + '://' + url.host + (url.port !== null ? ':' + url.port : '')
  }
  function invalidURL(input, base) {
    const e = new TypeError('Invalid URL')
    e.code = 'ERR_INVALID_URL'
    e.input = input
    if (base !== undefined) e.base = base
    return raise(e)
  }
  function formParsed(text) {
    const out = []
    for (const part of text.split('&')) {
      if (part === '') continue
      const at = part.indexOf('=')
      const name = at < 0 ? part : part.slice(0, at)
      const value = at < 0 ? '' : part.slice(at + 1)
      out.push([decodedText(name.replace(/\+/g, ' ')), decodedText(value.replace(/\+/g, ' '))])
    }
    return out
  }
  const formText = (list) =>
    list.map(([k, v]) => encoded(k, FORM_SET, true) + '=' + encoded(v, FORM_SET, true)).join('&')
  const usv = (s) => String(s).replace(LONE, '�')
  const RECORD = Symbol('record')
  const PAIRS = Symbol('pairs')
  const LINKED_URL = Symbol('url')
  const PARAMS = Symbol('params')
  const hidden = (target, key, value) =>
    Object.defineProperty(target, key, { value, writable: true, configurable: true })
  // An iterator over a URLSearchParams that reads its list at each step,
  // the next pair whatever the list became meanwhile, even once done.
  const WALK = Symbol('walk')
  const PARAMS_ITERATOR = Object.create(
    Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())),
  )
  Object.defineProperties(PARAMS_ITERATOR, {
    next: {
      value() {
        const state = this[WALK]
        const list = state.params[PAIRS]
        if (state.at >= list.length) return { value: undefined, done: true }
        return { value: state.pick(list[state.at++]), done: false }
      },
      writable: true,
      configurable: true,
    },
    [Symbol.toStringTag]: { value: 'URLSearchParams Iterator', configurable: true },
  })
  const walk = (params, pick) =>
    Object.create(PARAMS_ITERATOR, { [WALK]: { value: { params, pick, at: 0 } } })
  class URLSearchParams {
    constructor(init) {
      hidden(this, PAIRS, [])
      hidden(this, LINKED_URL, null)
      if (init === undefined || init === null) return
      if (typeof init === 'object' || typeof init === 'function') {
        if (typeof init[Symbol.iterator] === 'function') {
          for (const pair of init) {
            const both = Array.from(pair)
            if (both.length !== 2) {
              const e = new TypeError('Each query pair must be an iterable [name, value] tuple')
              e.code = 'ERR_INVALID_TUPLE'
              throw raise(e)
            }
            this[PAIRS].push([usv(both[0]), usv(both[1])])
          }
        } else {
          for (const key of Object.keys(init)) this[PAIRS].push([usv(key), usv(init[key])])
        }
        return
      }
      const text = usv(init)
      this[PAIRS] = formParsed(text.startsWith('?') ? text.slice(1) : text)
    }
    get size() {
      return this[PAIRS].length
    }
    append(name, value) {
      this[PAIRS].push([usv(name), usv(value)])
      this[UPDATE]()
    }
    delete(name, value) {
      const n = usv(name)
      const v = value === undefined ? undefined : usv(value)
      this[PAIRS] = this[PAIRS].filter(([k, x]) => k !== n || (v !== undefined && x !== v))
      this[UPDATE]()
    }
    get(name) {
      const found = this[PAIRS].find(([k]) => k === usv(name))
      return found === undefined ? null : found[1]
    }
    getAll(name) {
      return this[PAIRS].filter(([k]) => k === usv(name)).map(([, v]) => v)
    }
    has(name, value) {
      const n = usv(name)
      const v = value === undefined ? undefined : usv(value)
      return this[PAIRS].some(([k, x]) => k === n && (v === undefined || x === v))
    }
    set(name, value) {
      const n = usv(name)
      const at = this[PAIRS].findIndex(([k]) => k === n)
      if (at < 0) this[PAIRS].push([n, usv(value)])
      else {
        this[PAIRS][at] = [n, usv(value)]
        this[PAIRS] = this[PAIRS].filter(([k], i) => i <= at || k !== n)
      }
      this[UPDATE]()
    }
    // By name in UTF-16 code units, as string comparison orders them,
    // pairs of one name keeping their order.
    sort() {
      this[PAIRS] = this[PAIRS]
        .map((pair, i) => [pair, i])
        .sort(([[a], i], [[b], j]) => (a < b ? -1 : a > b ? 1 : i - j))
        .map(([pair]) => pair)
      this[UPDATE]()
    }
    // The list as it stands at each step, so a pair added or removed
    // meanwhile counts, as node's walk of it does.
    forEach(fn, self) {
      if (typeof fn !== 'function') throw argType('"callback" argument', 'of type function', fn)
      for (let i = 0; i < this[PAIRS].length; i++) {
        const [k, v] = this[PAIRS][i]
        fn.call(self, v, k, this)
      }
    }
    keys() {
      return walk(this, ([k]) => k)
    }
    values() {
      return walk(this, ([, v]) => v)
    }
    entries() {
      return walk(this, ([k, v]) => [k, v])
    }
    [Symbol.iterator]() {
      return this.entries()
    }
    toString() {
      return formText(this[PAIRS])
    }
  }
  const UPDATE = Symbol('update')
  URLSearchParams.prototype[UPDATE] = function () {
    const owner = this[LINKED_URL]
    if (owner === null) return
    const text = formText(this[PAIRS])
    owner[RECORD].query = text === '' ? null : text
  }
  Object.defineProperty(URLSearchParams.prototype, Symbol.toStringTag, {
    value: 'URLSearchParams',
    configurable: true,
  })
  const noCredentials = (url) => url.host === null || url.host === '' || url.scheme === 'file'
  class URL {
    constructor(input, base) {
      if (arguments.length === 0) {
        const e = new TypeError('The "url" argument must be specified')
        e.code = 'ERR_MISSING_ARGS'
        throw raise(e)
      }
      const text = usv(input)
      let parent
      if (base !== undefined) {
        parent = parseURL(usv(base))
        if (parent === null) throw invalidURL(text, String(base))
      }
      const record = parseURL(text, parent)
      if (record === null) throw invalidURL(text, base === undefined ? undefined : String(base))
      hidden(this, RECORD, record)
      const params = new URLSearchParams()
      params[PAIRS] = formParsed(record.query || '')
      params[LINKED_URL] = this
      hidden(this, PARAMS, params)
    }
    static canParse(input, base) {
      try {
        new URL(input, base)
        return true
      } catch {
        return false
      }
    }
    static parse(input, base) {
      try {
        return new URL(input, base)
      } catch {
        return null
      }
    }
    get href() {
      return serialized(this[RECORD])
    }
    set href(value) {
      const record = parseURL(usv(value))
      if (record === null) throw invalidURL(usv(value))
      this[RECORD] = record
      this[PARAMS][PAIRS] = formParsed(record.query || '')
    }
    get origin() {
      return originOf(this[RECORD])
    }
    get protocol() {
      return this[RECORD].scheme + ':'
    }
    set protocol(value) {
      const text = usv(value)
      parseURL(text + ':', undefined, this[RECORD], S.SCHEME_START)
    }
    get username() {
      return this[RECORD].username
    }
    set username(value) {
      const text = usv(value)
      if (!noCredentials(this[RECORD])) this[RECORD].username = encoded(text, USERINFO_SET)
    }
    get password() {
      return this[RECORD].password
    }
    set password(value) {
      const text = usv(value)
      if (!noCredentials(this[RECORD])) this[RECORD].password = encoded(text, USERINFO_SET)
    }
    get host() {
      const { host, port } = this[RECORD]
      return host === null ? '' : port === null ? host : host + ':' + port
    }
    set host(value) {
      const text = usv(value)
      if (typeof this[RECORD].path !== 'string') parseURL(text, undefined, this[RECORD], S.HOST)
    }
    get hostname() {
      return this[RECORD].host === null ? '' : this[RECORD].host
    }
    set hostname(value) {
      const text = usv(value)
      if (typeof this[RECORD].path !== 'string') {
        parseURL(text, undefined, this[RECORD], S.HOSTNAME)
      }
    }
    get port() {
      return this[RECORD].port === null ? '' : String(this[RECORD].port)
    }
    set port(value) {
      const text = usv(value)
      const record = this[RECORD]
      if (noCredentials(record)) return
      if (text === '') record.port = null
      else parseURL(text, undefined, record, S.PORT)
    }
    get pathname() {
      return pathText(this[RECORD])
    }
    set pathname(value) {
      const text = usv(value)
      const record = this[RECORD]
      if (typeof record.path === 'string') return
      record.path = []
      parseURL(text, undefined, record, S.PATH_START)
    }
    get search() {
      const query = this[RECORD].query
      return query === null || query === '' ? '' : '?' + query
    }
    set search(value) {
      const record = this[RECORD]
      const text = usv(value)
      if (text === '') {
        record.query = null
        this[PARAMS][PAIRS] = []
        return
      }
      const input = text.startsWith('?') ? text.slice(1) : text
      record.query = ''
      parseURL(input, undefined, record, S.QUERY)
      this[PARAMS][PAIRS] = formParsed(record.query)
    }
    get searchParams() {
      return this[PARAMS]
    }
    get hash() {
      const fragment = this[RECORD].fragment
      return fragment === null || fragment === '' ? '' : '#' + fragment
    }
    set hash(value) {
      const record = this[RECORD]
      const text = usv(value)
      if (text === '') {
        record.fragment = null
        return
      }
      record.fragment = ''
      parseURL(text.startsWith('#') ? text.slice(1) : text, undefined, record, S.FRAGMENT)
    }
    toString() {
      return this.href
    }
    toJSON() {
      return this.href
    }
  }
  Object.defineProperty(URL.prototype, Symbol.toStringTag, { value: 'URL', configurable: true })
  // The fields node's util.inspect shows of a URL, in its order.
  const URL_FIELDS = [
    'href',
    'origin',
    'protocol',
    'username',
    'password',
    'host',
    'hostname',
    'port',
    'pathname',
    'search',
    'searchParams',
    'hash',
  ]
  function fileURLToPath(path) {
    let url = path
    if (typeof path === 'string') url = new URL(path)
    else if (!(path instanceof URL)) {
      throw argType('"path" argument', 'of type string or an instance of URL', path)
    }
    if (url.protocol !== 'file:') {
      const e = new TypeError('The URL must be of scheme file')
      e.code = 'ERR_INVALID_URL_SCHEME'
      throw raise(e)
    }
    if (url.hostname !== '') {
      const e = new TypeError('File URL host must be "localhost" or empty on linux')
      e.code = 'ERR_INVALID_FILE_URL_HOST'
      throw raise(e)
    }
    const pathname = url.pathname
    if (/%2f/i.test(pathname)) {
      const e = new TypeError('File URL path must not include encoded / characters')
      e.code = 'ERR_INVALID_FILE_URL_PATH'
      throw raise(e)
    }
    return decodeURIComponent(pathname)
  }
  function pathToFileURL(path) {
    let resolved = posix.resolve(String(path))
    if (String(path).endsWith('/') && !resolved.endsWith('/')) resolved += '/'
    const url = new URL('file://')
    url.pathname = resolved
      .replace(/%/g, '%25')
      .replace(/\\/g, '%5C')
      .replace(/\n/g, '%0A')
      .replace(/\r/g, '%0D')
      .replace(/\t/g, '%09')
    return url
  }
  const urlModule = { URL, URLSearchParams, fileURLToPath, pathToFileURL }

  // cpSync's parts. Its errors are plain errors with node's code, but for
  // a target already there, which node raises as a SystemError.
  function cpFailure(code, message) {
    const e = new Error(message)
    e.code = code
    return raise(e)
  }
  // A path's stat for a copy, its link followed only under dereference;
  // null for a dest that is not there yet.
  function copyStat(file, o, maybe = false) {
    const [st, errno] = (o.dereference ? os.stat : lstat)(file)
    if (errno === 0) return st
    if (maybe && errno === 44) return null
    throw failure(errno, o.dereference ? 'stat' : 'lstat', file)
  }
  function copyMismatch(from, to, st, there) {
    if (there === null) return
    const dir = kind(st.mode) === os.S_IFDIR
    const thereDir = kind(there.mode) === os.S_IFDIR
    if (dir && !thereDir) {
      throw cpFailure(
        'ERR_FS_CP_DIR_TO_NON_DIR',
        'Cannot overwrite non-directory ' + to + ' with directory ' + from,
      )
    }
    if (!dir && thereDir) {
      throw cpFailure(
        'ERR_FS_CP_NON_DIR_TO_DIR',
        'Cannot overwrite directory ' + to + ' with non-directory ' + from,
      )
    }
  }
  // A source node refuses to copy whatever the target: a FIFO, which has
  // no end to read to, and a socket.
  function copyRefused(st, to) {
    const type = kind(st.mode)
    if (type === os.S_IFIFO)
      throw cpFailure('ERR_FS_CP_FIFO_PIPE', 'Cannot copy a FIFO pipe: ' + to)
    if (type === os.S_IFSOCK)
      throw cpFailure('ERR_FS_CP_SOCKET', 'Cannot copy a socket file: ' + to)
  }
  // One file's copy. A target already there goes first, as node unlinks
  // it, so a link at dest is replaced rather than written through. A name
  // the stat finds nothing at may still be a link that leads nowhere,
  // which the WASI build's stat cannot tell from no name, so it goes too,
  // unless the copy made its directory (fresh) and nothing can be there.
  function copyFile(from, to, st, there, o, fresh) {
    copyRefused(st, to)
    if (there !== null && o.force === false) {
      if (!o.errorOnExist) return
      const e = new Error(
        'Target already exists: cp returned EEXIST (' + to + ' already exists) ' + to,
      )
      e.name = 'SystemError'
      e.code = 'ERR_FS_CP_EEXIST'
      e.info = {
        message: to + ' already exists',
        path: to,
        syscall: 'cp',
        errno: 17,
        code: 'EEXIST',
      }
      e.errno = 17
      e.syscall = 'cp'
      e.path = to
      throw raise(e)
    }
    // The removal of a name the stat found nothing at is not checked: a
    // refusal (a read-only mount, a policy that allows no removal) comes
    // before the name is looked up, so it says nothing of a link being
    // there, and the write after it is judged on its own.
    if (there !== null) fs.unlinkSync(to)
    else if (!fresh) os.remove(to)
    write(to, copiedBytes(from), null, 'w')
    if (o.preserveTimestamps) check(os.utimes(to, st.atime, st.mtime), 'utime', to)
  }
  // The copy of one source and what lies under it, depth first in
  // listing order off a stack of its own, so no depth runs out of room.
  // Each filter question is yielded and its answer sent back, so cpSync
  // answers them as they come and cp waits on each.
  function* copyInto(from, to, st, there, o) {
    const work = [[from, to, st, there, false]]
    while (work.length > 0) {
      const [src, dst, known, knownThere, fresh] = work.pop()
      let sub = known
      let subThere = knownThere
      if (sub === null) {
        if (o.filter && !(yield [src, dst])) continue
        sub = copyStat(src, o)
        subThere = copyStat(dst, o, true)
        copySame(sub, subThere, dst)
        copyMismatch(src, dst, sub, subThere)
      }
      if (kind(sub.mode) !== os.S_IFDIR) {
        copyFile(src, dst, sub, subThere, o, fresh)
        continue
      }
      if (subThere === null) check(os.mkdir(dst, sub.mode & 0o777), 'mkdir', dst)
      const names = listNames(src, src, 'opendir')
      for (let i = names.length - 1; i >= 0; i--) {
        work.push([
          posix.join(src, names[i]),
          posix.join(dst, names[i]),
          null,
          null,
          subThere === null,
        ])
      }
    }
  }
  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
  // A source and target that are one file, which node refuses at every
  // entry, before a target is unlinked.
  function copySame(st, there, to) {
    if (there !== null && sameFile(st, there)) {
      throw cpFailure('ERR_FS_CP_EINVAL', 'src and dest cannot be the same ' + to)
    }
  }
  // Whether dest lies inside the directory src: under its path, or under
  // a link into it. The nearest directory above dest that is there,
  // walked up by '..' as the files resolve it, reaches src then.
  function insideSource(from, to, st) {
    if ((posix.resolve(to) + '/').startsWith(posix.resolve(from) + '/')) return true
    let at = posix.dirname(posix.resolve(to))
    let [here, errno] = os.stat(at)
    while (errno !== 0 && at !== '/') {
      at = posix.dirname(at)
      ;[here, errno] = os.stat(at)
    }
    while (errno === 0) {
      if (sameFile(here, st)) return true
      at += '/..'
      const [above, aboveErrno] = os.stat(at)
      if (aboveErrno !== 0 || sameFile(above, here)) return false
      here = above
    }
    return false
  }
  function cpOptions(options) {
    if (options !== undefined && (options === null || typeof options !== 'object')) {
      throw argType('"options" argument', 'of type object', options)
    }
    const o = options || {}
    if (o.filter !== undefined && typeof o.filter !== 'function') {
      throw argType('"options.filter" property', 'of type function', o.filter)
    }
    return o
  }
  // cp as node's: the filter first, then the checks node makes of the two
  // paths, then a copy that merges into what dest holds.
  function* copyPlan(src, dest, o) {
    const from = String(src)
    const to = String(dest)
    if (o.filter && !(yield [from, to])) return
    const st = copyStat(from, o)
    const there = copyStat(to, o, true)
    copySame(st, there, to)
    const slashed = from.endsWith('/') ? from : from + '/'
    if (kind(st.mode) === os.S_IFDIR && !o.recursive) {
      throw cpFailure(
        'ERR_FS_EISDIR',
        'Recursive option not enabled, cannot copy a directory: ' + slashed,
      )
    }
    copyMismatch(from, to, st, there)
    if (kind(st.mode) === os.S_IFDIR && insideSource(from, to, st)) {
      throw cpFailure(
        'ERR_FS_CP_EINVAL',
        'Cannot copy ' + slashed + ' to a subdirectory of self ' + to,
      )
    }
    fs.mkdirSync(posix.dirname(posix.resolve(to)), { recursive: true })
    yield* copyInto(from, to, st, there, o)
  }
  // cpSync takes a filter's answer as it is, but a promise, which node
  // refuses there.
  function cpSync(src, dest, options) {
    const o = cpOptions(options)
    const plan = copyPlan(src, dest, o)
    for (let step = plan.next(); !step.done;) {
      const keep = o.filter(...step.value)
      if (keep instanceof Promise) {
        const e = new TypeError(
          'Expected boolean to be returned from the "filter" function but got ' +
            received(keep) +
            '.',
        )
        e.code = 'ERR_INVALID_RETURN_VALUE'
        throw raise(e)
      }
      step = plan.next(keep)
    }
  }
  // cp checks its options at once and waits on each filter answer.
  function cp(src, dest, options) {
    const o = cpOptions(options)
    const plan = copyPlan(src, dest, o)
    return (async () => {
      for (let step = plan.next(); !step.done;) step = plan.next(await o.filter(...step.value))
    })()
  }

  return {
    machine,
    StringDecoder,
    structuredClone,
    crypto,
    getRandomValues,
    randomUUID,
    URL,
    URLSearchParams,
    urlModule,
    URL_FIELDS,
    cpSync,
    cp,
  }
})
