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
import { CommandSpec, Argument } from '../types.ts'
import { PATH2_OPERAND, PATHS_OPERAND, TEXT_OPERAND, TEXTS_OPERAND } from '../constants.ts'

const HEXDUMP_ARGUMENTS: readonly Argument[] = [
  new Argument(['-b', '--one-byte-octal'], { action: 'store_true' }),
  new Argument(['-X', '--one-byte-hex'], { action: 'store_true' }),
  new Argument(['-c', '--one-byte-char'], { action: 'store_true' }),
  new Argument(['-C', '--canonical'], { action: 'store_true' }),
  new Argument(['-d', '--two-bytes-decimal'], { action: 'store_true' }),
  new Argument(['-o', '--two-bytes-octal'], { action: 'store_true' }),
  new Argument(['-x', '--two-bytes-hex'], { action: 'store_true' }),
  new Argument(['-L', '--color'], { nargs: '?', attachedOnly: true }),
  new Argument(['-e', '--format'], { action: 'append' }),
  new Argument(['-f', '--format-file'], { type: 'path', action: 'append' }),
  new Argument(['-n', '--length']),
  new Argument(['-s', '--skip']),
  new Argument(['-v', '--no-squeezing'], { action: 'store_true' }),
  PATHS_OPERAND,
]

