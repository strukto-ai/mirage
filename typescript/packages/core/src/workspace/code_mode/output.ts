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

const MAX_BYTES = 1024 * 1024
const DEFAULT_TOKENS = 10_000

/** Drain even when the model is away. Retain a bounded UTF-8 prefix. */
export class CellOutput {
  private data = new Uint8Array()
  size = 0
  private retained = 0
  private trailingBytes = 0
  private readonly decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  readonly warnings: string[] = []

  append(data: Uint8Array): void {
    const position = this.size
    this.size += data.length
    if (position >= MAX_BYTES || this.retained !== position) return
    const length = Math.min(MAX_BYTES, this.size)
    if (this.data.length < length) {
      const grown = new Uint8Array(Math.max(length, Math.min(MAX_BYTES, this.data.length * 2), 128))
      grown.set(this.data)
      this.data = grown
    }
    this.data.set(data.subarray(0, length - position), position)
    this.retained = length
  }

  take(maxTokens: number | undefined, final: boolean, boundary?: number): string {
    const end = Math.min(this.size, boundary ?? this.size)
    const length = Math.min(end, this.retained, (maxTokens ?? DEFAULT_TOKENS) * 4)
    let lost = end - length
    const data = this.data.subarray(0, length)
    let text = this.decoder.decode(data, { stream: !final || lost > 0 })
    this.data = this.data.slice(end, this.retained)
    this.retained = this.data.length
    this.size -= end
    // TextDecoder only reveals an incomplete character on flush. Its lead
    // byte may have arrived in an earlier observation.
    if (!final || lost > 0) {
      let start = length - 1
      while (start >= 0 && ((data[start] ?? 0) & 0xc0) === 0x80) start--
      this.trailingBytes = start < 0 ? this.trailingBytes + length : length - start
    }
    if (lost > 0) {
      if (this.decoder.decode() !== '') lost += this.trailingBytes
      this.trailingBytes = 0
      text += `\n[Code Mode output truncated, ${String(lost)} bytes omitted]\n`
    }
    for (const warning of this.warnings) {
      if (!text.includes(warning))
        text += (text && !text.endsWith('\n') ? '\n' : '') + warning + '\n'
    }
    this.warnings.length = 0
    return text
  }
}
