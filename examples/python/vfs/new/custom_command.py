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
import tempfile
from pathlib import Path

from mirage import (
    RAMVFS,
    SPECS,
    BackendClient,
    Context,
    DiskVFS,
    IOResult,
    MountMode,
    PathSpec,
    Workspace,
    command,
)


@command("greet", vfs=["ram", "disk"], spec=SPECS["cat"])
async def greet(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes, IOResult]:
    targets = ", ".join(path.virtual for path in paths)
    return (
        f"hello from {type(client).__name__}: {targets}\n".encode(),
        IOResult(),
    )


async def main() -> None:
    with tempfile.TemporaryDirectory() as root:
        (Path(root) / "note.txt").write_text("disk file\n")
        ws = Workspace(
            {"/ram/": RAMVFS(), "/disk/": DiskVFS(root)}, mode=MountMode.WRITE
        )
        try:
            await ws.vfs.write("/ram/note.txt", b"ram file\n")
            for prefix in ("/ram/", "/disk/"):
                ws.mount(prefix).register_commands([greet])
                result = await ws.shell(f"greet {prefix}note.txt")
                print(await result.stdout_str(), end="")
        finally:
            await ws.close()


if __name__ == "__main__":
    with asyncio.Runner() as runner:
        runner.run(main())
