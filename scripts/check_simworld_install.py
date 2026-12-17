# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import argparse
import os
import pathlib
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
TYPESCRIPT = ROOT / "world" / "typescript"
PYTHON = ROOT / "world" / "python"
NOTICES = (TYPESCRIPT / "THIRD_PARTY_NOTICES", PYTHON / "THIRD_PARTY_NOTICES")
SIMS = TYPESCRIPT / "src" / "sims"
TSC = ROOT / "typescript" / "node_modules" / "typescript7" / "bin" / "tsc"
LIMIT_SECONDS = 600

NODE_CHECK = """
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as client from '@struktoai/simworld/client'
const { Dataset, Trello, World, start } = client

async function serving(service, check) {
  const sim = await start(service)
  try {
    await check(sim)
  } finally {
    await sim.stop()
  }
}

const configs = Object.values(client)
  .filter(cls => cls?.prototype instanceof client.ServiceConfig)
  .map(cls => new cls())
const byName = new Map(configs.map(config => [config.service, config]))
for (const service of process.argv.slice(2)) {
  await serving(service, async sim => {
    if (service === 'wandb') {
      await fetch(`${sim.url}/_world/health`)
      return
    }
    const config = byName.get(service)
    if (!config) throw new Error('missing service class for ' + service)
    await using world = await new World({ [service]: config }).start()
    await world.reset()
  })
}
const root = mkdtempSync(join(tmpdir(), 'simworld-check-'))
const folder = join(root, 'trello')
mkdirSync(folder)
writeFileSync(join(folder, 'workspaces.jsonl'), '{"id": "w1", "name": "team"}\\n')
const plan = '{"id": "b1", "workspaceId": "w1", "name": "Plan"}\\n'
writeFileSync(join(folder, 'boards.jsonl'), plan)
const world = new World({
  trello: [
    new Trello(new Dataset(root).get(0), {account: 'eng'}),
    new Trello(folder, {account: 'ops'}),
  ],
})
await world.start()
const run = world.service('trello', {account: 'eng'})
const taken = await world.snapshot()
await run.state.update('boards', { where: { id: 'b1' }, values: { name: 'Roadmap' } })
const board = await run.raw.call('GET', '/boards/b1')
const ops = world.service('trello', {account: 'ops'})
const other = await ops.raw.call('GET', '/boards/b1')
if (other.name !== 'Plan') throw new Error('the edit reached another account')
await world.load(taken)
const loaded = await run.raw.call('GET', '/boards/b1')
await world.stop()
if (board.name !== 'Roadmap') throw new Error(`the board is named ${board.name}`)
if (loaded.name !== 'Plan') throw new Error(`the loaded board is named ${loaded.name}`)
"""

TYPES_CHECK = """
import {
  Data, Dataset, HuggingFace, Linear, Run, S3, Trello, World, command, start,
} from '@struktoai/simworld/client'
import type {
  ResetOptions,
  RunSnapshot,
  Sim,
  StartOptions,
  WorldOptions,
  Service,
  ResponseHandle,
  Where,
} from '@struktoai/simworld/client'

const where: Where = { id: ['b1'], name: 'Plan' }
const line: [string, string[]] = command('trello')
const options: StartOptions = { port: 0, env: { SIMWORLD_BIND_HOST: '127.0.0.1' } }
const starting: Promise<Sim> = start('trello', options)
const made: Promise<Run> = starting.then((sim) => sim.run({}, 'named'))
const reset: ResetOptions = { world: { boards: [] }, tenants: ['a'] }
const reloaded = made.then((run) => run.reset(reset))
const settings: WorldOptions = { name: 'named', accounts: { trello: ['a'] } }
declare const client: ConstructorParameters<typeof S3>[0]
const s3 = new Dataset('s3://bench/test', { connector: new S3(client) })
const hub = new Dataset('hf://datasets/team/bench', { connector: new HuggingFace() })
const world = new World({
  trello: new Trello(hub.get('test').get(0).get('trello')),
  linear: new Linear(new Data({ tables: { issues: [] } })),
}, settings)
const begun: Promise<World> = world.start()
const team: Service = world.service('trello', {account: 'a'})
const rule: Promise<ResponseHandle> = team.response(
  'GET', '/boards/:id', { status: 503, times: 2 },
)
const read: Promise<World> = World.read('world.json')
const stopped: Promise<void> = starting.then((sim) => sim.stop())
const url: Promise<string> = starting.then((sim) => sim.url)
const run = new Run('http://127.0.0.1:9', {})
const rows: Promise<Record<string, unknown>[]> = team.state.get('boards', where)
const changed: Promise<number> = run.changeRows('boards', where, { name: 'Roadmap' })
const kept: Promise<RunSnapshot> = run.snapshot()
const put: Promise<void> = kept.then((snapshot) => run.load(snapshot))
const taken: Promise<Record<string, RunSnapshot>> = world.snapshot()
const loaded: Promise<void> = taken.then((snapshot) => world.load(snapshot))
// @ts-expect-error a table is named by text, which only the package's own types say
void run.rows(7)
void [
  s3, line, made, reloaded, stopped, url, rows, changed, begun, rule, read, put, loaded,
]
"""

