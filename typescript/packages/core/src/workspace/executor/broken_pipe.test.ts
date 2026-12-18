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

import { expect, it } from 'vitest'
import { decodeText } from '../../shell/bytes.ts'
import { SIGPIPE } from '../../shell/constants.ts'
import { SessionState } from '../session/session.ts'
import { brokenPipe } from './broken_pipe.ts'

const ARCHIVE = 'tar: -: Cannot write: Broken pipe\ntar: Error is not recoverable: exiting now\n'
const LISTING = 'tar: stdout: write error\n'
const SORT = "sort: write failed: 'standard output': Broken pipe\nsort: write error\n"

// The programs on debian:stable-slim under `trap '' PIPE`; behind a prefix or
// wrapper, the program it runs is the one that writes. Mirrors Python's
// test_a_program_names_its_failed_write_in_its_own_words.
it.each<[string[], string, number]>([
  [['/usr/bin/grep', 'x'], 'grep: write error: Broken pipe\n', 2],
  [['zgrep', 'x', 'a.gz'], 'grep: write error: Broken pipe\n', 2],
  [['frobnicate'], 'frobnicate: write error: Broken pipe\n', 1],
  [['rg', 'x'], '', 1],
  [['env', '-i', '-u', 'X', 'A=1', 'seq', '9'], 'seq: write error: Broken pipe\n', 1],
  [['env', '--', 'env', 'yes'], 'yes: standard output: Broken pipe\n', 1],
  [['env', '-iu', 'FOO', 'sort', '/big'], SORT, 2],
  [['command', 'sort', '/big'], SORT, 2],
  [['command', '-p', '--', 'sort', '/big'], SORT, 2],
  [['exec', '-a', 'x', 'sort', '/big'], SORT, 2],
  [['timeout', '-s', 'KILL', '5', 'nice', '-n', '3', 'sort'], SORT, 2],
  [['nohup', 'stdbuf', '-o0', 'setsid', 'sort'], SORT, 2],
  [['constructor'], 'constructor: write error: Broken pipe\n', 1],
  [['tool{input}'], 'tool{input}: write error: Broken pipe\n', 1],
  [['tar', '-cf', '-', '--', '-foo'], ARCHIVE, 2],
  [['tar', 'cfv', '-', 'd'], ARCHIVE, 2],
  [['tar', 'cbf', '20', '-', 'd'], ARCHIVE, 2],
  [['tar', 'cbf', '20', 'a.tar', 'd'], LISTING, 2],
  [['tar', '-cf', '-', 'd'], ARCHIVE, 2],
  [['tar', 'cf', '-', 'd'], ARCHIVE, 2],
  [['tar', '--create', '--file=-', 'd'], ARCHIVE, 2],
  [['tar', '-cz', 'd'], ARCHIVE, 2],
  [['tar', '-czvf', 'a.tgz', 'd'], LISTING, 2],
  [['tar', '-tvf', 'a.tar'], LISTING, 2],
  [
    ['bzip2', '-c', 'big'],
    '\nbzip2: I/O or other error, bailing out.  Possible reason follows.\nbzip2: Broken pipe\n' +
      '\tInput file = big, output file = (stdout)\n',
    1,
  ],
  [
    ['bzip2', '-c', '--', '-payload'],
    '\nbzip2: I/O or other error, bailing out.  Possible reason follows.\nbzip2: Broken pipe\n' +
      '\tInput file = -payload, output file = (stdout)\n',
    1,
  ],
  [
    ['bzip2', '-c', 'cash$&'],
    '\nbzip2: I/O or other error, bailing out.  Possible reason follows.\nbzip2: Broken pipe\n' +
      '\tInput file = cash$&, output file = (stdout)\n',
    1,
  ],
  [
    ['bunzip2', '-c'],
    '\nbunzip2: I/O or other error, bailing out.  Possible reason follows.\nbunzip2: Broken pipe\n' +
      '\tInput file = (stdin), output file = (stdout)\n',
    1,
  ],
])('names its failed write in its own words: %j', (words, said, status) => {
  const session = new SessionState({ sessionId: 'test' })
  session.signalTraps.set(SIGPIPE, '')
  const answer = brokenPipe(words, session)
  expect(answer === null ? null : [decodeText(answer[0]), answer[1]]).toEqual([said, status])
})
