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

import base64
import hashlib
import json
from dataclasses import dataclass
from typing import Any

from mirage.core.hf_hub.client import HfHubClient
from mirage.core.hf_hub.constants import (
    COMMIT_CHUNK,
    DEFAULT_COMMIT_MESSAGE,
    PREUPLOAD_SAMPLE_BYTES,
)
from mirage.core.hf_hub.errors import HfHubError
from mirage.core.hf_hub.transport import (
    api_url,
    hub_post,
    hub_post_ndjson,
    rev_segment,
)
from mirage.types import JsonValue
from mirage.utils.records import as_object

# The upload modes the Hub's preupload endpoint answers with. "regular"
# is a git blob and rides inline in the commit; the other two are
# out-of-band uploads that must happen BEFORE the commit references them.
REGULAR = "regular"


@dataclass(frozen=True, slots=True)
class Addition:
    """One file a commit adds or replaces.

    Args:
        path (str): repo-relative path.
        data (bytes): the whole content.
    """

    path: str
    data: bytes


@dataclass(frozen=True, slots=True)
class UploadInfo:
    """The Hub's upload mode, ignore decision and existing content hash."""

    mode: str
    oid: str | None
    ignore: bool


def content_oid(data: bytes, mode: str) -> str:
    """Hash bytes the way the preupload endpoint identifies their content.

    Args:
        data (bytes): the full file content.
        mode (str): the Hub's upload mode.
    """
    if mode == REGULAR:
        return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
    return hashlib.sha256(data).hexdigest()


class LfsRequiredError(RuntimeError):
    """A write the Hub will only accept through the LFS/Xet upload path.

    Raised rather than papered over, because the alternative is a commit
    that references content the Hub never received: the file would appear
    in the tree and every read of it would fail. Which files land here is
    the repository's own `.gitattributes` plus a size threshold, so it is
    the repo's decision, not a fixed byte count this code could apply.
    """


def commit_url(client: HfHubClient) -> str:
    """The commit endpoint for the selected repository and revision.

    Args:
        client (HfHubClient): repository handle.
    """
    return api_url(
        client.endpoint,
        client.repo_type,
        client.repo_id,
        f"/commit/{rev_segment(client.revision)}",
    )


async def preupload(
    client: HfHubClient,
    additions: list[Addition],
    params: dict[str, str] | None = None,
) -> dict[str, UploadInfo]:
    """Ask the Hub how each file must be uploaded and what it replaces.

    The Hub decides regular-vs-LFS-vs-Xet from the repository's
    `.gitattributes` and the file's size, so it is asked rather than
    guessed. It only needs the first bytes to sniff the type, which is
    why a sample rather than the content is sent.

    Args:
        client (HfHubClient): repository handle.
        additions (list[Addition]): the files about to be committed.
        params (dict[str, str] | None): the commit's query parameters.

    Returns:
        dict[str, UploadInfo]: path -> preupload metadata.
    """
    if not additions:
        return {}
    url = api_url(
        client.endpoint,
        client.repo_type,
        client.repo_id,
        f"/preupload/{rev_segment(client.revision)}",
    )
    gitignore = next(
        (add.data.decode() for add in additions if add.path == ".gitignore"),
        None,
    )
    info: dict[str, UploadInfo] = {}
    for start in range(0, len(additions), COMMIT_CHUNK):
        chunk = additions[start : start + COMMIT_CHUNK]
        body: dict[str, JsonValue] = {
            "files": [
                {
                    "path": add.path,
                    "sample": base64.b64encode(
                        add.data[:PREUPLOAD_SAMPLE_BYTES]
                    ).decode(),
                    "size": len(add.data),
                }
                for add in chunk
            ]
        }
        if gitignore is not None:
            body["gitIgnore"] = gitignore
        data = await hub_post(client.account, url, body, params)
        rows = as_object(data).get("files")
        if not isinstance(rows, list):
            raise HfHubError(
                "preupload answered no file list", 0, "InvalidResponse"
            )
        requested = {add.path for add in chunk}
        for row in rows:
            item = as_object(row)
            path = item.get("path")
            mode = item.get("uploadMode")
            ignore = item.get("shouldIgnore")
            oid = item.get("oid")
            if (
                not isinstance(path, str)
                or path not in requested
                or path in info
                or mode not in (REGULAR, "lfs", "xet")
                or not isinstance(ignore, bool)
                or (oid is not None and not isinstance(oid, str))
            ):
                raise HfHubError(
                    "invalid preupload file", 0, "InvalidResponse"
                )
            info[path] = UploadInfo(mode, oid, ignore)
    return info


def payload(
    additions: list[Addition],
    deletions: list[str],
    message: str,
    description: str = "",
) -> bytes:
    """Serialize one commit as newline-delimited JSON.

    The header line comes first and carries the message; every operation
    is one line after it. This is the Hub's own shape, not a convention
    chosen here.

    Args:
        additions (list[Addition]): files to add or replace.
        deletions (list[str]): file paths to remove.
        message (str): the commit summary.
        description (str): the commit body.

    Returns:
        bytes: the ndjson body.
    """
    header = {"summary": message, "description": description}
    lines: list[dict[str, Any]] = [{"key": "header", "value": header}]
    for add in additions:
        lines.append(
            {
                "key": "file",
                "value": {
                    "content": base64.b64encode(add.data).decode(),
                    "path": add.path,
                    "encoding": "base64",
                },
            }
        )
    for path in deletions:
        lines.append({"key": "deletedFile", "value": {"path": path}})
    return b"".join(json.dumps(line).encode() + b"\n" for line in lines)


async def commit(
    client: HfHubClient,
    additions: list[Addition] | None = None,
    deletions: list[str] | None = None,
    message: str = DEFAULT_COMMIT_MESSAGE,
    description: str = "",
    create_pr: bool = False,
) -> dict[str, Any] | None:
    """Apply one commit to the repository.

    Every addition is checked against the preupload endpoint first, and a
    file the Hub wants uploaded out of band is refused here rather than
    referenced by a commit whose content never arrived.

    Args:
        client (HfHubClient): repository handle.
        additions (list[Addition] | None): files to add or replace.
        deletions (list[str] | None): file paths to remove.
        message (str): the commit summary.
        description (str): the commit body.
        create_pr (bool): open a pull request instead of pushing.

    Returns:
        dict[str, Any] | None: the Hub's response, or None when no files changed.

    Raises:
        LfsRequiredError: a file must go through the LFS/Xet upload path.
    """
    params = {"create_pr": "1"} if create_pr else None
    info = await preupload(client, additions or [], params)
    adds: list[Addition] = []
    heavy: list[str] = []
    for add in additions or []:
        remote = info.get(add.path)
        if remote is None:
            raise HfHubError(
                "incomplete preupload response", 0, "InvalidResponse"
            )
        mode = remote.mode if add.data else REGULAR
        if remote.ignore or remote.oid == content_oid(add.data, mode):
            continue
        adds.append(add)
        if mode != REGULAR:
            heavy.append(add.path)
    heavy.sort()
    if heavy:
        raise LfsRequiredError(
            f"{client.repo_id}: the Hub requires LFS or Xet for "
            f"{', '.join(heavy)}. Use the official Hugging Face CLI outside Mirage."
        )
    if not adds and not deletions:
        return None
    body = payload(adds, deletions or [], message, description)
    data = await hub_post_ndjson(
        client.account, commit_url(client), body, params
    )
    return data if isinstance(data, dict) else {}
