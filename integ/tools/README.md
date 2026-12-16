# tools

The cases for the tools a workspace installs (an MCP server, an OpenAPI spec,
a script, a functions file) and every way an agent reaches them: as a shell
command, as a function in Code Mode (`python3`, `node`), as a mount, and
through each access that manages tools. A folder holds one source or one
surface, and its files keep the schema of the runner that runs them.

| Folder                     | Runner                                                      | Covers                                                                 |
| -------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| [`mcp/`](mcp/)             | the battery (`runners/`)                                    | an MCP server as a command, in Code Mode and as a mount                |
| [`openapi/`](openapi/)     | the battery                                                 | an OpenAPI spec as a command and in Code Mode                          |
| [`script/`](script/)       | the runtime suite (`runtime/run.{py,ts}`, `runtime/cli.sh`) | script CLIs in Python and JavaScript                                   |
| [`functions/`](functions/) | the runtime suite                                           | functions files                                                        |
| [`code_mode/`](code_mode/) | the runtime suite                                           | installed tools as functions inside `python3` and `node`               |
| [`sources/`](sources/)     | the access suite (`access/run.py`)                          | adding, listing, searching, calling and removing tools on every access |

The battery runs `mcp/` and `openapi/` against the fakes in `server/mcp/` and
`server/openapi/`, through three doors each: built in code with a bearer
(`cli-mcp`, `cli-openapi`), through the YAML loader with a header
(`-yaml`), and with OAuth client credentials (`-oauth`). The runtime suite
names a suite here `<folder>/<name>` as it names its own, and
`runtime/check_partition.py` refuses a folder here that no runner claims.

| File                     | Pins                                                                                                                                                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp/cli.json`           | help, `man`, `man -k`, `man -f` and `type`; JSON and flag arguments, each refused input and its exit; `$ref` and `allOf` schemas; image results; resources and prompts subcommands; a reply past the cap; a profile that denies one tool; the token endpoint found through discovery           |
| `mcp/code_mode.json`     | a server's tools under their own names in `tool_search`; a call, its arguments, a failed call answered without raising; a tool the profile denies is neither bound nor found                                                                                                                   |
| `mcp/mount.json`         | a server's resources and skills as read-only files: `ls`, `cat`, `find`, `grep -r`, `stat`, `wc`, `head`, `tail`, `cp` out; each refused write and missing path                                                                                                                                |
| `mcp/skills.json`        | the same mount with `view: skills`: only the skills, from the mount's root                                                                                                                                                                                                                     |
| `openapi/cli.json`       | help and `man`; query, header, cookie, path and JSON-content parameters; whole, multipart and raw bodies; every paging style under `--page-all`; HTTP errors and redirects; a profile that denies a write; a refused OAuth grant                                                               |
| `openapi/code_mode.json` | operations as `mcp__<name>__<operation>`; a call with a query and with a body; an HTTP error and a refused grant answered without raising                                                                                                                                                      |
| `script/python.json`     | named by its head word; flags, its own help, config in the environment, piped stdin, two installs, a pinned runtime, run where the line places `python3` and refused (126) where it refuses it, no runtime exits 127; portable globals on pyodide and local                                    |
| `script/js.json`         | a JavaScript CLI on quickjs gets its name and flags; pinned to a Python runtime it exits 127                                                                                                                                                                                                   |
| `functions/file.json`    | each public function a subcommand and a function; sets, tuples, `Any`, empty lists and null; its own helpers kept; read with Python's grammar                                                                                                                                                  |
| `code_mode/calls.json`   | an installed CLI is a function inside `python3` and `node`: by default a result object that never raises, under `code_mode: claude_code` on `tools` and as a global with a failed call raised, calls made together, a profile that denies the command denying the function, `store` and `load` |
| `sources/access.json`    | the tool sources suite of the access corpus: add, list, search, call and remove, and the alias and operation gone after removal                                                                                                                                                                |
