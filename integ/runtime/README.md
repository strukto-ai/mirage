# Runtime

These suites run what mirage hands to a runtime against mirage mounts: a
guest program (Python on monty, wasi, pyodide and local, JavaScript on
quickjs), a whole line (the sandboxes), or a program the runner runs in its
own process through the SDK's entry point (`host`). Every case runs through `run.py`
(the python host), `run.ts` (the typescript host) and `cli.sh` (both CLIs
and their daemons).

## Layout

A folder is a topic or a runtime, the way `integ/vfs/` keeps a folder per
topic or backend:

- A **topic folder** holds cases several runtimes share. Each case lists
  them in `runtimes`, and the runners run it once per runtime.
- A **runtime folder** holds what only that runtime has.

Each folder's README lists what its files cover and where a runtime
differs.

| Folder                                 | Kind    | Covers                                                                                            |
| -------------------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| [`open/`](open/)                       | topic   | open modes `r`, `r+`, `w`, `w+`, `a`, `a+`, `x`, malformed modes, paths outside the view          |
| [`read/`](read/)                       | topic   | whole-file and line reads, seek and ranged reads                                                  |
| [`write/`](write/)                     | topic   | writes through each API, `pwrite`, `truncate`, files left open at exit, read-only and root mounts |
| [`dir/`](dir/)                         | topic   | listing, `mkdir`, `rmdir`, glob and walk                                                          |
| [`path/`](path/)                       | topic   | stat, rename, unlink, symlinks, hard links, times and modes, xattrs, the working directory        |
| [`program/`](program/)                 | topic   | what one program gets: argv, output streams, eval                                                 |
| [`sandbox/`](sandbox/)                 | topic   | the whole-line entry point every sandbox shares                                                   |
| [`routing/`](routing/)                 | topic   | how a line reaches a runtime                                                                      |
| [`policy/`](policy/)                   | topic   | route policy, hooks and output limits                                                             |
| [`config/`](config/)                   | topic   | runtime names, config fields and captures that are refused                                        |
| [`cli/`](cli/)                         | topic   | script CLIs in Python and JavaScript                                                              |
| [`backend/`](backend/)                 | topic   | guest reads and writes on real redis, S3 and MongoDB                                              |
| [`facade/`](facade/)                   | topic   | the SDK file API (`ws.vfs`)                                                                       |
| [`monty/`](monty/)                     | runtime | Monty's invocation, argv, streams, policy and Python surface                                      |
| [`monty_remote/`](monty_remote/)       | runtime | Monty on a remote server: mounts, env, a timeout, an unreachable server                           |
| [`wasi/`](wasi/)                       | runtime | CPython on WASI: import paths                                                                     |
| [`pyodide/`](pyodide/)                 | runtime | Pyodide's mounts, streams, environment, tracebacks and flags                                      |
| [`quickjs/`](quickjs/)                 | runtime | QuickJS invocation, printing, argv and async jobs                                                 |
| [`local/`](local/)                     | runtime | the host's own interpreter                                                                        |
| [`workspace/`](workspace/)             | runtime | the in-mirage runtime: captures, lockdown, listings                                               |
| [`host/`](host/)                       | runtime | the SDK's in-process entry point: `with ws:` and `patchNodeFs`                                    |
| [`sandlock/`](sandlock/)               | runtime | Landlock limits on a host process                                                                 |
| [`apple_container/`](apple_container/) | runtime | Apple's container: stderr, the session env, an unserved cwd                                       |
| [`microsandbox/`](microsandbox/)       | runtime | microsandbox: an unserved cwd and real-guest checks                                               |
| [`e2b/`](e2b/)                         | scripts | manual checks against a live E2B sandbox, not run by the runners                                  |

## Runtimes

| Runtime                                            | Python host                                   | TypeScript host                                |
| -------------------------------------------------- | --------------------------------------------- | ---------------------------------------------- |
| monty                                              | `pydantic_monty`, file calls via OS callbacks | `@pydantic/monty`, file calls via OS callbacks |
| wasi                                               | CPython built for WASI, in wasmtime           | not on this host                               |
| pyodide                                            | not on this host                              | Pyodide, Emscripten FS with a journal          |
| quickjs                                            | `qjs` from quickjs-ng built for WASI          | the same, in a worker                          |
| local                                              | the host's `python3`                          | the host's `python3`                           |
| host                                               | the runner itself, inside `with ws:`          | the runner itself, under `patchNodeFs`         |
| sandlock                                           | host `python3` and `node` under Landlock      | the same                                       |
| docker, ssh, smolvm, microsandbox, apple_container | whole lines in a box the user runs            | the same                                       |
| e2b                                                | whole lines in an E2B sandbox                 | not run here (below)                           |

The e2b variants run on the python host only. E2B's sandbox proxy now and
then closes its connection to envd while a command's output is still
streaming and answers `unavailable ... ended before the stream completed`;
only the JS SDK's traffic trips it, with or without mirage in between, so
the typescript runners leave e2b out of their runtime tables.

`host` patches the runner's own process for a program's run, which is safe
because the runners run one case at a time. No CLI reaches a process's own
`open`, so cli.sh has no `host` row.

## How a case reads

- `runtimes` lists the runtimes a shared case runs on; each becomes the
  variant `<case>@<runtime>`, left out on a host that lacks the runtime.
