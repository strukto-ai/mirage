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

import { PathSpec } from '../../../types.ts'
import { describe, expect, it } from 'vitest'
import { materialize } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { GENERAL_BC } from './bc/index.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

async function runBc(
  stdin: string,
  flags: Record<string, string | boolean | number | string[]> = {},
  env?: Record<string, string>,
): Promise<{ out: string; err: string; exitCode: number }> {
  const cmd = GENERAL_BC[0]
  if (cmd === undefined) throw new Error('bc not registered')
  const result = await cmd.fn(new RAMVFS().accessor, [], [], {
    stdin: ENC.encode(stdin),
    flags,
    cwd: PathSpec.fromStrPath('/'),
    ...(env === undefined ? {} : { env }),
  })
  if (result === null) throw new Error('bc returned no result')
  const [out, ioResult] = result
  const buf = await materialize(out)
  return { out: DEC.decode(buf), err: await ioResult.stderrStr(), exitCode: ioResult.exitCode }
}

async function expectBc(
  input: string,
  out: string,
  err = '',
  flags: Parameters<typeof runBc>[1] = {},
): Promise<void> {
  expect(await runBc(input, flags), input).toEqual({ out, err, exitCode: 0 })
}

// 2^300 is 91 digits: GNU prints 68 of them, a backslash, then the
// other 23.
const POWER_300 =
  '20370359763344860862684456884093781610514683936659362506361404493543' +
  '\\\n' +
  '81299763336706183397376\n'
const UNFOLDED_300 = POWER_300.replace('\\\n', '')

