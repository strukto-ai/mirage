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

from mirage import Auth, CLITool, GitHubVFS, Workspace


async def main() -> None:
    load_dotenv(".env.development")
    auth: Auth = {"type": "token", "token": os.environ["GITHUB_TOKEN"]}
    repo = GitHubVFS(owner="strukto-ai", repo="mirage", ref="main", auth=auth)
    ws = Workspace({"/github": repo})
    try:
        gh = CLITool("gh", auth=auth, config={"repo": "strukto-ai/mirage"})
        await ws.add_tools({"gh": gh})
        for command in (
            "ls /github",
            "head -n 5 /github/python/pyproject.toml",
            "grep 'VFS' /github/python/mirage/vfs/base.py",
            "gh repo view --json nameWithOwner,defaultBranchRef,url",
        ):
            result = await ws.shell(command)
            if result.exit_code:
                raise RuntimeError(await result.stderr_str())
            print(await result.stdout_str())
    finally:
        await ws.close()


if __name__ == "__main__":
    with asyncio.Runner() as runner:
        runner.run(main())