PYTHON_CHECK = """
import asyncio
import pathlib
import sys
import tempfile

import aiohttp
import simworld
from simworld import process


async def main() -> None:
    assert process.program() == ([process.node(), str(process.SERVER)], None)
    source = simworld.Dataset("team/bench", connector=simworld.HuggingFace())
    assert isinstance(source["test"][0], simworld.Dataset)
    assert callable(simworld.S3)
    configs = {
        cls.service: cls for cls in simworld.ServiceConfig.__subclasses__()
        if getattr(simworld, cls.__name__, None) is cls
    }
    async with aiohttp.ClientSession() as http:
        for service in sys.argv[1:]:
            sim = await simworld.start(service)
            try:
                if service == "wandb":
                    async with http.get(f"{sim.url}/_world/health"):
                        pass
                else:
                    async with simworld.World({service: configs[service]()}) as world:
                        await world.reset()
            finally:
                await sim.stop()
    folder = pathlib.Path(tempfile.mkdtemp()) / "trello"
    folder.mkdir()
    (folder / "workspaces.jsonl").write_text('{"id": "w1", "name": "team"}\\n')
    plan = '{"id": "b1", "workspaceId": "w1", "name": "Plan"}\\n'
    (folder / "boards.jsonl").write_text(plan)
    world = simworld.World(trello=[
        simworld.Trello(simworld.Dataset(folder.parent)[0], account="eng"),
        simworld.Trello(folder, account="ops"),
    ])
    await world.start()
    run = world.service("trello", account="eng")
    taken = await world.snapshot()
    await run.state.update("boards", where={"id": "b1"}, values={"name": "Roadmap"})
    board = await run.raw.call("GET", "/boards/b1")
    other = await world.service("trello", account="ops").raw.call("GET", "/boards/b1")
    assert other["name"] == "Plan", other
    await world.load(taken)
    loaded = await run.raw.call("GET", "/boards/b1")
    await world.stop()
    assert board["name"] == "Roadmap", board
    assert loaded["name"] == "Plan", loaded


asyncio.run(main())
"""


