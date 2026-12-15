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

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const RULE = '-'.repeat(72)
const LICENSE_FILE = /^(licen[sc]e|copying|notice)(\.|-|$)/i

// The terms of a license a package names without shipping its text, each with
// the holder its package.json names as the author.
const NAMED = {
  MIT: (holder) =>
    [
      `Copyright (c) ${holder}`,
      '',
      'Permission is hereby granted, free of charge, to any person obtaining a copy',
      'of this software and associated documentation files (the "Software"), to deal',
      'in the Software without restriction, including without limitation the rights',
      'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
      'copies of the Software, and to permit persons to whom the Software is',
      'furnished to do so, subject to the following conditions:',
      '',
      'The above copyright notice and this permission notice shall be included in all',
      'copies or substantial portions of the Software.',
      '',
      'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
      'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
      'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
      'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
      'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
      'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
      'SOFTWARE.',
    ].join('\n'),
  ISC: (holder) =>
    [
      `Copyright (c) ${holder}`,
      '',
      'Permission to use, copy, modify, and/or distribute this software for any',
      'purpose with or without fee is hereby granted, provided that the above',
      'copyright notice and this permission notice appear in all copies.',
      '',
      'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH',
      'REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY',
      'AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,',
      'INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM',
      'LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR',
      'OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR',
      'PERFORMANCE OF THIS SOFTWARE.',
    ].join('\n'),
}

// A license file's text with Unix line ends and no space at the end of a
// line, which is how this repository keeps every text file.
function plain(text) {
  return text
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim()
}

// A package's author as its package.json names one, as the author wrote it
// but for the address in "Name <address> (more)", which is cut out.
function holderOf(read) {
  const author = typeof read.author === 'string' ? read.author : read.author?.name
  if (typeof author !== 'string') return null
  const from = author.indexOf('<')
  const to = author.indexOf('>', from)
  const name =
    from === -1 || to === -1 ? author : `${author.slice(0, from).trimEnd()}${author.slice(to + 1)}`
  return name.trim() === '' ? null : name.trim()
}

// The folder of the package a bundled file belongs to: the nearest one above
// it that holds a package.json with a name.
function packageOf(file) {
  let at = dirname(file)
  while (at !== dirname(at)) {
    const manifest = join(at, 'package.json')
    if (existsSync(manifest)) {
      const read = JSON.parse(readFileSync(manifest, 'utf8'))
      if (typeof read.name === 'string' && typeof read.version === 'string') return { at, read }
    }
    at = dirname(at)
  }
  throw new Error(`no package holds ${file}`)
}

/**
 * The notices of every package the bundle holds code of: its name, version
 * and license, then the license and notice files it came with. A package
 * that came with none is given the terms of the license it names, MIT or
 * ISC, under its author's name; any other fails the build, since its terms
 * cannot be shipped.
 *
 * @param {string} root the package folder the metafile's paths start from.
 * @param {import('esbuild').Metafile} metafile what the bundle was made of.
 * @returns {string} the THIRD_PARTY_NOTICES text.
 */
export function notices(root, metafile) {
  const held = new Map()
  for (const input of Object.keys(metafile.inputs)) {
    if (!input.includes('node_modules/')) continue
    const { at, read } = packageOf(resolve(root, input))
    held.set(`${read.name}@${read.version}`, { at, read })
  }
  const sections = []
  for (const key of [...held.keys()].sort()) {
    const { at, read } = held.get(key)
    const files = readdirSync(at)
      .filter((name) => LICENSE_FILE.test(name))
      .sort()
    const license = typeof read.license === 'string' ? read.license : 'see below'
    const texts = files.map((name) => plain(readFileSync(join(at, name), 'utf8')))
    if (texts.length === 0) {
      const holder = holderOf(read)
      const terms = NAMED[license]
      if (terms === undefined || holder === null) {
        throw new Error(`${key} came with no license file in ${at}`)
      }
      texts.push(terms(holder))
    }
    sections.push([`${read.name} ${read.version} (${license})`, '', ...texts].join('\n'))
  }
  return [
    'Third-party notices for @struktoai/simworld and the simworld wheel.',
    '',
    'The server both ship is one bundle that includes code of the packages',
    'each section below names, under the license and notices the package came',
    'with. scripts/build.mjs writes this file from what the bundle holds.',
    '',
    ...sections.flatMap((section) => [RULE, '', section, '']),
  ].join('\n')
}
