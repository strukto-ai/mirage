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
// text in the program it runs: the call of one function with its keyword
// arguments written in as a JSON string, an `async def` run to its end by
// `asyncio.run` (a module-level `await` is Monty's alone), and what it
// returned printed, a string as it is and any other value as JSON. The call
// reads no name the file can bind but `print`, which Monty offers no other
// way to: each name it binds opens with `{p}`, underscores enough that the
// file uses none of them, and it tells a string by its JSON's opening quote.
export const INTERPRETER = 'python3'
export const CALL = `
import asyncio as {p}asyncio
import json as {p}json
{p}said = {call}
if {p}said is not None:
    {p}text = {p}json.dumps({p}said)
    print({p}said if {p}text.startswith('"') else {p}text)
`
export const CALLED = '{name}(**{p}json.loads({arguments}))'
export const AWAITED = '{p}asyncio.run({called})'
export const OUTPUT = 'print'