describe('bc', () => {
  it.each([
    ['simple addition', '2+3\n', '5\n'],
    ['multiple lines', '1+1\n2*3\n', '2\n6\n'],
    ['operator precedence', '2+3*4\n', '14\n'],
    ['parentheses', '(2+3)*4\n', '20\n'],
    ['exponentiation with ^', '2^10\n', '1024\n'],
  ] as const)('%s', async (_name, input, out) => {
    await expectBc(input, out)
  })

  it('^ is exact where float64 is exact', async () => {
    const want: [string, string][] = [
      ['2^31', '2147483648'],
      ['2^62', '4611686018427387904'],
      ['10^22', '10000000000000000000000'],
      ['3^5', '243'],
    ]
    for (const [line, out] of want) {
      await expectBc(line + '\n', out + '\n')
    }
  })

  it('^ of a fractional base agrees between the hosts', async () => {
    await expectBc('7.8041^15\n', '24257295885134.4544\n')
    await expectBc('9.87^15\n', '821783259531709.90\n')
  })

  // Measured: a non-negative exponent gives the result
  // `min(scale(base)*exponent, max(scale, scale(base)))` fractional
  // digits, so the global scale does not truncate a power down to it,
  // while a negative exponent adopts the global scale outright.
  it('^ scale rules are GNUs', async () => {
    const want: [string, string][] = [
      ['scale=0; 1.1^3', '1.3'],
      ['scale=0; 2.5^2', '6.2'],
      ['scale=0; (-1.5)^3', '-3.3'],
      ['scale=7; 1.05^3', '1.157625'],
      ['scale=0; 0.1^3', '0'],
      ['scale=3; 0.1^3', '.001'],
      ['2^-3', '0'],
      ['scale=3; 2^-3', '.125'],
      ['scale=3; 1.5^-2', '.444'],
      ['2^0', '1'],
      ['0^0', '1'],
    ]
    for (const [line, out] of want) {
      await expectBc(line + '\n', out + '\n')
    }
  })

  // GNU truncates the exponent toward zero and warns whenever the value
  // it truncated carried a scale at all -- `2^1.0` warns although its
  // value is whole -- so the test is the operand's scale, not its
  // fraction. `3/2` is 1 at scale 0, an exponent with no scale.
  it('a non-integer exponent is truncated with a warning', async () => {
    await expectBc(
      '2^1.5\n',
      '2\n',
      'Runtime warning (func=(main), adr=3): non-zero scale in exponent\n',
    )
    await expectBc(
      '2^1.0\n',
      '2\n',
      'Runtime warning (func=(main), adr=3): non-zero scale in exponent\n',
    )
    await expectBc('2^(3/2)\n', '2\n')
    await expectBc(
      '2^2.5^2\n',
      '64\n',
      'Runtime warning (func=(main), adr=3): non-zero scale in exponent\n',
    )
  })

  // GNU words this one in lowercase where `1/0` is capitalised: the two
  // are raised from different places in its source. The exponent
  // warning is reported before the refusal.
  it('zero to a negative power is a lowercase divide by zero', async () => {
    await expectBc('0^-1\n', '', 'Runtime error (func=(main), adr=3): divide by zero\n')
    await expectBc(
      '0^-1.5\n',
      '',
      'Runtime warning (func=(main), adr=3): non-zero scale in exponent\n' +
        'Runtime error (func=(main), adr=3): divide by zero\n',
    )
  })

  it('the hundredth digit is truncated, not rounded', async () => {
    // GNU's own 100 digits, measured, with the backslash it folds the
    // line at after 68 characters of value.
    const head = '3944304526105059027058642826413931148'
    const tail = '366032175545115023851394653320312'
    await expectBc('scale=100; 2^-101\n', '.' + '0'.repeat(30) + head + '\\\n' + tail + '\n')
  })

  // GNU's `bc_sqrt` short-circuits an argument of exactly one to its own
  // canonical one, which carries no scale. The rule is narrower than "a
  // perfect square" and narrower than "an exact result": every other
  // exact root is padded to the result scale, and so is the math
  // library's own one. Every expectation measured on bc 1.07.1.
  it('sqrt of one is a bare one at every scale', async () => {
    const want: [string, string][] = [
      ['scale=100; sqrt(1)', '1'],
      ['scale=5; sqrt(1)', '1'],
      ['scale=0; sqrt(1)', '1'],
      // It compares the value, not the digits written.
      ['scale=5; sqrt(1.00)', '1'],
      ['scale=5; sqrt(3/3)', '1'],
      ['scale=5; sqrt(0.5*2)', '1'],
      // Every other exact root still pads, which is the narrowness.
      ['scale=5; sqrt(4)', '2.00000'],
      ['scale=5; sqrt(9)', '3.00000'],
      ['scale=5; sqrt(0.25)', '.50000'],
      ['scale=5; sqrt(1.44)', '1.20000'],
      // A hair off one is not one.
      ['scale=5; sqrt(1.0000001)', '1.0000000'],
    ]
    for (const [line, out] of want) {
      await expectBc(line + '\n', out + '\n')
    }
    // A one the math library produced still pads, so it is `sqrt`'s
    // rule and not a rule about the value one.
    expect((await runBc('scale=5; c(0)\n', { mathlib: true })).out).toBe('1.00000\n')
  })

  // The short-circuit gives the result a real scale of 0, which is
  // observable through `scale()`, through `length()`, and through a
  // division that adopts the global scale instead. A bare `length` or
  // `scale` is untouched by it.
  it('sqrt of one carries scale zero, not just a short rendering', async () => {
    const want: [string, string][] = [
      ['scale=5; scale(sqrt(1))', '0'],
      ['scale=5; length(sqrt(1))', '1'],
      ['scale=5; sqrt(1)/1', '1.00000'],
      ['scale=5; scale(1.00)', '2'],
      ['scale=5; length(1.230)', '4'],
      ['scale=5; scale(sqrt(4))', '5'],
    ]
    for (const [line, out] of want) {
      expect((await runBc(line + '\n')).out).toBe(out + '\n')
    }
  })

  // GNU reports a negative square root rather than answering a NaN,
  // keeps going, and still exits 0. Only the bytecode address differs
  // from GNU's, which is the file-wide `RUNTIME_ERROR_ADDR` divergence
  // (GNU says 4 here).
  it('sqrt of a negative number is refused', async () => {
    await expectBc(
      'sqrt(-1)\n',
      '',
      'Runtime error (func=(main), adr=3): Square root of a negative number\n',
    )
    expect((await runBc('1+sqrt(-1)\n')).out).toBe('')
    expect((await runBc('sqrt(-1)\n2+2\n')).out).toBe('4\n')
  })

  it('a long value folds at sixty-eight characters', async () => {
    await expectBc('2^300\n', POWER_300)
    await expectBc('obase=2; 2^100\n', '1' + '0'.repeat(67) + '\\\n' + '0'.repeat(33) + '\n')
  })

  // 2^-67 renders as 68 characters and does not fold; 2^-68 renders as
  // 69 and folds, leaving one character on the second line. Both are
  // powers of two, so their expansions are exact at these scales.
  it('the fold boundary is sixty-eight characters of value', async () => {
    expect((await runBc('scale=67; 2^-67\n')).out).toBe(
      '.0000000000000000000067762635780344027125465800054371356964111328125\n',
    )
    expect((await runBc('scale=68; 2^-68\n')).out).toBe(
      '.0000000000000000000033881317890172013562732900027185678482055664062\\\n5\n',
    )
  })

  // A short value printed after a folded one starts at the left margin
  // again, because GNU's column resets on the newline it just wrote.
  it('the fold column is counted per value', async () => {
    expect((await runBc('2^300; 1+1\n')).out).toBe(POWER_300 + '2\n')
  })

  // 118 characters on one line: the fold is the printed value's, not
  // the output stream's.
  it('a long diagnostic does not fold', async () => {
    const name = 'f'.repeat(60)
    await expectBc(
      name + '(1)\n',
      '',
      'Runtime error (func=(main), adr=3): Function ' + name + ' not defined.\n',
    )
  })

  // `BC_LINE_LENGTH=0` turns folding off outright, and any other width
  // puts `width - 2` characters on a line. Measured against GNU.
  it('BC_LINE_LENGTH sets the fold width', async () => {
    expect((await runBc('2^300\n', {}, { BC_LINE_LENGTH: '0' })).out).toBe(UNFOLDED_300)
    const digits = UNFOLDED_300.slice(0, -1)
    const chunks: string[] = []
    for (let at = 0; at < digits.length; at += 8) chunks.push(digits.slice(at, at + 8))
    expect((await runBc('2^300\n', {}, { BC_LINE_LENGTH: '10' })).out).toBe(
      chunks.join('\\\n') + '\n',
    )
  })

  // GNU reads it with `atoi`, so trailing garbage is ignored and a
  // value with no digits at all reads as 0, which turns folding off. A
  // width below 3 that is not 0 falls back to the default, and the
  // value is truncated to a C `int`, which is why 4294967296 reads as 0
  // and 2147483648 does not. Every row measured against GNU.
  it('BC_LINE_LENGTH is read the way C reads it', async () => {
    const want: [string, string][] = [
      ['abc', UNFOLDED_300],
      ['0x46', UNFOLDED_300],
      ['', UNFOLDED_300],
      ['4294967296', UNFOLDED_300],
      ['70', POWER_300],
      ['+70', POWER_300],
      ['-1', POWER_300],
      ['1e3', POWER_300],
      ['2', POWER_300],
      ['2147483648', POWER_300],
      ['9223372036854775808', POWER_300],
      ['99999999999999999999', POWER_300],
    ]
    for (const [value, out] of want) {
      expect((await runBc('2^300\n', {}, { BC_LINE_LENGTH: value })).out).toBe(out)
    }
  })

  it('right-associative ^', async () => {
    // 2^3^2 = 2^9 = 512
    await expectBc('2^3^2\n', '512\n')
  })

  it.each([
    // `*` scales to min(1+0, max(scale, 1, 0)) = 1, so GNU prints 3.0.
    ['floats keep the product scale', '1.5*2\n', '3.0\n'],
    ['negative unary', '-5+10\n', '5\n'],
    ['modulus', '10%3\n', '1\n'],
    ['default scale is 0', 'scale\n', '0\n'],
    ['division truncates at the default scale', '7/2\n', '3\n'],
    ['negative division truncates toward zero', '-7/2\n', '-3\n'],
    ['remainder takes the dividend sign', '-7%2\n', '-1\n'],
    ['scale is assignable and pads the quotient', 'scale=2; 7/2\n', '3.50\n'],
    ['addition keeps the wider operand scale and drops the leading zero', '0.1+0.2\n', '.3\n'],
    // 2.25 at scale 1: truncation and half-to-even agree here, which is
    // exactly why this row alone never caught the rounding bug.
    ['a product that lands on a half truncates toward zero', '1.5*1.5\n', '2.2\n'],
    ['an exact power prints every digit', '2^100\n', '1267650600228229401496703205376\n'],
    ['tabs are blanks, not a hard error', '2\t+\t3\n', '5\n'],
    ['sqrt is a builtin, available without -l', 'sqrt(16)\n', '4\n'],
  ] as const)('%s', async (_name, input, out) => {
    await expectBc(input, out)
  })

  it('a math-library name without -l is an undefined function', async () => {
    await expectBc('s(0)\n', '', 'Runtime error (func=(main), adr=3): Function s not defined.\n')
  })

  it('an unknown function under -l is a runtime error', async () => {
    await expectBc(
      'zz(1)\n',
      '',
      'Runtime error (func=(main), adr=3): Function zz not defined.\n',
      { mathlib: true },
    )
  })

  it.each([
    ['-l raises scale to 20', 'scale\n', '20\n'],
    ['-l stops division truncating', '7/2\n', '3.50000000000000000000\n'],
    ['-l sqrt', 'sqrt(2)\n', '1.41421356237309504880\n'],
    ['-l sine of zero is a bare zero', 's(0)\n', '0\n'],
    ['-l cosine of zero is padded', 'c(0)\n', '1.00000000000000000000\n'],
    ['-l arctangent of one', 'a(1)\n', '.78539816339744830961\n'],
    ['-l log of one is a bare zero', 'l(1)\n', '0\n'],
    // GNU: 2.71828182845904523536.
    ['-l exponential of one', 'e(1)\n', '2.71828182845904523536\n'],
  ] as const)('%s', async (_name, input, out) => {
    await expectBc(input, out, '', { mathlib: true })
  })

  it('-l cosine and log are computed from series, not from a libm', async () => {
    await expectBc('c(.1)\n', '.99500416527802576609\n', '', { mathlib: true })
    await expectBc('l(3)\n', '1.09861228866810969139\n', '', { mathlib: true })
  })

  it('-l matches GNU exactly up to scale fifteen', async () => {
    const want: [string, string][] = [
      ['scale=15; s(1)', '.841470984807896'],
      ['scale=15; c(.1)', '.995004165278025'],
      ['scale=15; l(3)', '1.098612288668109'],
      ['scale=15; a(1)', '.785398163397448'],
      ['scale=15; e(1)', '2.718281828459045'],
      ['scale=10; c(1)', '.5403023058'],
      ['scale=10; a(2)', '1.1071487177'],
      ['scale=10; l(10)', '2.3025850929'],
      ['scale=10; e(2)', '7.3890560989'],
    ]
    for (const [line, out] of want) {
      await expectBc(line + '\n', out + '\n', '', { mathlib: true })
    }
  })

  it('-l retains exact cancellation beyond floating-point range', async () => {
    const want: [string, string][] = [
      ['s(2^10000-2^10000)', '0'],
      ['c(2^10000-2^10000)', '1.00000000000000000000'],
      ['a(2^10000-2^10000)', '0'],
      ['e(2^10000-2^10000)', '1.00000000000000000000'],
    ]
    for (const [line, out] of want) {
      await expectBc(line + '\n', out + '\n', '', { mathlib: true })
    }
  })

  it('-l log of a non-positive argument answers from scale', async () => {
    await expectBc('scale=5; l(0)\n', '-99999.00000\n', '', { mathlib: true })
    await expectBc('scale=5; l(-1)\n', '-99999.00000\n', '', { mathlib: true })
  })

  it('divide by zero is non-fatal and later statements still run', async () => {
    await expectBc('1/0\n2+2\n', '4\n', 'Runtime error (func=(main), adr=3): Divide by zero\n')
  })

  it('modulo by zero has its own wording', async () => {
    await expectBc('1%0\n', '', 'Runtime error (func=(main), adr=3): Modulo by zero\n')
  })

  it('skips blank lines', async () => {
    await expectBc('1+1\n\n2+2\n', '2\n4\n')
  })

  it('a product truncates rather than rounding', async () => {
    // The decisive row: 1.5*2.5 is exactly 3.75 and the product's scale
    // is 1, so it has to be reduced. Rounding either way says 3.8.
    await expectBc('1.5*2.5\n', '3.7\n')
  })

  it('the rest of the product truncation table', async () => {
    await expectBc('0.7*0.7\n', '.4\n')
    await expectBc('0.29*0.3\n', '.08\n')
  })

  it('truncation is toward zero, not floor', async () => {
    // A floor would answer -.5 and -3.8 here.
    await expectBc('-0.7*0.7\n', '-.4\n')
    await expectBc('-1.5*2.5\n', '-3.7\n')
    await expectBc('1.5*-2.5\n', '-3.7\n')
    await expectBc('0-1.5*2.5\n', '-3.7\n')
  })

  it('a quotient truncates rather than rounding', async () => {
    await expectBc('scale=1; 2/3\n', '.6\n')
    await expectBc('scale=1; 7/8\n', '.8\n')
    await expectBc('scale=0; 9/10\n', '0\n')
    await expectBc('scale=1; 1.99/1\n', '1.9\n')
    await expectBc('scale=1; 1.95/1\n', '1.9\n')
  })

  it('a negative quotient truncates toward zero', async () => {
    await expectBc('scale=1; -7/8\n', '-.8\n')
    await expectBc('scale=1; -2/3\n', '-.6\n')
    // An exact zero prints as a bare `0`, with no minus sign.
    await expectBc('scale=0; -9/10\n', '0\n')
  })

  it('dividing by one at scale 0 rules out both rounding modes', async () => {
    // The cleanest tie set of all: `/1` reduces a literal without
    // changing its value. 0,1,2 rules out half-to-even (0,2,2) and
    // half-up (1,2,3) at once.
    await expectBc('scale=0; 0.5/1\n', '0\n')
    await expectBc('scale=0; 1.5/1\n', '1\n')
    await expectBc('scale=0; 2.5/1\n', '2\n')
    await expectBc('scale=0; -1.5/1\n', '-1\n')
  })

  it('powers and function results truncate too', async () => {
    await expectBc('scale=1; 1.05^3\n', '1.15\n')
    await expectBc('scale=1; 1.5^2\n', '2.2\n')
    await expectBc('scale=2; sqrt(0.5)\n', '.70\n')
    await expectBc('scale=5; l(2)\n', '.69314\n', '', { mathlib: true })
    await expectBc('scale=5; a(1)\n', '.78539\n', '', { mathlib: true })
  })

  it('a literal is never reduced, and neither is a sum', async () => {
    await expectBc('scale=0; 1.9\n', '1.9\n')
    await expectBc('scale=0; 1.5\n', '1.5\n')
    await expectBc('scale=0; -1.5\n', '-1.5\n')
    await expectBc('scale=1; 1.99\n', '1.99\n')
    await expectBc('scale=0; 1.9+0\n', '1.9\n')
    await expectBc('scale=1; 1.25+1.25\n', '2.50\n')
  })

  it('the value is reduced before it is formatted', async () => {
    // Formatting 0.4999999999 at one place would round it up to `.5`.
    await expectBc('scale=1; 0.4999999999/1\n', '.4\n')
  })

  // -- Section P: the symbol table ------------------------------------

  it('an undefined variable reads as zero', async () => {
    await expectBc('x\n', '0\n')
    await expectBc('x+1\n', '1\n')
    await expectBc('q*3+1\n', '1\n')
  })

  it('variables survive between statements', async () => {
    await expectBc('x=5; x*2\n', '10\n')
    await expectBc('abc=7\nabc+1\n', '8\n')
    await expectBc('x=5\ny\nx+y\n', '0\n5\n')
  })

  it('a name is lowercase with digits and underscores', async () => {
    await expectBc('x1=3; x1\n', '3\n')
    await expectBc('x_=1; x_\n', '1\n')
    await expectBc('a_b=4; a_b\n', '4\n')
  })

  it('an assignment prints nothing but a parenthesised one does', async () => {
    await expectBc('x=5\n', '')
    await expectBc('(x=5)\n', '5\n')
    await expectBc('x=y=3; x; y\n', '3\n3\n')
  })

  it('compound assignments', async () => {
    await expectBc('x=1; x+=2; x\n', '3\n')
    await expectBc('x=1; x+=2\n', '')
    await expectBc('x=10; x-=3; x\n', '7\n')
    await expectBc('x=10; x*=3; x\n', '30\n')
    await expectBc('x=10; x/=3; x\n', '3\n')
    await expectBc('x=10; x%=3; x\n', '1\n')
    await expectBc('x=10; x^=2; x\n', '100\n')
  })

  it('an increment prints where an assignment does not', async () => {
    await expectBc('x=5; x++; x\n', '5\n6\n')
    await expectBc('x=5; ++x; x\n', '6\n6\n')
    await expectBc('x=5; x--; x\n', '5\n4\n')
    await expectBc('x=5; --x; x\n', '4\n4\n')
    await expectBc('x=5; y=x++; y; x\n', '5\n6\n')
    await expectBc('x=5; y=++x; y; x\n', '6\n6\n')
  })

  it('=- is an assignment then a negation, not -=', async () => {
    await expectBc('x=1; x =- 2; x\n', '-2\n')
  })

  it('a variable carries its own scale', async () => {
    await expectBc('scale=2; x=1/3; x\n', '.33\n')
    await expectBc('x=1/3; scale=5; x\n', '0\n')
    // The stored value is already truncated, so raising scale cannot
    // recover digits, and lowering it does not re-truncate.
    await expectBc('scale=2; x=1/3; scale=5; x\n', '.33\n')
    await expectBc('scale=2; x=1/3; scale=5; x+0\n', '.33\n')
    await expectBc('scale=5; x=1/3; scale=1; x\n', '.33333\n')
    await expectBc('scale=2; x=1/3; y=x*3; y\n', '.99\n')
  })

  it('an assignment does not reduce a literal', async () => {
    await expectBc('scale=2; x=1.23456; x\n', '1.23456\n')
    await expectBc('x=1.23456; scale\n', '0\n')
  })

  it('uppercase letters are digits, not names', async () => {
    // A single digit keeps its own value whatever ibase is; every digit
    // of a multi-digit literal is clamped to ibase-1, so `FF` is 99.
    await expectBc('A\n', '10\n')
    await expectBc('X\n', '33\n')
    await expectBc('Z\n', '35\n')
    await expectBc('FF\n', '99\n')
  })

  it('assigning to an uppercase letter is a syntax error', async () => {
    await expectBc('X=5\n', '', '(standard_in) 1: syntax error\n')
  })

  it('a mixed-case name is a syntax error', async () => {
    await expectBc('aBc=1\n', '', '(standard_in) 1: syntax error\n')
  })

  it('a leading underscore is an illegal character', async () => {
    await expectBc('_x=1\n', '', '(standard_in) 1: illegal character: _\n')
  })

  it('reserved words are not names', async () => {
    for (const word of [
      'length',
      'if',
      'print',
      'sqrt',
      'define',
      'while',
      'for',
      'auto',
      'read',
      'halt',
    ]) {
      await expectBc(`${word}=1\n`, '', '(standard_in) 1: syntax error\n')
    }
  })

  it('variable and function namespaces are separate', async () => {
    // `s` the variable does not shadow `s` the sine under -l.
    await expectBc('s=5; s; s(0)\n', '5\n0\n', '', { mathlib: true })
    await expectBc('s=5; s\n', '5\n')
  })

  it('an unknown function is a runtime error', async () => {
    await expectBc(
      'foo(1)\n',
      '',
      'Runtime error (func=(main), adr=3): Function foo not defined.\n',
    )
  })

  // -- Section P5: the registers --------------------------------------

  it('register defaults', async () => {
    await expectBc('ibase; obase; scale\n', '10\n10\n0\n')
    await expectBc('last\n', '0\n')
  })

  it('last tracks each printed statement', async () => {
    await expectBc('1+1; last\n', '2\n2\n')
    await expectBc('1+1; last+1; last\n', '2\n3\n3\n')
  })

  it('a bare dot is an alias for last', async () => {
    await expectBc('1+1; .\n', '2\n2\n')
    await expectBc('x=5; .=9; last\n', '9\n')
  })

  it('ibase reads literals in the input base', async () => {
    await expectBc('ibase=16; FF\n', '255\n')
    await expectBc('ibase=16; ibase\n', '16\n')
    await expectBc('ibase=20; J\n', '19\n')
  })

  it('obase prints results in the output base', async () => {
    await expectBc('obase=16; 255\n', 'FF\n')
    await expectBc('obase=2; 10\n', '1010\n')
    // The trap: 16 printed in base 16 is `10`.
    await expectBc('obase=16; obase\n', '10\n')
    // Fractional digits come out in the output base too.
    await expectBc('obase=16; scale=4; 1/3\n', '.5553\n')
  })

  it('an obase above sixteen prints two-digit groups', async () => {
    // GNU prints a base above 16 as space-separated decimal groups,
    // with a leading space: 255 at base 100 is exactly ` 02 55`.
    await expectBc('obase=100; 255\n', ' 02 55\n')
  })

  it('a clamped register warns and still exits 0', async () => {
    await expectBc(
      'ibase=1; ibase\n',
      '2\n',
      'Runtime warning (func=(main), adr=3): ibase too small, set to 2\n',
    )
    await expectBc(
      'obase=0; 5\n',
      '101\n',
      'Runtime warning (func=(main), adr=3): obase too small, set to 2\n',
    )
    // GNU reports adr=4 for this one; the address is an internal
    // bytecode offset and is documented as not worth matching on, so
    // both hosts print the same constant everywhere.
    await expectBc(
      'scale=-1; scale\n',
      '0\n',
      'Runtime warning (func=(main), adr=3): negative scale, set to 0\n',
    )
  })

  // -- Section M: a parse error is not fatal and the exit code is 0 ---

  it('an incomplete construct is charged to the next line', async () => {
    // Line 1 is a legal prefix, so the parser only fails when line 2
    // (here, the end of the input) arrives.
    await expectBc('(1+2\n', '', '(standard_in) 2: syntax error\n')
    await expectBc('1+\n', '', '(standard_in) 2: syntax error\n')
    await expectBc('scale=\n', '', '(standard_in) 2: syntax error\n')
  })

  it('an unexpected token is charged to its own line', async () => {
    for (const text of ['1+2)\n', '1 2\n', '1.2.3\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
  })

  it('an illegal character has its own wording', async () => {
    await expectBc('@\n', '', '(standard_in) 1: illegal character: @\n')
  })

  it('evaluation continues after a parse error', async () => {
    await expectBc('(1+2\n3+4\n', '7\n', '(standard_in) 2: syntax error\n')
    await expectBc('1 2\n5+5\n', '10\n', '(standard_in) 1: syntax error\n')
  })

  it('line numbers are absolute within the invocation', async () => {
    await expectBc('1+1\n@\n2+2\n', '2\n4\n', '(standard_in) 2: illegal character: @\n')
    await expectBc(
      '1 2\n3 4\n9+9\n',
      '18\n',
      '(standard_in) 1: syntax error\n(standard_in) 2: syntax error\n',
    )
  })

  // -- Section W: comments, quit/halt, the builtins and ++ tokenization

  it('a hash comment runs to the end of the line', async () => {
    await expectBc('# comment\n', '')
    await expectBc('1+1 # trailing\n', '2\n')
    await expectBc('1+1#c\n', '2\n')
    // The newline is still the statement terminator, so the next line is
    // a separate statement rather than being glued on.
    await expectBc('1+1 #c\n2+2\n', '2\n4\n')
  })

  it('a comment does not split on its semicolons', async () => {
    // The statement splitter cuts on `;`, so comment removal has to come
    // first or a `;` inside a comment would cut the line in half.
    await expectBc('1+1 # a;b;c\n2+2\n', '2\n4\n')
    await expectBc('1;#c;2\n', '1\n')
  })

  it('a comment line still advances the line counter', async () => {
    // The whole reason comments matter for diagnostics: GNU charges the
    // second illegal character to line 3, not line 2.
    await expectBc(
      '@\n#nope\n$\n',
      '',
      '(standard_in) 1: illegal character: @\n(standard_in) 3: illegal character: $\n',
    )
    await expectBc('1+1 #c\n@\n', '2\n', '(standard_in) 2: illegal character: @\n')
  })

  it('block comments separate tokens rather than vanishing', async () => {
    await expectBc('/* block */ 1+1\n', '2\n')
    await expectBc('1+/*c*/2\n', '3\n')
    await expectBc('x/*c*/=5;x\n', '5\n')
    // `1/*c*/2` is `1 2`, so it is a syntax error rather than `12`.
    await expectBc('1/*c*/2\n', '', '(standard_in) 1: syntax error\n')
  })

  it('a block comment spanning lines advances the counter', async () => {
    // The comment's newlines count, but they do not end the statement.
    await expectBc('1+1/*\n*/+1\n', '3\n')
    await expectBc('/*\nmulti\n*/@\n', '', '(standard_in) 3: illegal character: @\n')
    // The illegal character sits on line 2 although its statement starts
    // on line 1, which is why the diagnostic maps an offset to a line.
    await expectBc('1+1/*\n*/ @\n', '', '(standard_in) 2: illegal character: @\n')
  })

  it('an unterminated block comment has its own wording', async () => {
    // GNU reports this one with no input name and no line number, and
    // the statements it was still reading never run.
    await expectBc('1+1\n/* unterminated\n', '2\n', 'EOF encountered in a comment.\n')
  })

  it('quit ends the run at lex time', async () => {
    await expectBc('quit\n', '')
    // Earlier lines have already printed; later ones are never read.
    await expectBc('1+1\nquit\n2+2\n', '2\n')
    // Nothing after it on its own line is even scanned, so neither the
    // trailing expression nor the illegal character is reported.
    await expectBc('quit 1+1\n', '')
    await expectBc('quit@\n', '')
  })

  it('a line a quit cuts short is parsed but not executed', async () => {
    // GNU compiles a line and runs it at its newline, and `quit` exits
    // before that newline arrives, so `1+1` never prints and `1/0` never
    // divides -- but a syntax error on the same line is still reported.
    await expectBc('1+1;quit\n3+3\n', '')
    await expectBc('1/0;quit\n3+3\n', '')
    await expectBc('1 2;quit\n3+3\n', '', '(standard_in) 1: syntax error\n')
  })

  it('quit is only a whole word and never inside a comment', async () => {
    await expectBc('quitx\n', '0\n')
    await expectBc('1+1 #quit\n2+2\n', '2\n4\n')
    await expectBc('/*quit*/1+1\n', '2\n')
  })

  it('quit anywhere but a statement start is also a syntax error', async () => {
    // GNU hands `quit` to the parser, which refuses it mid-expression and
    // still ends the run, so nothing after it is evaluated either.
    await expectBc('1 quit\n2+2\n', '', '(standard_in) 1: syntax error\n')
    await expectBc('1+quit\n2+2\n', '', '(standard_in) 1: syntax error\n')
  })

  it('halt is a runtime statement, not a lexer exit', async () => {
    await expectBc('halt\n', '')
    await expectBc('1+1\nhalt\n2+2\n', '2\n')
    // The difference from `quit`: everything earlier on halt's own line
    // has already run and printed by the time halt is reached.
    await expectBc('1+1;halt;2+2\n', '2\n')
    await expectBc('x=5;halt;x\n', '')
    // And nothing after it is read, so the illegal character never is.
    await expectBc('1+1\nhalt\n@\n', '2\n')
  })

  it('halt with anything after it stays a syntax error', async () => {
    // `halt` is a statement, so it is not an expression operand either.
    for (const text of ['halt 1+1\n', '1+halt\n', 'x=halt\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    await expectBc('haltx\n', '0\n')
  })

  it('length counts significant digits', async () => {
    await expectBc('length(0)\n', '1\n')
    await expectBc('length(100)\n', '3\n')
    await expectBc('length(-123)\n', '3\n')
    await expectBc('length(1.23456)\n', '6\n')
    await expectBc('length(1.230)\n', '4\n')
    // The integer part's leading zeros do not count and the fraction's
    // do, so `0.5` is 1 digit and `0.05` is 2.
    await expectBc('length(0.5)\n', '1\n')
    await expectBc('length(0.05)\n', '2\n')
    await expectBc('length(007)\n', '1\n')
    await expectBc('length(0.000)\n', '3\n')
    await expectBc('length(2^100)\n', '31\n')
  })

  it('scale of a value is the scale it carries', async () => {
    await expectBc('scale(0)\n', '0\n')
    await expectBc('scale(1.230)\n', '3\n')
    await expectBc('scale(1.23456)\n', '5\n')
    // A literal is not reduced, so the global scale does not touch it.
    await expectBc('scale=2;scale(1.23456)\n', '5\n')
    await expectBc('scale(2^100)\n', '0\n')
    await expectBc('x=1.50;length(x);scale(x)\n', '3\n2\n')
  })

  it('both builtins follow the global scale of a quotient', async () => {
    // At the default scale of 0, `1/3` is 0, so both answer for that.
    await expectBc('length(1/3)\n', '1\n')
    await expectBc('scale(1/3)\n', '0\n')
    await expectBc('scale=3;length(1/3);scale(1/3)\n', '3\n3\n')
    // `-l` only moves the initial scale, which both builtins then see.
    await expectBc('length(1/3)\n', '20\n', '', { mathlib: true })
    await expectBc('scale(1/3)\n', '20\n', '', { mathlib: true })
    await expectBc('length(0)\n', '1\n', '', { mathlib: true })
    await expectBc('scale(0)\n', '0\n', '', { mathlib: true })
  })

  it('a builtin needs its argument and only one', async () => {
    for (const text of ['length()\n', 'scale()\n', 'length(1,2)\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    // `scale` stays a readable register when no `(` follows it.
    await expectBc('scale\n', '0\n')
    await expectBc('length=2\n', '', '(standard_in) 1: syntax error\n')
  })

  it('a builtin without its paren is an incomplete construct', async () => {
    // A legal prefix, so GNU charges the failure to the next line -- the
    // same rule `sqrt` follows.
    for (const text of ['length\n', 'sqrt\n']) {
      await expectBc(text, '', '(standard_in) 2: syntax error\n')
    }
  })

  it('double signs are one token each', async () => {
    // GNU's lexer reads `++` and `--` as single tokens, so `1++2` is a
    // syntax error rather than `1 + (+2)`.
    for (const text of ['1++2\n', '1--2\n', '1+++2\n', '1---2\n', '1++\n', '5++2\n', '5++\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    await expectBc('1- -2\n', '3\n')
    await expectBc('1+ +2\n', '', '(standard_in) 1: syntax error\n')
    // A postfix step still binds to its name, so these keep working.
    await expectBc('x=5; x++ + 1\n', '6\n')
    await expectBc('x=5;x+++1;x\n', '6\n6\n')
  })

  it('there is no unary plus', async () => {
    for (const text of ['+5\n', '2-+3\n', '(+5)\n', 'x=+5\n', '++5\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    // Unary minus does exist, so these are the control rows.
    await expectBc('-5\n', '-5\n')
    await expectBc('2+-3\n', '-1\n')
  })

  it('a bare sign charges the two to different lines', async () => {
    // `+` cannot start an expression at all, so it is charged to its own
    // line; `-` is a legal prefix, so it is charged to the next one.
    await expectBc('+\n', '', '(standard_in) 1: syntax error\n')
    await expectBc('-\n', '', '(standard_in) 2: syntax error\n')
  })

  it('prefix and postfix steps on an undefined name', async () => {
    await expectBc('++x\n', '1\n')
    await expectBc('x++\n', '0\n')
    await expectBc('--x\n', '-1\n')
    await expectBc('x--\n', '0\n')
  })

  // -- Section Z: a parse error discards the whole line ---------------
  // GNU compiles one input line and runs it at its newline, so a
  // statement that will not parse means none of that line ever ran. The
  // parse diagnostics are the exception: GNU still reports one per bad
  // statement.

  it('a parse error discards the whole line', async () => {
    for (const text of ['1 2;5+5\n', '5+5;1 2\n', 'x=5;1 2;x\n', 'scale=2;7/2;1 2\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    // Only the bad line is discarded; the next one still runs.
    await expectBc('1 2; 5+5\n9+9\n', '18\n', '(standard_in) 1: syntax error\n')
    await expectBc('1+1;1 2\n2+2\n', '4\n', '(standard_in) 1: syntax error\n')
  })

  it('each bad statement on a line still reports', async () => {
    // The discard is about output, not diagnostics: two bad statements on
    // one line are two syntax errors, both charged to that line.
    await expectBc(
      '1 2;3 4\n',
      '',
      '(standard_in) 1: syntax error\n(standard_in) 1: syntax error\n',
    )
    await expectBc(
      '1 2;3 4;5 6\n',
      '',
      '(standard_in) 1: syntax error\n' +
        '(standard_in) 1: syntax error\n' +
        '(standard_in) 1: syntax error\n',
    )
  })

  it('a discarded line rolls back every write', async () => {
    // None of the line ran, so neither did its assignments -- the symbol
    // table and all three registers go back to what they were.
    await expectBc('x=5;1 2\nx\n', '0\n', '(standard_in) 1: syntax error\n')
    expect((await runBc('x=5;x=6;1 2\nx\n')).out).toBe('0\n')
    expect((await runBc('ibase=1;1 2\nibase\n')).out).toBe('10\n')
    expect((await runBc('scale=3;1 2\nscale\n')).out).toBe('0\n')
    expect((await runBc('obase=16;1 2\nobase;255\n')).out).toBe('10\n255\n')
    expect((await runBc('1+1; last;1 2\nlast\n')).out).toBe('0\n')
    expect((await runBc('x=5;@\nx\n')).out).toBe('0\n')
  })

  it('a discarded line suppresses its runtime diagnostics', async () => {
    // The line never ran, so its divide by zero, its unknown function and
    // its clamped register never happened either.
    const texts = ['1/0;1 2\n', '1 2;1/0\n', 'foo(1);1 2\n', '1 2;foo(1)\n', 'ibase=1;1 2\n']
    for (const text of texts) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
  })

  it('a runtime error alone discards nothing', async () => {
    // Only a *parse* failure discards. A runtime error is non-fatal, the
    // values already printed on its line stay printed, and the writes
    // already made stay made.
    await expectBc('2+2;1/0\n', '4\n', 'Runtime error (func=(main), adr=3): Divide by zero\n')
    expect((await runBc('x=5;1/0\nx\n')).out).toBe('5\n')
    expect((await runBc('ibase=1;1+1;ibase\n')).out).toBe('2\n2\n')
  })

  it('a refusal does not hide a later syntax error', async () => {
    // GNU compiles the whole statement before it runs any of it, so the
    // refusal partway through cannot stop the parse: the stray `2` still
    // discards the line, `x` included, and only the syntax error reports.
    const big = '9'.repeat(16001)
    const texts = [
      'x=5;2^1000000 2\nx\n',
      'x=5;1/0 2\nx\n',
      'x=5;foo(1) 2\nx\n',
      `x=5;${big} 2\nx\n`,
      'halt;2^1000000 2\nx\n',
    ]
    for (const text of texts) {
      await expectBc(text, '0\n', '(standard_in) 1: syntax error\n')
    }
    await expectBc('print "a", 1/0 2\n', '', '(standard_in) 1: syntax error\n')
  })

  it('the discarded unit is the logical line', async () => {
    // A block comment stretches one statement list over two input lines,
    // and the whole list is still one unit: the `1+1` is discarded by the
    // illegal character that sits on input line 2.
    await expectBc('1+1/*\n*/;@\nx\n', '0\n', '(standard_in) 2: illegal character: @\n')
  })

  it('a halt on a discarded line does not run', async () => {
    // GNU compiles the whole line before running any of it, so a halt on
    // a line that does not parse never happens and the run carries on.
    await expectBc('1+1;halt;1 2\n3+3\n', '6\n', '(standard_in) 1: syntax error\n')
    expect((await runBc('1 2;halt\n3+3\n')).out).toBe('6\n')
    expect((await runBc('halt;1 2\n3+3\n')).out).toBe('6\n')
    // And a halt on a line that does parse still ends the run.
    await expectBc('1+1;halt;2+2\n3+3\n', '2\n')
  })

  it('the discard does not disturb quit', async () => {
    // A `quit` line is already never executed, so the only thing the
    // discard adds is that its parse errors are still reported.
    await expectBc('x=5;1 2;quit\nx\n', '', '(standard_in) 1: syntax error\n')
    await expectBc('1+1;quit;1 2\n', '')
    // An earlier line's output is still safe from both of them.
    expect((await runBc('1+1\n2+2\n1 2;x\n3+3\n')).out).toBe('2\n4\n6\n')
    expect((await runBc('1+1\n2+2\nquit\n3+3\n')).out).toBe('2\n4\n')
  })

  // -- Section Y: a runtime error is fatal WITHIN its line ------------
  // It stays non-fatal across lines, which is the older finding: the two
  // rules are about different scopes, and only a parse error rolls back.

  it('a runtime error abandons the rest of its line', async () => {
    await expectBc('1/0;2+2\n', '', 'Runtime error (func=(main), adr=3): Divide by zero\n')
    // Non-fatal across lines, as before: the next line still runs.
    expect((await runBc('1/0;2+2\n3+3\n')).out).toBe('6\n')
    // A statement before the error keeps its printed value.
    expect((await runBc('2+2;1/0\n')).out).toBe('4\n')
    expect((await runBc('1+1;1/0;2+2\n')).out).toBe('2\n')
  })

  it('a runtime error stops execution without rolling back', async () => {
    // The decisive row: `x=5` stays written and `y=7` never runs, so a
    // runtime error is not the parse error's all-or-nothing rollback.
    expect((await runBc('x=5;1/0;y=7\nx\ny\n')).out).toBe('5\n0\n')
    expect((await runBc('1/0;x=5\nx\n')).out).toBe('0\n')
    expect((await runBc('ibase=16;1/0;FF\nibase\n')).out).toBe('16\n')
    expect((await runBc('scale=3;1/0\nscale\n')).out).toBe('3\n')
  })

  it('an undefined function abandons the line the same way', async () => {
    await expectBc(
      '1+1;foo(1);2+2\n',
      '2\n',
      'Runtime error (func=(main), adr=3): Function foo not defined.\n',
    )
    expect((await runBc('s(0);2+2\n')).out).toBe('')
  })

  it('a runtime warning is not an error and abandons nothing', async () => {
    // `ibase=1` warns and carries on, where `1/0` stops the line.
    await expectBc(
      'ibase=1;2+2\n',
      '4\n',
      'Runtime warning (func=(main), adr=3): ibase too small, set to 2\n',
    )
    expect((await runBc('ibase=1;1+1;ibase\n')).out).toBe('2\n2\n')
  })

  it('a runtime error stops a later halt on its line', async () => {
    // The halt never runs, so the run carries on to the next line.
    expect((await runBc('1/0;halt;2+2\n3+3\n')).out).toBe('6\n')
    expect((await runBc('1+1;1/0;halt\n3+3\n')).out).toBe('2\n6\n')
    // The other order: halt first, so the division never happens.
    await expectBc('halt;1/0\n3+3\n', '')
    // And a `quit` line never runs at all, error included.
    await expectBc('1/0;quit\n3+3\n', '')
  })

  it('a parse error still outranks a runtime one on its line', async () => {
    await expectBc('1/0;1 2\n', '', '(standard_in) 1: syntax error\n')
    expect((await runBc('1/0;3 4\n5+5\n')).out).toBe('10\n')
  })

  // -- Section Y: an incomplete construct is charged to its terminator

  it('an incomplete construct followed by a semicolon', async () => {
    // GNU's parser fails on whichever token arrives next. A `;` sits on
    // the current line, so the diagnostic does too -- where a newline has
    // already moved the counter on.
    const texts = [
      '(1+;x=5\n',
      '1+;2\n',
      'scale=;x\n',
      '1+;\n',
      '1+;;\n',
      'sqrt;1\n',
      'length;1\n',
      '-;1\n',
      '1+ ;2\n',
      'x=5;1+;y=6\n',
      '(1+2;3\n',
    ]
    for (const text of texts) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    // The line is discarded too, so the assignment before it is undone.
    expect((await runBc('(1+;x=5\nx\n')).out).toBe('0\n')
  })

  it('the last statement of a line is still charged to the next', async () => {
    // The control rows: nothing follows, so the newline is the token that
    // fails and it has already moved the counter on.
    for (const text of ['x=5;(1+\n', '1+\n', 'scale=\n', '(1+2\n', 'x=5;-\n', '-\n']) {
      await expectBc(text, '', '(standard_in) 2: syntax error\n')
    }
  })

  it('the terminating semicolon carries its own line', async () => {
    // A block comment moves the `;` onto input line 2, and the diagnostic
    // follows it there rather than staying with the statement's start.
    await expectBc('1+/*\n*/;2\n', '', '(standard_in) 2: syntax error\n')
    // An illegal character after such a `;` is still reported by itself,
    // and both diagnostics land on line 1.
    await expectBc(
      '1+;@\n',
      '',
      '(standard_in) 1: syntax error\n(standard_in) 1: illegal character: @\n',
    )
  })

  // -- `print` and string statements ------------------------------------
  //
  // Measured against GNU bc 1.07.1 in docker (`debian:stable-slim`).

  it('print writes no newline', async () => {
    // The whole point of `print`: an expression statement ends its line
    // and `print` does not, so the next write continues it.
    expect((await runBc('print "hi"\n')).out).toBe('hi')
    expect((await runBc('print 5\n6\n')).out).toBe('56\n')
  })

  it('print takes a comma-separated list', async () => {
    expect((await runBc('print "a=", 1+1, "\\n"\n')).out).toBe('a=2\n')
    expect((await runBc('print "a", "b"\n')).out).toBe('ab')
    expect((await runBc('print (1+2)*3, "\\n"\n')).out).toBe('9\n')
  })

  it('each element is written where it is reached', async () => {
    // GNU writes a value where its own instruction runs, not at the end
    // of the statement, so an element sees everything the elements
    // before it changed and nothing a later one will: `print 5, last`
    // writes the 5 twice, and `print 255, obase=16` writes the 255 in
    // base ten and then the 16 in the base it just set.
    expect((await runBc('print 5, last\n')).out).toBe('55')
    expect((await runBc('print last, 5\n')).out).toBe('05')
    expect((await runBc('print 1, last, last\n')).out).toBe('111')
    expect((await runBc('print 255, obase=16\n')).out).toBe('25510')
    expect((await runBc('print obase=16, 255\n')).out).toBe('10FF')
    expect((await runBc('print 255, obase=16, 255\n')).out).toBe('25510FF')
    expect((await runBc('x=1\nprint x, x=9, x\n')).out).toBe('199')
    expect((await runBc('scale=3\nprint 1/3, scale=1, 1/3\n')).out).toBe('.3331.3')
  })

  it('an expression statement renders where it is reached too', async () => {
    // The same rule outside `print`: the 255 is written before the `;`
    // changes the base, so only the second one comes out hexadecimal.
    expect((await runBc('255; obase=16\n')).out).toBe('255\n')
    expect((await runBc('obase=16; 255\n')).out).toBe('FF\n')
    expect((await runBc('255; obase=16; 255\n')).out).toBe('255\nFF\n')
  })

  it('last follows its line being discarded', async () => {
    // `last` is state, so a syntax error later on the line rolls it back
    // with everything else the line wrote.
    expect((await runBc('print 5\nlast\n')).out).toBe('55\n')
    await expectBc('print 5; 1 2\nlast\n', '0\n', '(standard_in) 1: syntax error\n')
    // A runtime error does not roll it back: the element before it
    // stands.
    expect((await runBc('print 5, 1/0\nlast\n')).out).toBe('55\n')
  })

  it('print sets last where a string does not', async () => {
    // A printed value reaches `last`, so `print 5; .` answers 5 twice; a
    // string never does, so `last` still holds the 2.
    expect((await runBc('print 5; .\n')).out).toBe('55\n')
    expect((await runBc('print 5; last\n')).out).toBe('55\n')
    expect((await runBc('1+1; print "x"; last\n')).out).toBe('2\nx2\n')
    // The last value of a list wins.
    expect((await runBc('print 5, 6; last\n')).out).toBe('566\n')
  })

  it('a print element is a whole expression', async () => {
    // Assignment is part of the expression grammar, so it prints here
    // where the statement `x=5` prints nothing.
    expect((await runBc('print x=5\nx\n')).out).toBe('55\n')
    expect((await runBc('print (x=5); x\n')).out).toBe('55\n')
    expect((await runBc('x=1; print x++, x, "\\n"\n')).out).toBe('12\n')
    expect((await runBc('print sqrt(4), "\\n"\n')).out).toBe('2\n')
    expect((await runBc('obase=16\nprint 255, "\\n"\n')).out).toBe('FF\n')
  })

  it('print expands the escapes GNU has a rule for', async () => {
    expect((await runBc('print "A\\aB\\bC\\fD\\nE\\qF\\rG\\tH\\\\I"\n')).out).toBe(
      'A\x07B\bC\fD\nE"F\rG\tH\\I',
    )
  })

  it('print writes nothing for an escape it has no rule for', async () => {
    // Both characters vanish, digits and a trailing backslash included.
    expect((await runBc('print "x\\zy"\n')).out).toBe('xy')
    for (const text of ['print "a\\0b\\1c"\n', 'print "a\\eb\\vc"\n', 'print "a\\Nb\\Tc"\n']) {
      expect((await runBc(text)).out).toBe('abc')
    }
    expect((await runBc('print "ab\\\\"\n')).out).toBe('ab\\')
    // A lone backslash before the closing quote: the quote still closes
    // the token, and the backslash writes nothing.
    expect((await runBc('print "ab\\"\n')).out).toBe('ab')
  })

  it('a bare string is a statement written raw', async () => {
    expect((await runBc('"raw"\n')).out).toBe('raw')
    expect((await runBc('"a"; 1+1\n')).out).toBe('a2\n')
    expect((await runBc('"a";"b"\n')).out).toBe('ab')
    expect((await runBc('""\n')).out).toBe('')
    // No escape expansion: `print` alone does that.
    expect((await runBc('"A\\nB\\tC\\zD"\n')).out).toBe('A\\nB\\tC\\zD')
  })

  it('a string is never an expression', async () => {
    for (const text of ['1+"a"\n', '"a"1\n', 'print "a" "b"\n', 'print "a" 1\n', 'print , "a"\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
  })

  it('print stays a reserved word', async () => {
    for (const text of ['print=1\n', '1+print\n']) {
      await expectBc(text, '', '(standard_in) 1: syntax error\n')
    }
    // Only a whole identifier is the keyword.
    expect((await runBc('printx=5\nprintx\n')).out).toBe('5\n')
    // And no space is needed after it.
    expect((await runBc('print"a"\n')).out).toBe('a')
  })

  it('print with no element is charged to the next line', async () => {
    // A legal prefix that ran out of input, so GNU charges the newline's
    // line rather than the keyword's, and the next line still runs.
    await expectBc('print\n1+1\n', '2\n', '(standard_in) 2: syntax error\n')
    // A trailing comma is the same shape.
    await expectBc('print "a",\n', '', '(standard_in) 2: syntax error\n')
    // A second element with nothing between them is not: `2` is the
    // token that fails, and it sits on its own line.
    await expectBc('print 1 2\n', '', '(standard_in) 1: syntax error\n')
  })

  it('a string hides a separator and a comment', async () => {
    // `;`, `#` and `/*` are content inside a string, not syntax.
    expect((await runBc('print "a;b", "\\n"\n')).out).toBe('a;b\n')
    expect((await runBc('print "a#b", "\\n"\n')).out).toBe('a#b\n')
    expect((await runBc('print "a/*b*/c", "\\n"\n')).out).toBe('a/*b*/c\n')
    // A `quit` in one does not end the run either.
    expect((await runBc('print "quit"; print "after"\n')).out).toBe('quitafter')
    // A comment outside one still eats the string behind it.
    expect((await runBc('print "a" # "b"\nprint "c"\n')).out).toBe('ac')
  })

  it('a string runs to the next quote across lines', async () => {
    // The token has no line limit, so the statement stays open and the
    // line counter still advances: the `1 2` below is on line 3.
    expect((await runBc('print "a\nb"\n')).out).toBe('a\nb')
    await expectBc('print "a\nb"\n1 2\n', 'a\nb', '(standard_in) 3: syntax error\n')
    // A `#` or a `/*` on the string's later line is content too.
    expect((await runBc('print "a\nb # c"\nprint "d"\n')).out).toBe('a\nb # cd')
    expect((await runBc('print "a\n/*x*/b"\nprint "d"\n')).out).toBe('a\n/*x*/bd')
    expect((await runBc('print "a\nquit b"\nprint "c"\n')).out).toBe('a\nquit bc')
  })

  it('an unclosed quote is an illegal character', async () => {
    // GNU's lexer has no rule a lone `"` matches, so it is reported the
    // way `@` is and scanning resumes right after it -- the next line
    // runs, comments included.
    for (const text of ['"abc\n', 'print "abc\n', '1+"abc\n']) {
      await expectBc(text, '', '(standard_in) 1: illegal character: "\n')
    }
    await expectBc('"abc\n1+1\n', '2\n', '(standard_in) 1: illegal character: "\n')
    // The `;` behind it still separates, so the `1 2` is its own bad
    // statement and reports separately.
    await expectBc(
      '"abc; 1 2\n',
      '',
      '(standard_in) 1: illegal character: "\n(standard_in) 1: syntax error\n',
    )
    // Two quotes on different lines are one token, so nothing is
    // illegal: the `def` after it is simply a name in the wrong place.
    await expectBc('"abc\n"def\n', '', '(standard_in) 2: syntax error\n')
  })

  it('a syntax error discards what its line printed', async () => {
    // GNU compiles a whole line before running any of it, so a later
    // statement's refusal undoes an earlier one's `print`.
    await expectBc('print "x"; 1 2\n', '', '(standard_in) 1: syntax error\n')
  })

  it('a runtime error keeps what the statement already wrote', async () => {
    // A runtime error is not a parse error: everything written before it
    // stays, the rest of the line is abandoned, and the next line runs.
    await expectBc(
      'print "a", 1/0, "z"\n',
      'a',
      'Runtime error (func=(main), adr=3): Divide by zero\n',
    )
    expect((await runBc('print "x", 1/0\n2+2\n')).out).toBe('x4\n')
  })

  it('halt and quit still bound a printing line', async () => {
    // `halt` acts where it is reached, so the `print` before it stands.
    expect((await runBc('print "a"; halt; print "b"\n')).out).toBe('a')
    expect((await runBc('"a"; halt; "b"\n')).out).toBe('a')
    // `quit` is read by the lexer, so its whole line never runs at all.
    expect((await runBc('print "a"; quit\nprint "b"\n')).out).toBe('')
  })

  // -- The output column, once `print` can leave a line open ------------

  it('the fold column carries across a print', async () => {
    // The column is one counter for the whole run, so a `print` that
    // left the line two characters in folds the value that follows two
    // characters early: 66 digits here rather than 68.
    const digits = UNFOLDED_300.replaceAll('\n', '')
    expect((await runBc('print "ab"; 2^300\n')).out).toBe(
      `ab${digits.slice(0, 66)}\\\n${digits.slice(66)}\n`,
    )
    // And a `print`ed value leaves the column where it ended, so the
    // next statement's value continues the same line.
    expect((await runBc('print 2^300; 1+1\n')).out).toBe(
      `${digits.slice(0, 68)}\\\n${digits.slice(68)}2\n`,
    )
  })

  it('a printed string folds and counts like a value', async () => {
    expect((await runBc(`print "${'x'.repeat(100)}"\n`)).out).toBe(
      `${'x'.repeat(68)}\\\n${'x'.repeat(32)}`,
    )
    // A bare string counts too.
    expect((await runBc(`"${'x'.repeat(100)}"\n`)).out).toBe(
      `${'x'.repeat(68)}\\\n${'x'.repeat(32)}`,
    )
    // Two statements share the counter: 60 then 20 folds inside the 20.
    const folded = `${'x'.repeat(60)}${'y'.repeat(8)}\\\n${'y'.repeat(12)}`
    expect((await runBc(`print "${'x'.repeat(60)}"; print "${'y'.repeat(20)}"\n`)).out).toBe(folded)
    // Across input lines as well.
    expect((await runBc(`print "${'x'.repeat(60)}"\nprint "${'y'.repeat(20)}"\n`)).out).toBe(folded)
  })

  it('a newline anywhere starts the column over', async () => {
    expect((await runBc(`print "${'x'.repeat(60)}\\n"; print "${'y'.repeat(20)}"\n`)).out).toBe(
      `${'x'.repeat(60)}\n${'y'.repeat(20)}`,
    )
    // An expanded escape is one column, not its source width: 66 x's, a
    // tab and a `y` fill the line, so the second `y` folds.
    expect((await runBc(`print "${'x'.repeat(66)}\\tyy"\n`)).out).toBe(`${'x'.repeat(66)}\ty\\\ny`)
  })

  it('a discarded line rolls the column back', async () => {
    // The line never ran, so its `print` never moved the counter and the
    // 20 characters after it do not fold.
    await expectBc(
      `print "${'x'.repeat(60)}"; 1 2\nprint "${'y'.repeat(20)}"\n`,
      'y'.repeat(20),
      '(standard_in) 1: syntax error\n',
    )
    // A runtime error does not roll it back: the 60 characters stand.
    expect((await runBc(`print "${'x'.repeat(60)}", 1/0\nprint "${'y'.repeat(20)}"\n`)).out).toBe(
      `${'x'.repeat(60)}${'y'.repeat(8)}\\\n${'y'.repeat(12)}`,
    )
  })

  it('BC_LINE_LENGTH bounds a printed string too', async () => {
    expect((await runBc('print "abcdefghijklmno"\n', {}, { BC_LINE_LENGTH: '10' })).out).toBe(
      'abcdefgh\\\nijklmno',
    )
    expect((await runBc('print "abcdef"\n', {}, { BC_LINE_LENGTH: '3' })).out).toBe(
      'a\\\nb\\\nc\\\nd\\\ne\\\nf',
    )
    expect((await runBc(`print "${'x'.repeat(100)}"\n`, {}, { BC_LINE_LENGTH: '0' })).out).toBe(
      'x'.repeat(100),
    )
  })

  it('the fold column counts utf-8 bytes', async () => {
    // GNU counts the bytes it writes, not the characters, so a four-byte
    // character fills the 68-column line seventeen at a time.
    const globe = '\u{1F30D}'
    expect((await runBc(`print "${globe.repeat(80)}"\n`)).out).toBe(
      `${globe.repeat(17)}\\\n`.repeat(4) + globe.repeat(12),
    )
    // A two-byte one moves it two: 66 x's and one `é` fill the line.
    expect((await runBc(`print "${'x'.repeat(66)}éé"\n`)).out).toBe(`${'x'.repeat(66)}é\\\né`)
    // Where GNU would split a character across the fold it is moved
    // whole instead, so the output stays UTF-8: 67 x's leave one column
    // and the `é` needs two.
    expect((await runBc(`print "${'x'.repeat(67)}éé"\n`)).out).toBe(`${'x'.repeat(67)}\\\néé`)
  })

  it('the issue 1156 program', async () => {
    const program = 'scale=15\na=7*7.172100067138672\nprint "a="; a; print "\\n"\n'
    expect((await runBc(program, { mathlib: true })).out).toBe('a=50.204700469970704\n\n')
  })
})

describe('bc decimal precision', () => {
  it('preserves integer literals above float precision', async () => {
    expect((await runBc('9007199254740993\n')).out).toBe('9007199254740993\n')
    expect((await runBc('9007199254740993-9007199254740992\n')).out).toBe('1\n')
  })

  it('preserves twenty decimal places in the math library', async () => {
    expect((await runBc('s(1)\n', { mathlib: true })).out).toBe('.84147098480789650665\n')
  })
})

describe('bc exact decimal operations', () => {
  it('truncates a product before a later multiplication', async () => {
    expect((await runBc('scale=0;(1.23*1.23)*100\n')).out).toBe('151.00\n')
  })

  it('retains the complete remainder product', async () => {
    expect((await runBc('scale=5;-9007199254740993%7.000\n')).out).toBe('-.00004000\n')
  })

  it('increments a scaled coefficient by a whole unit', async () => {
    expect((await runBc('a=9007199254740993.00;++a;a--;a\n')).out).toBe(
      '9007199254740994.00\n9007199254740994.00\n9007199254740993.00\n',
    )
  })

  it('renders enough radix digits to retain the decimal scale', async () => {
    expect((await runBc('obase=2;.125\n')).out).toBe('.0010000000\n')
    expect((await runBc('obase=20;.50\n')).out).toBe('.10 00\n')
    expect((await runBc('obase=999;9007199254740993.125\n')).out).toBe(
      ' 009 052 317 984 921 204.124 874\n',
    )
  })

  it('preserves literal fractional scale above the global register ceiling', async () => {
    const literal = '.' + '0'.repeat(119) + '1'
    expect(
      (
        await runBc(
          `scale(${literal});length(${literal});${literal}*1\n`,
          {},
          { BC_LINE_LENGTH: '0' },
        )
      ).out,
    ).toBe(`120\n120\n${literal}\n`)
  })

  it('takes square roots of integers beyond floating-point precision', async () => {
    expect((await runBc('scale=20;sqrt(81129638414606699710187514626049)\n')).out).toBe(
      '9007199254740993.00000000000000000000\n',
    )
  })
})