export const SPECS: Record<string, CommandSpec> = {
  cat: new CommandSpec({
    arguments: [
      new Argument(['-b', '--number-nonblank'], { action: 'store_true' }),
      new Argument(['-n', '--number'], { action: 'store_true' }),
      new Argument(['-s', '--squeeze-blank'], { action: 'store_true' }),
      new Argument(['-v', '--show-nonprinting'], { action: 'store_true' }),
      new Argument(['-E', '--show-ends'], { action: 'store_true' }),
      new Argument('-e', { action: 'store_true' }),
      new Argument('-t', { action: 'store_true' }),
      new Argument(['-T', '--show-tabs'], { action: 'store_true' }),
      new Argument(['-A', '--show-all'], { action: 'store_true' }),
      new Argument('-u', { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  column: new CommandSpec({
    arguments: [
      new Argument(['-t', '--table'], { action: 'store_true' }),
      new Argument(['-s', '--separator']),
      new Argument(['-o', '--output-separator']),
      new Argument(['-c', '--output-width']),
      new Argument(['-x', '--fillrows'], { action: 'store_true' }),
      new Argument(['-J', '--json'], { action: 'store_true' }),
      new Argument(['-n', '--table-name']),
      new Argument(['-N', '--table-columns']),
      new Argument(['-C', '--table-column'], { action: 'append' }),
      new Argument(['-O', '--table-order']),
      new Argument(['-l', '--table-columns-limit']),
      new Argument(['-R', '--table-right']),
      new Argument(['-H', '--table-hide']),
      new Argument(['-T', '--table-truncate']),
      new Argument(['-W', '--table-wrap']),
      new Argument(['-E', '--table-noextreme']),
      new Argument(['-d', '--table-noheadings'], { action: 'store_true' }),
      new Argument(['-m', '--table-maxout'], { action: 'store_true' }),
      new Argument(['-e', '--table-header-repeat'], { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  expand: new CommandSpec({
    arguments: [
      new Argument(['-t', '--tabs'], { action: 'append' }),
      new Argument(['-i', '--initial'], { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  fmt: new CommandSpec({
    arguments: [
      new Argument(['-w', '--width']),
      new Argument(['-g', '--goal']),
      new Argument(['-c', '--crown-margin'], { action: 'store_true' }),
      new Argument(['-p', '--prefix']),
      new Argument(['-s', '--split-only'], { action: 'store_true' }),
      new Argument(['-t', '--tagged-paragraph'], { action: 'store_true' }),
      new Argument(['-u', '--uniform-spacing'], { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  fold: new CommandSpec({
    arguments: [
      new Argument(['-w', '--width']),
      new Argument(['-s', '--spaces'], { action: 'store_true' }),
      new Argument(['-b', '--bytes'], { action: 'store_true' }),
      new Argument(['-c', '--characters'], { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  head: new CommandSpec({
    arguments: [
      new Argument(['-n', '--lines'], { numericShorthand: true }),
      new Argument(['-c', '--bytes']),
      new Argument(['-q', '--quiet'], { action: 'store_true' }),
      new Argument('--silent', { action: 'store_true' }),
      new Argument(['-v', '--verbose'], { action: 'store_true' }),
      new Argument(['-z', '--zero-terminated'], { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  look: new CommandSpec({
    arguments: [
      new Argument(['-f', '--ignore-case'], { action: 'store_true' }),
      new Argument(['-d', '--alphanum'], { action: 'store_true' }),
      new Argument(['-t', '--terminate']),
      TEXT_OPERAND,
      PATH2_OPERAND,
    ],
  }),
  nl: new CommandSpec({
    arguments: [
      new Argument(['-b', '--body-numbering'], { action: 'append' }),
      new Argument(['-v', '--starting-line-number'], { action: 'append' }),
      new Argument(['-f', '--footer-numbering'], { action: 'append' }),
      new Argument(['-h', '--header-numbering'], { action: 'append' }),
      new Argument(['-l', '--join-blank-lines'], { action: 'append' }),
      new Argument(['-p', '--no-renumber'], { action: 'store_true' }),
      new Argument(['-s', '--number-separator']),
      new Argument(['-d', '--section-delimiter']),
      new Argument(['-i', '--line-increment'], { action: 'append' }),
      new Argument(['-w', '--number-width'], { action: 'append' }),
      new Argument(['-n', '--number-format'], { action: 'append' }),
      PATHS_OPERAND,
    ],
  }),
  // GNU names the option as typed when it refuses its value (`invalid -j
  // argument`, `invalid --skip-bytes argument`), so each spelling of one is
  // its own entry. Each traditional letter adds a type.
  od: new CommandSpec({
    arguments: [
      new Argument(['-A', '--address-radix']),
      new Argument('-j'),
      new Argument('--skip-bytes'),
      new Argument('-N'),
      new Argument('--read-bytes'),
      new Argument('-S'),
      new Argument('--strings', { nargs: '?', attachedOnly: true }),
      new Argument(['-t', '--format'], { action: 'append' }),
      new Argument(['-v', '--output-duplicates'], { action: 'store_true' }),
      new Argument('-w', { nargs: '?', attachedOnly: true }),
      new Argument('--width', { nargs: '?', attachedOnly: true }),
      new Argument('--endian'),
      new Argument('--traditional', { action: 'store_true' }),
      ...Array.from(
        'abcdfhilosxBDeFHILOX',
        (letter) => new Argument(`-${letter}`, { action: 'store_true' }),
      ),
      PATHS_OPERAND,
    ],
  }),
  // util-linux's hexdump: each display option and format string adds its
  // formats where it stands, so they read in the order typed, and an
  // abbreviated long name is ambiguous in the order listed here. As hd it
  // reads the same options.
  hexdump: new CommandSpec({ arguments: HEXDUMP_ARGUMENTS }),
  hd: new CommandSpec({ arguments: HEXDUMP_ARGUMENTS }),
  rev: new CommandSpec({
    arguments: [new Argument(['-0', '--zero'], { action: 'store_true' }), PATHS_OPERAND],
  }),
  tac: new CommandSpec({
    arguments: [
      new Argument(['-b', '--before'], { action: 'store_true' }),
      new Argument(['-r', '--regex'], { action: 'store_true' }),
      new Argument(['-s', '--separator']),
      PATHS_OPERAND,
    ],
  }),
  tail: new CommandSpec({
    arguments: [
      new Argument(['-n', '--lines'], { numericShorthand: true }),
      new Argument(['-c', '--bytes']),
      new Argument(['-q', '--quiet'], { action: 'store_true' }),
      new Argument('--silent', { action: 'store_true' }),
      new Argument(['-v', '--verbose'], { action: 'store_true' }),
      new Argument(['-z', '--zero-terminated'], { action: 'store_true' }),
      new Argument(['-f', '--follow'], { nargs: '?', attachedOnly: true, shortValue: false }),
      new Argument('-F', { action: 'store_true' }),
      new Argument('--retry', { action: 'store_true' }),
      new Argument(['-s', '--sleep-interval']),
      new Argument('--pid'),
      new Argument('--max-unchanged-stats'),
      PATHS_OPERAND,
    ],
  }),
  unexpand: new CommandSpec({
    arguments: [
      new Argument(['-t', '--tabs'], { action: 'append' }),
      new Argument(['-a', '--all'], { action: 'store_true' }),
      new Argument('--first-only', { action: 'store_true' }),
      PATHS_OPERAND,
    ],
  }),
  colrm: new CommandSpec({
    description: 'Remove columns from a file read on standard input.',
    arguments: [TEXTS_OPERAND],
  }),
}
