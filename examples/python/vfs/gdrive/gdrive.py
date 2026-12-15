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

from mirage import MountMode, Workspace
from mirage.commands.cli.builtin.gws import GWS
from mirage.vfs.gdrive import GoogleDriveConfig, GoogleDriveVFS

load_dotenv(".env.development")

config = GoogleDriveConfig(
    client_id=os.environ["GOOGLE_CLIENT_ID"],
    client_secret=SecretStr(os.environ["GOOGLE_CLIENT_SECRET"]),
    refresh_token=SecretStr(os.environ["GOOGLE_REFRESH_TOKEN"]),
)
vfs = GoogleDriveVFS(config=config)


async def main() -> None:
    ws = Workspace({"/gdrive": vfs}, mode=MountMode.WRITE)
    try:
        await explore(ws)
    finally:
        await ws.close()


async def explore(ws: Workspace) -> None:
    # The gws verbs are a CLI install, separate from the mounts.
    ws.register_cli("gws", GWS, config)

    print("=== not-found errors show the full virtual path ===")
    for cmd in (
        "cat /gdrive/__nf_missing__.txt",
        "head /gdrive/__nf_missing__.txt",
        "stat /gdrive/__nf_missing__.txt",
    ):
        result = await ws.shell(cmd)
        print(f"$ {cmd}")
        print(
            f"  exit={result.exit_code}  {(await result.stderr_str()).strip()}"
        )

    print("=== ls /gdrive/ ===")
    result = await ws.shell("ls /gdrive/")
    print(await result.stdout_str())

    entries = (await result.stdout_str()).strip().splitlines()
    if not entries:
        print("No files")
        return
    first = entries[0]

    print(f"=== stat /gdrive/{first} ===")
    result = await ws.shell(f"stat {shlex.quote(f'/gdrive/{first}')}")
    print(await result.stdout_str())

    if first.endswith("/"):
        print(f"=== ls /gdrive/{first} ===")
        result = await ws.shell(f"ls {shlex.quote(f'/gdrive/{first}')}")
        print(await result.stdout_str())
        sub_entries = (await result.stdout_str()).strip().splitlines()
        if sub_entries:
            sub = sub_entries[0]
            if not sub.endswith("/"):
                print(f"=== cat /gdrive/{first}{sub} ===")
                result = await ws.shell(
                    f"cat {shlex.quote(f'/gdrive/{first}{sub}')}"
                )
                print((await result.stdout_str())[:500])

    print("=== tree -L 1 /gdrive/ ===")
    result = await ws.shell("tree -L 1 /gdrive/")
    print(await result.stdout_str())

    print("=== find /gdrive/ -name '*.gdoc.json' | head -n 5 ===")
    result = await ws.shell("find /gdrive/ -name '*.gdoc.json' | head -n 5")
    print(await result.stdout_str())

    gdoc_files = (await result.stdout_str()).strip().splitlines()
    if gdoc_files:
        gdoc = gdoc_files[0]
        print(f"=== cat {gdoc} | jq .title ===")
        result = await ws.shell(f'cat {shlex.quote(gdoc)} | jq ".title"')
        print(await result.stdout_str())

        print(f"=== head -n 3 {gdoc} ===")
        result = await ws.shell(f"head -n 3 {shlex.quote(gdoc)}")
        print(await result.stdout_str())

        print(f"=== head -c 150 {gdoc} ===")
        result = await ws.shell(f"head -c 150 {shlex.quote(gdoc)}")
        print(await result.stdout_str())

        print(f"=== wc {gdoc} ===")
        result = await ws.shell(f"wc {shlex.quote(gdoc)}")
        print(await result.stdout_str())

        print(f"=== basename {gdoc} ===")
        result = await ws.shell(f"basename {shlex.quote(gdoc)}")
        print(await result.stdout_str())

        print(f"=== dirname {gdoc} ===")
        result = await ws.shell(f"dirname {shlex.quote(gdoc)}")
        print(await result.stdout_str())

        print(f"=== tail -n 3 {gdoc} ===")
        result = await ws.shell(f"tail -n 3 {shlex.quote(gdoc)}")
        print(await result.stdout_str())

        print(f"=== nl {gdoc} ===")
        result = await ws.shell(f"nl {shlex.quote(gdoc)}")
        print((await result.stdout_str())[:300])

        print(f"=== grep title {gdoc} ===")
        result = await ws.shell(f"grep title {shlex.quote(gdoc)}")
        print((await result.stdout_str())[:300])

        print(f"=== rg title {gdoc} ===")
        result = await ws.shell(f"rg title {shlex.quote(gdoc)}")
        print((await result.stdout_str())[:300])

        print(f"=== cut -c 1-40 {gdoc} ===")
        result = await ws.shell(f"cut -c 1-40 {shlex.quote(gdoc)}")
        print((await result.stdout_str())[:300])

        print(f"=== sed -n 2p {gdoc} ===")
        result = await ws.shell(f"sed -n 2p {shlex.quote(gdoc)}")
        print((await result.stdout_str())[:300])

        print(f"=== sed s/title/TITLE/g {gdoc} ===")
        result = await ws.shell(f'sed "s/title/TITLE/g" {shlex.quote(gdoc)}')
        print((await result.stdout_str())[:300])

        print(f"=== realpath {gdoc} ===")
        result = await ws.shell(f"realpath {shlex.quote(gdoc)}")
        print(await result.stdout_str())

    # Slides and Sheets render to their own JSON shapes in the same tree.
    gslide = next((e for e in entries if e.endswith(".gslide.json")), None)
    if gslide:
        print(f"=== jq .title /gdrive/{gslide} ===")
        result = await ws.shell(
            f'jq ".title" {shlex.quote(f"/gdrive/{gslide}")}'
        )
        print(await result.stdout_str())

        print(f"=== jq '.slides | length' /gdrive/{gslide} ===")
        result = await ws.shell(
            f'jq ".slides | length" {shlex.quote(f"/gdrive/{gslide}")}'
        )
        print(await result.stdout_str())

    gsheet = next((e for e in entries if e.endswith(".gsheet.json")), None)
    if gsheet:
        print(f"=== jq .properties.title /gdrive/{gsheet} ===")
        result = await ws.shell(
            f'jq ".properties.title" {shlex.quote(f"/gdrive/{gsheet}")}'
        )
        print(await result.stdout_str())

    print("=== gws docs documents create ===")
    result = await ws.shell(
        "gws docs documents create"
        ' --json \'{"title": "Test from MIRAGE gdrive"}\''
    )
    print((await result.stdout_str())[:300])

    print("=== gws sheets spreadsheets create ===")
    result = await ws.shell(
        "gws sheets spreadsheets create"
        ' --json \'{"properties": {"title": "Test Sheet from gdrive"}}\''
    )
    print((await result.stdout_str())[:300])


if __name__ == "__main__":
    asyncio.run(main())
