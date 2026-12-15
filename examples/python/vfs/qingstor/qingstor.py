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
from mirage.vfs.qingstor import QingStorConfig, QingStorVFS

load_dotenv(".env.development")

# NOTE: QingStor's S3-compatible endpoint is less standardized than the other
# providers. If the derived endpoint (s3.<zone>.qingstor.com) does not work,
# set QINGSTOR_ENDPOINT_URL explicitly.
config = QingStorConfig(
    bucket=os.environ["QINGSTOR_BUCKET"],
    region=os.environ.get("QINGSTOR_ZONE", "pek3a"),
    endpoint_url=os.environ.get("QINGSTOR_ENDPOINT_URL"),
    access_key_id=SecretStr(os.environ["QINGSTOR_ACCESS_KEY_ID"]),
    secret_access_key=SecretStr(os.environ["QINGSTOR_SECRET_ACCESS_KEY"]),
)


async def main() -> None:
    vfs = QingStorVFS(config)
    ws = Workspace({"/qs/": vfs}, mode=MountMode.READ)
    try:
        print(f"=== QingStor at {config.resolved_endpoint_url()} ===")

        r = await ws.shell("ls /qs/")
        print("ls /qs/:\n" + await r.stdout_str())

        r = await ws.shell("find /qs/ -name '*.json' | head -n 5")
        print("find *.json:\n" + await r.stdout_str())
    finally:
        await ws.close()


if __name__ == "__main__":
    asyncio.run(main())
