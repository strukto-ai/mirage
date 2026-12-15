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

import asyncio
import os
import shlex

from dotenv import load_dotenv
from pydantic import SecretStr

from mirage import IOResult, MountMode, Workspace
from mirage.vfs.databricks_volume import (
    DatabricksVolumeConfig,
    DatabricksVolumeVFS,
)

load_dotenv(".env.development")

config = DatabricksVolumeConfig(
    catalog=os.environ["DATABRICKS_VOLUME_CATALOG"],
    schema=os.environ["DATABRICKS_VOLUME_SCHEMA"],
    volume=os.environ["DATABRICKS_VOLUME_NAME"],
    root_path=os.environ.get("DATABRICKS_VOLUME_ROOT_PATH", "/"),
    host=os.environ["DATABRICKS_HOST"],
    token=SecretStr(os.environ["DATABRICKS_TOKEN"]),
)
vfs = DatabricksVolumeVFS(config=config)


async def _run(ws: Workspace, cmd: str) -> IOResult:
    print(f"\n>>> {cmd}")
    result = await ws.shell(cmd)
    stdout = (await result.stdout_str()).strip()
    stderr = (await result.stderr_str()).strip()
    if stdout:
        for line in stdout.splitlines()[:12]:
            print(f"  {line[:140]}")
        if len(stdout.splitlines()) > 12:
            print(f"  ... ({len(stdout.splitlines())} lines total)")
    if stderr:
        print(f"  [stderr] {stderr[:140]}")
    if not stdout and not stderr:
        print(f"  (empty, exit={result.exit_code})")
    return result


async def main() -> None:
    ws = Workspace({"/dbx/": vfs}, mode=MountMode.READ)

    print("=== not-found errors show the full virtual path ===")
    for cmd in (
        "cat /dbx/__nf_missing__.txt",
        "head /dbx/__nf_missing__.txt",
        "stat /dbx/__nf_missing__.txt",
    ):
        result = await ws.shell(cmd)
        print(f"$ {cmd}")
        print(
            f"  exit={result.exit_code}  {(await result.stderr_str()).strip()}"
        )

    await _run(ws, "ls /dbx/")
    await _run(ws, "tree -L 2 /dbx/")
    await _run(ws, 'find /dbx/ -name "*.md"')

    target = os.environ.get("DATABRICKS_VOLUME_SAMPLE_FILE")
    if target:
        await _run(ws, f"stat {shlex.quote(target)}")
        await _run(ws, f"head -n 20 {shlex.quote(target)}")
        await _run(ws, f"grep -n TODO {shlex.quote(target)}")
    else:
        print("\nSet DATABRICKS_VOLUME_SAMPLE_FILE to run file reads.")
    await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
