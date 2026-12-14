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
// Each name the call binds opens with `{p}`, underscores enough that the
// file uses none of them, so none replaces one of its own.
export const INTERPRETER = 'python3'
export const CALL = `
try:
    {p}words = argv
except NameError:
    import sys as {p}sys
    {p}words = {p}sys.argv
import asyncio as {p}asyncio
import json as {p}json
{p}said = {call}
if {p}said is not None:
    print({p}said if isinstance({p}said, str) else {p}json.dumps({p}said))
`
export const CALLED = '{name}(**{p}json.loads({p}words[1]))'
export const AWAITED = '{p}asyncio.run({called})'
