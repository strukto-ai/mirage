# TypeScript examples

Runnable scripts, laid out like the docs: `vfs/` holds one directory per
backend and `vfs/new/` the custom-VFS examples, `agents/` one per agent
framework, `runtime/` the Pyodide runtime and `machine/` one directory
per machine provider, and `core/`, `cli/`, `policy/`, `configuration/`,
`integration/`, `notifications/` and `fuse/` match the docs sections of the
same name.
Browser examples live in `examples/browser/`. The examples import the
workspace packages from `typescript/`, so rebuild those dists first:

```bash
cd typescript && pnpm --filter @struktoai/mirage-core build && pnpm --filter @struktoai/mirage-node build
cd ../examples/typescript && pnpm install && pnpm exec tsx vfs/s3/s3.ts
```

Naming: `<backend>.ts` uses the command surface. `vfs/ram/` shows the other two
as well, which work the same on every backend: `ram_fuse.ts` adds a kernel
mount, `ram_vfs.ts` stays fully virtual.

## Code Mode

The [weather script](tools/code_mode.ts) discovers a local MCP tool,
requests two temperatures in parallel and reads the saved values in a
second call. Use Node.js 24 and point `MIRAGE_QUICKJS_HOME` at the folder
containing `qjs-wasi.wasm` or put the file in `.cache/quickjs`. From the
repository root, run

```bash
node --experimental-strip-types examples/typescript/tools/code_mode.ts
```

The script also connects to DeepWiki to read a public repository outline. The
[Python script](../tools/code_mode.py) and [notebook](../tools/code_mode.ipynb)
use the same weather data. No API key is required.

## Mount backends: fuse vs fskit

Apple has deprecated third-party kernel extensions; on Apple Silicon the
macFUSE kext already needs a reduced-security boot and admin approval, and
future macOS releases are expected to stop loading it entirely. FSKit
(macOS 15.4+) is Apple's supported userspace replacement, and macFUSE 5.x
serves the same libfuse API through it, so `backend: 'fskit'` keeps real
mounts working on Macs where the kext is blocked.

```mermaid
flowchart LR
    A[cat /Volumes/.../file] --> K[kernel VFS]
    K -->|backend=fuse| X[macFUSE kext] --> L[libfuse]
    K -->|backend=fskit| F[fskitd + macFUSE FSKit module] --> L
    L --> M[MirageFS] --> R[vfs]
```

Same upper half either way; only the kernel-to-userspace hop changes.

Two FUSE rules here: never touch your own mountpoint synchronously (the
mount is served by this process's event loop; probe from a child process,
see `fuse/helper.ts`), and treat fskit as read-mostly and experimental
(`create`/`mkdir`/`rename` return ENOSYS, and one test run wedged on a
write). `fuse/fskit.ts` demonstrates it; details in
`docs/typescript/setup/fuse.mdx`.
