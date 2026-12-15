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
from mirage.vfs.tencent import TencentConfig, TencentVFS

load_dotenv(".env.development")

config = TencentConfig(
    bucket=os.environ["COS_BUCKET"],  # name-APPID, e.g. my-bucket-1250000000
    region=os.environ["COS_REGION"],  # e.g. ap-guangzhou
    access_key_id=SecretStr(os.environ["COS_SECRET_ID"]),
    secret_access_key=SecretStr(os.environ["COS_SECRET_KEY"]),
)


async def main() -> None:
    vfs = TencentVFS(config)
    ws = Workspace({"/cos/": vfs}, mode=MountMode.READ)
    try:
        print(f"=== Tencent COS at {config.resolved_endpoint_url()} ===")

        r = await ws.shell("ls /cos/")
        print("ls /cos/:\n" + await r.stdout_str())

        r = await ws.shell("find /cos/ -name '*.json' | head -n 5")
        print("find *.json:\n" + await r.stdout_str())
    finally:
        await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
