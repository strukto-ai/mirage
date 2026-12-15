import asyncio
import os
import uuid

from dotenv import load_dotenv
from pydantic import SecretStr

from mirage import MountMode, Workspace
from mirage.vfs.nextcloud import NextcloudConfig, NextcloudVFS

load_dotenv(".env.development")

config = NextcloudConfig(
    url=os.environ["NEXTCLOUD_URL"],
    username=os.environ.get("NEXTCLOUD_USERNAME"),
    password=SecretStr(os.environ["NEXTCLOUD_PASSWORD"])
    if "NEXTCLOUD_PASSWORD" in os.environ
    else None,
)
vfs = NextcloudVFS(config)
ws = Workspace({"/nc/": vfs}, mode=MountMode.WRITE)


async def main() -> None:
    print("=== ls /nc/ ===")
    r = await ws.shell("ls /nc/")
    print(await r.stdout_str())

    print("=== tree -L 2 /nc/ ===")
    r = await ws.shell("tree -L 2 /nc/")
    print(await r.stdout_str())

    print("=== find /nc/ -type f ===")
    r = await ws.shell("find /nc/ -type f")
    print(await r.stdout_str())

    print("=== stat /nc/ ===")
    r = await ws.shell("stat /nc/")
    print((await r.stdout_str()).strip())

    test_file = f"/nc/mirage-demo-{uuid.uuid4().hex[:8]}.txt"
    body = b"hello from mirage\nline two\nthird line\n"

    print(f"\n=== write {test_file} ===")
    await ws.vfs.write(test_file, body)
    print(f"  wrote {len(body)} bytes")

    print(f"\n=== cat {test_file} ===")
    r = await ws.shell(f"cat {test_file}")
    print(await r.stdout_str())

    print(f"=== wc -l {test_file} ===")
    r = await ws.shell(f"wc -l {test_file}")
    print((await r.stdout_str()).strip())

    print(f"=== head -n 2 {test_file} ===")
    r = await ws.shell(f"head -n 2 {test_file}")
    print(await r.stdout_str())

    print(f"=== grep line {test_file} ===")
    r = await ws.shell(f"grep line {test_file}")
    print(await r.stdout_str())

    print(f"=== sort {test_file} | uniq ===")
    r = await ws.shell(f"sort {test_file} | uniq")
    print(await r.stdout_str())

    print(f"=== cat {test_file} | tr a-z A-Z ===")
    r = await ws.shell(f"cat {test_file} | tr a-z A-Z")
    print(await r.stdout_str())

    print(f"=== sha256sum {test_file} ===")
    r = await ws.shell(f"sha256sum {test_file}")
    print((await r.stdout_str()).strip())

    print(f"\n=== rm {test_file} ===")
    r = await ws.shell(f"rm {test_file}")
    print(f"  exit={r.exit_code}")

    print(f"=== stat {test_file} (expect failure) ===")
    r = await ws.shell(f"stat {test_file}")
    print(
        f"  exit={r.exit_code}  stderr={(await r.stderr_str()).strip()[:80]}"
    )
    await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
