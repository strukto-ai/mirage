# cli

Script CLIs: a program installed under a head word.

| File             | Pins                                                                                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `python.json`    | named by its head word; flags, its own help, config in the environment, piped stdin, two installs, a pinned runtime, run where the line places `python3` and refused (126) where it refuses it, no runtime exits 127; portable globals on pyodide and local                                                |
| `js.json`        | a JavaScript CLI on quickjs gets its name and flags; pinned to a Python runtime it exits 127                                                                                                                                                                                                               |
| `functions.json` | an installed CLI is a function inside `python3` and `node`: by default a result object that never raises, under `code_mode: claude_code` on `tools` and as a global with a failed call raised, calls made together, a profile that denies the command denying the function, a functions file's subcommands |