- A step gives its guest code once per language: `program` (inline, run as
  `python3 -c` or `node -e`), `script` (a file under
  `integ/fixtures/runtime/`, in the folder of the same topic) or `command`
  (a whole line). A step without the runtime's language is left out of that
  variant. A sandbox runs the plain lines. The host entry point's language is
  `python` on the python host and `node` on the typescript host: node's own
  `fs`, where `js` is QuickJS's `std` and `os`.
- `entry` narrows a runtime's captures or adds to its config for one case;
  the runners hold each runtime's base entry (a sandbox's container, host or
  sandbox id comes from the job's environment).
- `expect` is the shared answer, CPython's on Linux. A step whose program
  differs by language may key `expect` by language too, as `program` is:
  `{"python": {...}, "js": {...}}`, and then must hold every language the
  step runs in. `expect_on` overrides it by `runtime`,
  `runtime@host`, `backend` or `runtime@backend`. Every override is a
  recorded difference, named in the folder's README.
- `same_as_bash` on a step expects what plain bash on the docker machine
  answers the same line, which the runner runs there once through
  `docker exec`, so the step fails on any difference between Mirage and the
  machine's own bash. Plain bash runs each such step in a shell of its own,
  so it carries nothing from the steps before it.
- `pause_box` pauses the docker machine with `docker pause`, from outside
  Mirage, so the next lines find it asleep. A case that pauses it ends on a
  line that wakes it, so the cases after it find it running.
- `profile` gives the default session a profile from that step on. A
  world's `profiles` apply before its files are seeded, so a case that
  hides a seeded file sets it as a step.
- `parallel` holds steps that run at once, each on a session of its own;
  each is checked against its own `expect` once all have ended. A branch
  cannot check the op log, which holds every branch's ops.
- `backends` repeats a case over `ram`, `disk`, `ssh`, `s3`, `gdrive` and `redis`.
  Each Drive mount gets its own run on the Google Workspace fake at `GWS_URL`.
  The other mounts get their own key space or directory. `ssh` mounts a fresh
  directory on the ssh runtime's box over SFTP. `<backend>+cache` serves
  repeat reads from the workspace file cache, as `s3` does already; its
  `expect_on` takes the backend's entry, then its own.
- A runtime the hosted runners cannot give every job (e2b, smolvm,
  microsandbox, apple_container, kubernetes, sandlock) is skipped when its requirement is unmet, even
  under `INTEG_RUNTIME_STRICT=1`.

## Running

A suite is named by its path without `.json`; a folder name runs every
suite in it.

```bash
./python/.venv/bin/python integ/runtime/run.py open read/pread
```

```bash
cd integ && pnpm exec tsx runtime/run.ts open read/pread
```

```bash
bash integ/runtime/cli.sh python/.venv/bin/mirage "node typescript/packages/cli/dist/bin/mirage.js" open
```

`INTEG_RUNTIMES=e2b` keeps only the named runtimes' variants (comma
separated); CI's `integ-sandboxes` job runs `sandbox` with
`e2b,microsandbox,kubernetes`.

| Needs                                        | For                                                 |
| -------------------------------------------- | --------------------------------------------------- |
| `MIRAGE_WASI_HOME`                           | wasi                                                |
| `MIRAGE_QUICKJS_HOME`                        | quickjs on the python host                          |
| `S3_ENDPOINT`                                | `s3` variants and `backend/` on the typescript host |
| `REDIS_URL`                                  | `redis` variants and `backend/redis.json`           |
| `MONGODB_URI`                                | `backend/mongodb.json`                              |
| `MIRAGE_INTEG_DOCKER_CONTAINER`              | docker                                              |
| `MIRAGE_INTEG_DOCKER_SECOND_CONTAINER`       | `sandbox/captures.json`: a pid two machines share   |
| `MIRAGE_INTEG_SSH_HOST`, `_USERNAME`, `_KEY` | ssh, and the `ssh` variants                         |
| `MIRAGE_INTEG_E2B_SANDBOX`                   | e2b                                                 |
| `MIRAGE_INTEG_BOX_MOUNTS`                    | `sandbox/mounts.json`: sshfs, FUSE, `/boxdata`      |
| `MIRAGE_INTEG_SMOLVM_MACHINE`                | smolvm                                              |
| `MIRAGE_INTEG_MICROSANDBOX_SANDBOX`          | microsandbox                                        |
| `MIRAGE_INTEG_APPLE_CONTAINER`               | apple_container                                     |
| `MIRAGE_INTEG_KUBERNETES_POD`                | kubernetes                                          |
| `MIRAGE_INTEG_SANDLOCK`                      | sandlock                                            |

CI starts both runners behind the CLI runner's step (`parallel.sh`). Once
that step ends, each runner still at work gets a helper per spare core
(`INTEG_RUNTIME_HELPERS` sets another count): the same runner under
`INTEG_RUNTIME_HELPER=1`. A host's runners share the folder
`INTEG_RUNTIME_CLAIMS` names, and a case runs in the one that makes its
directory there first. A helper takes only a case that shares nothing with
another (in-process machines, mounts under the run's own name), so the
rest still run one at a time.

With `INTEG_RUNTIME_STRICT=1` an unmet requirement fails instead of
skipping. `MIRAGE_INTEG_BOX_MOUNTS` says the docker, e2b, microsandbox or
kubernetes guest has sshfs, FUSE, and a mount of its own at `/boxdata` holding `own.txt`
(`box`).
