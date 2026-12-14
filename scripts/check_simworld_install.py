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
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
TYPESCRIPT = ROOT / "world" / "typescript"
PYTHON = ROOT / "world" / "python"
NOTICES = (TYPESCRIPT / "THIRD_PARTY_NOTICES", PYTHON / "THIRD_PARTY_NOTICES")

NODE_CHECK = """
import { spawn } from 'node:child_process'
import { Run, command } from '@struktoai/simworld/client'

const [program, args] = command('trello')
const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'inherit'] })
try {
  const said = await new Promise((ok) => child.stdout.once('data', ok))
  const line = String(said).trim()
  const run = new Run(line.split('=')[1], {})
  await run.replaceRows({
    workspaces: [{ id: 'w1', name: 'team' }],
    boards: [{ id: 'b1', workspaceId: 'w1', name: 'Plan' }],
  })
  await run.changeRows('boards', { id: 'b1' }, { name: 'Roadmap' })
  const board = await run.call('GET', '/boards/b1')
  await run.close()
  if (board.name !== 'Roadmap') throw new Error(`the board is named ${board.name}`)
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill()
    await new Promise((gone) => child.once('exit', gone))
  }
}
"""

PYTHON_CHECK = """
import asyncio

import simworld
from simworld import process


async def main() -> None:
    assert process.program() == ([process.node(), str(process.SERVER)], None)
    with simworld.serve("trello") as origin:
        run = simworld.Run(origin, {})
        await run.replace_rows(
            {
                "workspaces": [{"id": "w1", "name": "team"}],
                "boards": [{"id": "b1", "workspaceId": "w1", "name": "Plan"}],
            }
        )
        await run.change_rows("boards", {"id": "b1"}, {"name": "Roadmap"})
        board = await run.call("GET", "/boards/b1")
        await run.close()
    assert board["name"] == "Roadmap", board


asyncio.run(main())
"""


def run(
    argv: list[str], cwd: pathlib.Path, env: dict[str, str] | None = None
) -> str:
    """Run a command and answer what it printed, failing with its output.

    Args:
        argv (list[str]): the program and its arguments.
        cwd (pathlib.Path): the folder it runs in.
        env (dict[str, str] | None): its environment; this process's if
            None.
    """
    done = subprocess.run(
        argv, cwd=cwd, env=env, capture_output=True, text=True, check=False
    )
    if done.returncode != 0:
        sys.exit(
            f"{shlex.join(argv)} exited {done.returncode} in {cwd}\n"
            f"{done.stdout}{done.stderr}"
        )
    return done.stdout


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


def check_npm(pnpm: list[str], tmp: pathlib.Path) -> pathlib.Path:
    """Pack the TypeScript package, install the tarball into an empty
    folder and serve a sim from there. Answers the tarball.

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
    listed = run(
        [str(app / "node_modules" / ".bin" / "simworld"), "list"], app
    )
    if "trello" not in listed.split():
        sys.exit(f"the installed command lists no trello: {listed}")
    (app / "check.mjs").write_text(NODE_CHECK)
    run(["node", "check.mjs"], app)
    return tarball


def check_wheel(tmp: pathlib.Path) -> list[pathlib.Path]:
    """Build the wheel and the sdist, install the wheel into a new
    environment and serve a sim from there, on the Node the wheel depends
    on. Answers both artifacts.

    Args:
        tmp (pathlib.Path): a writable folder.
    """
    out = tmp / "python-dist"
    run(
        ["uv", "build", "--wheel", "--sdist", "--out-dir", str(out), "."],
        PYTHON,
    )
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
    (app / "check.py").write_text(PYTHON_CHECK)
    env = {
        name: value
        for name, value in os.environ.items()
        if name not in ("SIMWORLD_HOME", "SIMWORLD_NODE", "VIRTUAL_ENV")
    }
    run([str(python), "check.py"], app, env)
    return [wheel, sdist]


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fail unless simworld installs from its npm tarball "
        "and from its wheel, and serves a sim from each."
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
