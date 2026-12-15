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

from dotenv import load_dotenv
from pydantic import SecretStr

from mirage import MountMode, Workspace
from mirage.vfs.digitalocean import DigitalOceanConfig, DigitalOceanVFS

load_dotenv(".env.development")

config = DigitalOceanConfig(
    bucket=os.environ["DO_SPACE"],
    region=os.environ["DO_REGION"],  # e.g. nyc3
    access_key_id=SecretStr(os.environ["DO_ACCESS_KEY_ID"]),
    secret_access_key=SecretStr(os.environ["DO_SECRET_ACCESS_KEY"]),
)


async def main() -> None:
    vfs = DigitalOceanVFS(config)
    ws = Workspace({"/do/": vfs}, mode=MountMode.READ)
    try:
        print(
            f"=== DigitalOcean Spaces at {config.resolved_endpoint_url()} ==="
        )

        r = await ws.shell("ls /do/")
        print("ls /do/:\n" + await r.stdout_str())

        r = await ws.shell("find /do/ -name '*.json' | head -n 5")
        print("find *.json:\n" + await r.stdout_str())
    finally:
        await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