def run(
    argv: list[str], cwd: pathlib.Path, env: dict[str, str] | None = None
) -> str:
    """Run a command and answer what it printed, failing with its output.

    One still running after ``LIMIT_SECONDS`` fails too, and is killed
    with every process it started, so a sim that stopped answering cannot
    hold the job.

    Args:
        argv (list[str]): the program and its arguments.
        cwd (pathlib.Path): the folder it runs in.
        env (dict[str, str] | None): its environment; this process's if
            None.
    """
    process = subprocess.Popen(
        argv,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        out, err = process.communicate(timeout=LIMIT_SECONDS)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        out, err = process.communicate()
        sys.exit(
            f"{shlex.join(argv)} ran past {LIMIT_SECONDS} s in {cwd}\n"
            f"{out}{err}"
        )
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    if process.returncode != 0:
        sys.exit(
            f"{shlex.join(argv)} exited {process.returncode} in {cwd}\n"
            f"{out}{err}"
        )
    return out


def build() -> None:
    """Build the server both packages ship, and fail when the notices it
    writes are not the ones committed."""
    before = [path.read_text() for path in NOTICES]
    run(["node", "scripts/build.mjs"], TYPESCRIPT)
    stale = [
        str(path.relative_to(ROOT))
        for path, text in zip(NOTICES, before, strict=True)
        if path.read_text() != text
    ]
    if stale:
        sys.exit(
            f"{', '.join(stale)}: not what the bundle holds now; commit "
            "what `pnpm run build` in world/typescript wrote"
        )


def check_files(server: pathlib.Path) -> None:
    """Fail unless an installed server holds every file a sim reads beside
    its code: its schema, its README and what it captured.

    Args:
        server (pathlib.Path): the installed server's folder.
    """
    missing = sorted(
        str(path.relative_to(SIMS))
        for path in SIMS.rglob("*")
        if path.is_file()
        and path.suffix != ".ts"
        and not path.name.startswith(".")
        and not (server / "sims" / path.relative_to(SIMS)).is_file()
    )
    if missing:
        sys.exit(f"{server} holds no {', '.join(missing)}")


def check_npm(pnpm: list[str], tmp: pathlib.Path) -> pathlib.Path:
    """Pack the TypeScript package, install the tarball into an empty
    folder, and from there start every sim, run a rows call and type-check
    a program that imports the client. Answers the tarball.

    Args:
        pnpm (list[str]): the command that runs pnpm.
        tmp (pathlib.Path): a writable folder.
    """
    run([*pnpm, "pack", "--pack-destination", str(tmp)], TYPESCRIPT)
    [tarball] = tmp.glob("*.tgz")
    app = tmp / "node-app"
    app.mkdir()
    (app / "package.json").write_text('{"name": "app", "type": "module"}\n')
    run(
        [
            "npm",
            "install",
            str(tarball),
            "--offline",
            "--no-audit",
            "--no-fund",
        ],
        app,
    )
    check_files(app / "node_modules" / "@struktoai" / "simworld" / "dist")
    services = run(
        [str(app / "node_modules" / ".bin" / "simworld"), "list"], app
    ).split()
    if "trello" not in services:
        sys.exit(f"the installed command lists no trello: {services}")
    (app / "check.mjs").write_text(NODE_CHECK)
    run(["node", "check.mjs", *services], app)
    (app / "check.ts").write_text(TYPES_CHECK)
    run(
        [
            "node",
            str(TSC),
            "--noEmit",
            "--strict",
            "--target",
            "es2022",
            "--module",
            "nodenext",
            "--typeRoots",
            str(TYPESCRIPT / "node_modules" / "@types"),
            "--types",
            "node",
            "check.ts",
        ],
        app,
    )
    print(f"npm: {len(services)} sims serve, and the client's types check")
    return tarball


def check_wheel(tmp: pathlib.Path) -> list[pathlib.Path]:
    """Build the sdist and, from it, the wheel; install the wheel into a
    new environment and from there start every sim and run a rows call,
    on the Node the wheel depends on. Answers both artifacts.

    The wheel is built from the sdist, as an installer with no wheel to
    take builds it, so what the wheel serves is what the sdist holds.

    Args:
        tmp (pathlib.Path): a writable folder.
    """
    out = tmp / "python-dist"
    run(["uv", "build", "--out-dir", str(out), "."], PYTHON)
    [wheel] = out.glob("*.whl")
    [sdist] = out.glob("*.tar.gz")
    app = tmp / "python-app"
    app.mkdir()
    run(["uv", "venv", "--quiet", "--python", "3.12", ".venv"], app)
    python = app / ".venv" / "bin" / "python"
    run(
        [
            "uv",
            "pip",
            "install",
            "--quiet",
            "--python",
            str(python),
            str(wheel),
        ],
        app,
    )
    env = {
        name: value
        for name, value in os.environ.items()
        if name not in ("SIMWORLD_HOME", "SIMWORLD_NODE", "VIRTUAL_ENV")
    }
    said = (
        "import simworld.process as p; "
        "print(p.SERVER.parent, p.node(), sep='\\n')"
    )
    server, node = run([str(python), "-c", said], app, env).splitlines()
    check_files(pathlib.Path(server))
    cli = str(pathlib.Path(server) / "cli.mjs")
    services = run([node, cli, "list"], app).split()
    (app / "check.py").write_text(PYTHON_CHECK)
    run([str(python), "check.py", *services], app, env)
    print(f"wheel, built from the sdist: {len(services)} sims serve")
    return [wheel, sdist]


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fail unless simworld installs from its npm tarball "
        "and from its wheel, and serves every sim from each."
    )
    parser.add_argument(
        "--pnpm",
        default="pnpm",
        help="the command that runs pnpm, such as 'corepack pnpm'",
    )
    args = parser.parse_args()
    build()
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="simworld-install-"))
    try:
        artifacts = [check_npm(shlex.split(args.pnpm), tmp), *check_wheel(tmp)]
        gate = [sys.executable, "scripts/check_release_artifacts.py"]
        print(run([*gate, *map(str, artifacts)], ROOT), end="")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(
        "simworld installs from npm and from its wheel, and serves from both"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
