import asyncio
import os
import shlex
import uuid

from dotenv import load_dotenv
from pydantic import SecretStr

from mirage import MountMode, Workspace
from mirage.vfs.sharepoint import SharePointConfig, SharePointVFS

load_dotenv(".env.development")

config = SharePointConfig(
    access_token=SecretStr(os.environ["MS_GRAPH_DRIVE_TOKEN"])
)


async def show(ws: Workspace, command: str) -> list[str]:
    """Print a command and its output, and return the output's lines."""
    print(f"\n$ {command}")
    result = await ws.shell(command)
    text = await result.stdout_str()
    print(text or await result.stderr_str(), end="")
    return text.splitlines()


async def main() -> None:
    ws = Workspace(
        {"/sharepoint/": SharePointVFS(config)}, mode=MountMode.WRITE
    )
    try:
        # Sites at the top, their document libraries below, then files.
        sites = await show(ws, "ls /sharepoint")
        if not sites:
            raise RuntimeError("the token reaches no SharePoint site")
        site = f"/sharepoint/{sites[0]}"
        libraries = await show(ws, f"ls {shlex.quote(site)}")
        if not libraries:
            raise RuntimeError(f"{site} has no document library")
        library = f"{site}/{libraries[0]}"
        await show(ws, f"ls -l {shlex.quote(library)}")

        name = f"mirage-example-{uuid.uuid4().hex[:8]}.txt"
        path = shlex.quote(f"{library}/{name}")
        await show(ws, f"echo 'hello from mirage' > {path} && cat {path}")
        await show(ws, f"wc -c {path}")
        await show(ws, f"rm {path}")
    finally:
        await ws.close()


asyncio.run(main())
