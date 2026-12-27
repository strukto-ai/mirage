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

from mirage.commands.cli.builtin.hf.client import (
    pull_request_result,
    repo_type_of,
    require_operands,
    require_token,
    text_out,
)
from mirage.commands.cli.builtin.hf.selection import deletions_for, repo_files
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.hf_hub.client import HfAccountClient, hub_for
from mirage.core.hf_hub.commit import commit
from mirage.core.hf_hub.constants import EMPTY_COMMIT_WARNING
from mirage.core.hf_hub.repo import head_commit
from mirage.core.hf_hub.transport import repo_url
from mirage.core.hf_hub.tree import fetch_repo_tree
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def delete_cmd(
    client: HfAccountClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Delete the files a set of glob patterns matches, in one commit.

    huggingface_hub's ``delete_files``: the patterns match the
    repository's listing (``*`` crosses ``/``, a trailing ``/`` names a
    folder), so ``**`` deletes every file and a pattern matching nothing
    deletes nothing. A line that matches nothing makes no commit, warns
    the way upstream's ``create_commit`` does, and names the commit the
    revision already points at.
    """
    require_operands(texts, ["repo_id", "patterns"])
    require_token(client, "repos delete-files")
    fl = FlagView(ctx.flags, ctx.spec)
    repo_id, *patterns = list(texts)
    stderr = ""
    hub = hub_for(client, repo_id, repo_type_of(fl), fl.as_str("revision"))
    deletions = deletions_for(repo_files(await fetch_repo_tree(hub)), patterns)
    create_pr = bool(fl.as_bool("create_pr"))
    reply = await commit(
        hub,
        deletions=deletions,
        message=fl.as_str("commit_message")
        or f"Delete files {' '.join(patterns)} with mirage",
        description=fl.as_str("commit_description", ""),
        create_pr=create_pr,
    )
    if create_pr:
        return pull_request_result(reply)
    if reply is None:
        home = repo_url(hub.endpoint, hub.repo_type, repo_id)
        url = f"{home}/commit/{await head_commit(hub)}"
        stderr = EMPTY_COMMIT_WARNING
    else:
        reported = reply.get("commitUrl")
        url = reported if isinstance(reported, str) else ""
    return text_out(
        f"Files correctly deleted from repo. Commit: {url}.\n", stderr
    )
