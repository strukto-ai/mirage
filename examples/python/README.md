# Python examples

Runnable scripts, laid out like the docs: `vfs/` holds one directory per
backend and `vfs/new/` the custom-VFS examples, `agents/` one per agent
framework, `machine/` one per machine provider, `search/` an MCP vs
CLI search benchmark, and `core/`, `cli/`, `policy/`, `configuration/`,
`integration/`, `notifications/` and `fuse/` match the docs sections of the
same name. Run them from the repo root with the venv interpreter so
`.env.development` resolves:

```bash
./python/.venv/bin/python examples/python/vfs/s3/s3.py
```

Naming: `<backend>.py` uses the command surface. `vfs/ram/` shows the other two
as well, which work the same on every backend: `ram_fuse.py` adds a kernel
mount, `ram_vfs.py` stays fully virtual.

## Code Mode

[Trace an agent turn](tools/trace_code_mode.py) through Monty, a host
tool and a local HTTP service. After the turn ends and the workspace
closes, it flushes a batch to an in-memory exporter and checks that
both service requests arrived under the original agent trace. The repo's
development environment includes the OpenTelemetry SDK.

```bash
./python/.venv/bin/python examples/python/tools/trace_code_mode.py
```

The [notebook](../tools/code_mode.ipynb) and [script](../tools/code_mode.py)
use MCP tools through Code Mode with no CLI registration or data mounts.
They discover `get_weather` on a local server and read a public repository
outline from DeepWiki. The [TypeScript example](../typescript/tools/code_mode.ts)
does the same. No API key is required. To run offline, set
`USE_DEEPWIKI = False` in the notebook.

```bash
uv run --project python --extra monty python examples/tools/code_mode.py
uv run --project python --extra monty --extra quickjs --with jupyterlab jupyter lab examples/tools/code_mode.ipynb
```

The benchmark setup is separate. With Git, Node.js and npm installed, run
`bash examples/tools/setup_vfsbench.sh` once. It caches the pinned VFSBench
tasks, MCP-Atlas data, native MCP filesystem server and QuickJS in `.cache/`.

The [OpenAI Agents SDK benchmark](agents/openai_agents/code_mode_benchmark.py)
makes billable calls with `OPENAI_API_KEY` from `.env.development`. Start
with one trial from the repository root.

```bash
uv run --project python --extra quickjs --extra openai --extra dotenv \
  python examples/python/agents/openai_agents/code_mode_benchmark.py \
  --models gpt-6-luna --tasks fantasy-sports-average --arms mirage
```

Use `--arms direct mirage codex` to compare native SDK MCP, Mirage Code Mode
and the Codex CLI (tested with 0.165.0). Codex keeps its built-in instructions
and starts in an empty directory with shell and web search disabled.

For all eight questions, replace the filters above with
`--all-tasks --arms direct mirage codex`. This runs 48 billable trials on
GPT-6 Luna and GPT-6.2 Sol at maximum reasoning. All clients use the same
eight CSVs. Five questions also need general knowledge. Local checks compare
key facts with the reference answers.

Check `.cache/code-mode-benchmark.json` for the answers and estimated USD.
Reasoning tokens are included in the output cost.

## Mount backends: fuse vs fskit

Apple has deprecated third-party kernel extensions; on Apple Silicon the
macFUSE kext already needs a reduced-security boot and admin approval, and
future macOS releases are expected to stop loading it entirely. FSKit
(macOS 15.4+) is Apple's supported userspace replacement, and macFUSE 5.x
can serve the same libfuse API through it. `backend=fskit` is mirage's path
to keep real mounts working on Macs where the kext is blocked.

```mermaid
flowchart LR
    A[cat /Volumes/.../file] --> K[kernel VFS]
    K -->|backend=fuse| X[macFUSE kext] --> L[libfuse]
    K -->|backend=fskit| F[fskitd + macFUSE FSKit module] --> L
    L --> M[MirageFS] --> R[vfs]
```

Same upper half either way; only the kernel-to-userspace hop changes.
Trade-off: fskit mounts live under `/Volumes` and need exact file sizes
(no `direct_io`), so API-backed mounts are refused. The full write
surface works (via `mirage/fuse/darwin.py`). `fuse/fskit.py` demonstrates
all of it; details in `docs/python/setup/fuse.mdx`.
