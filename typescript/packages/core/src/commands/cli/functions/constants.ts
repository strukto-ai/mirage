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

export const NAME = 'functions'

// The command that runs a function's file, and what follows the file's
// text in the program it runs: the call of one function with the keyword
// arguments its line carries as JSON, an `async def` run to its end by
// `asyncio.run` (a module-level `await` is Monty's alone), and what it
// returned printed, a string as it is and any other value as JSON. `argv`
// is Monty's global; another interpreter keeps the words in `sys.argv`.
export const INTERPRETER = 'python3'
export const CALL = `
try:
    _words = argv
except NameError:
    import sys as _sys
    _words = _sys.argv
import asyncio as _asyncio
import json as _json
_said = {call}
if _said is not None:
    print(_said if isinstance(_said, str) else _json.dumps(_said))
`
export const CALLED = '{name}(**_json.loads(_words[1]))'
export const AWAITED = '_asyncio.run({called})'
