import { expect, it } from 'vitest'
import { floatOption, intOption, textOption } from './search.ts'

it.each([true, '10', null, 1.5])('rejects non-integer limit %j', (value) => {
  expect(() => intOption({ query: 'query', options: { top_k: value } }, 'top_k', 10)).toThrow(
    'integer',
  )
})

it.each([true, '0.5', null, Infinity, NaN])('rejects invalid threshold %s', (threshold) => {
  const query = { query: 'query', options: { threshold } }
  expect(() => floatOption(query, 'threshold', 0)).toThrow('threshold must be a finite number')
})

it('rejects an explicit null search method', () => {
  const query = { query: 'query', options: { method: null } }
  expect(() => textOption(query, 'method', 'semantic')).toThrow('method must be a string')
})
