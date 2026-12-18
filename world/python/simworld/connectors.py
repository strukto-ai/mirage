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
import re
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from typing import Any, Protocol
from urllib.parse import parse_qs, quote, urlsplit

import aiohttp

from simworld.world import relative_path


def _location(root: str, scheme: str, count: int) -> tuple[str, str]:
    path = root.removeprefix(scheme).rstrip("/")
    if "://" in path:
        raise ValueError(f"expected a {scheme} dataset location")
    parts = relative_path(path).split("/")
    if len(parts) < count or any(
        not re.fullmatch(r"[A-Za-z0-9_.-]+", name) for name in parts[:count]
    ):
        raise ValueError(f"invalid {scheme} dataset location")
    prefix = "/".join(parts[count:])
    return "/".join(parts[:count]), prefix + "/" if prefix else ""


def _relative_name(path: str, prefix: str) -> str:
    if not path.startswith(prefix):
        raise ValueError("storage returned an entry outside the dataset")
    return relative_path(path[len(prefix) :])


class _S3Client(Protocol):
    async def list_objects_v2(
        self, **parameters: str
    ) -> Mapping[str, Any]: ...

    async def get_object(
        self, *, Bucket: str, Key: str
    ) -> Mapping[str, Any]: ...


class S3:
    """Load s3://bucket/prefix datasets using a caller-owned async S3 client.

    Args:
        client (_S3Client): open client such as an aioboto3 S3 client.
    """

    def __init__(self, client: _S3Client) -> None:
        self._client = client

    async def _pages(
        self, bucket: str, prefix: str, *, directories: bool
    ) -> AsyncIterator[Mapping[str, Any]]:
        params = {"Bucket": bucket, "Prefix": prefix}
        if directories:
            params["Delimiter"] = "/"
        seen: set[str] = set()
        while True:
            page = await self._client.list_objects_v2(**params)
            yield page
            if not page.get("IsTruncated"):
                return
            token = page.get("NextContinuationToken")
            if not token or token in seen:
                raise ValueError("invalid S3 continuation token")
            seen.add(token)
            params["ContinuationToken"] = token

    async def keys(self, root: str) -> list[str]:
        """List immediate prefixes in lexicographic order."""
        bucket, prefix = _location(root, "s3://", 1)
        names = set()
        async for page in self._pages(bucket, prefix, directories=True):
            for item in page.get("CommonPrefixes", []):
                names.add(
                    _relative_name(item["Prefix"].removesuffix("/"), prefix)
                )
        return sorted(names)

    async def read(self, root: str) -> dict[str, bytes]:
        """Read objects in the selected prefix and skip folder markers."""
        bucket, prefix = _location(root, "s3://", 1)
        files: dict[str, bytes] = {}
        async for page in self._pages(bucket, prefix, directories=False):
            for item in page.get("Contents", []):
                key = item["Key"]
                if key.endswith("/"):
                    continue
                name = _relative_name(key, prefix)
                response = await self._client.get_object(
                    Bucket=bucket, Key=key
                )
                async with response["Body"] as body:
                    files[name] = await body.read()
        if not files:
            raise FileNotFoundError("no files under the selected S3 prefix")
        return files


async def _hub_status(response: aiohttp.ClientResponse) -> None:
    """Keep credentials and signed download URLs out of HTTP errors."""
    if not 200 <= response.status < 300:
        response.release()
        raise RuntimeError(
            f"Hub dataset request failed with status {response.status}"
        )


class HuggingFace:
    """Read Simworld folders from a Hugging Face dataset repository.

    Args:
        revision (str): branch, tag or commit, resolved once per repository.
        token (str | None): optional Hub access token.
        endpoint (str): Hub origin or a simulator's run URL.
        timeout_ms (int): deadline in milliseconds for each listing or read.
    """

    def __init__(
        self,
        *,
        revision: str = "main",
        token: str | None = None,
        endpoint: str = "https://huggingface.co",
        timeout_ms: int = 300_000,
    ) -> None:
        if type(timeout_ms) is not int or not 1 <= timeout_ms <= 2_147_483_647:
            raise ValueError(
                "timeout_ms must be an integer from 1 to 2147483647"
            )
        self._timeout = timeout_ms / 1000
        self._revision = quote(relative_path(revision), safe="")
        self._endpoint = endpoint.rstrip("/")
        self._headers = {"Authorization": f"Bearer {token}"} if token else {}
        self._commits: dict[str, str] = {}
        self._lock = asyncio.Lock()

    @asynccontextmanager
    async def _session(self) -> AsyncIterator[aiohttp.ClientSession]:
        async with (
            asyncio.timeout(self._timeout),
            aiohttp.ClientSession(
                headers=self._headers,
                raise_for_status=_hub_status,
                timeout=aiohttp.ClientTimeout(total=None),
            ) as http,
        ):
            yield http

    async def _commit(self, http: aiohttp.ClientSession, repo: str) -> str:
        async with self._lock:
            if repo not in self._commits:
                url = f"{self._endpoint}/api/datasets/{repo}/revision/{self._revision}"
                async with http.get(url, params={"expand": "sha"}) as response:
                    sha = (await response.json()).get("sha")
                if not isinstance(sha, str) or not re.fullmatch(
                    "[0-9a-fA-F]{40}", sha
                ):
                    raise ValueError("Hub dataset has no valid commit SHA")
                self._commits[repo] = sha
            return self._commits[repo]

    async def _entries(
        self,
        http: aiohttp.ClientSession,
        repo: str,
        sha: str,
        prefix: str,
        *,
        directories: bool,
    ) -> AsyncIterator[str]:
        url = f"{self._endpoint}/api/datasets/{repo}/tree/{sha}"
        if prefix:
            url += "/" + quote(prefix[:-1])
        params = {"recursive": "false" if directories else "true"}
        kind = "directory" if directories else "file"
        seen: set[str] = set()
        while True:
            async with http.get(url, params=params) as response:
                rows = await response.json()
                link = response.links.get("next")
            for row in rows:
                if row["type"] == kind:
                    yield _relative_name(row["path"], prefix)
            if link is None:
                return
            query = parse_qs(urlsplit(str(link["url"])).query)
            cursor = query.get("cursor", [""])[0]
            if not cursor or cursor in seen:
                raise ValueError("invalid Hub pagination cursor")
            seen.add(cursor)
            params["cursor"] = cursor

    async def keys(self, root: str) -> list[str]:
        """List immediate directories from the pinned commit."""
        repo, prefix = _location(root, "hf://datasets/", 2)
        async with self._session() as http:
            sha = await self._commit(http, repo)
            return sorted(
                [
                    name
                    async for name in self._entries(
                        http, repo, sha, prefix, directories=True
                    )
                ]
            )

    async def read(self, root: str) -> dict[str, bytes]:
        """Download only the selected directory from the pinned commit."""
        repo, prefix = _location(root, "hf://datasets/", 2)
        files: dict[str, bytes] = {}
        async with self._session() as http:
            sha = await self._commit(http, repo)
            base = f"{self._endpoint}/datasets/{repo}/resolve/{sha}"
            async for name in self._entries(
                http, repo, sha, prefix, directories=False
            ):
                async with http.get(
                    f"{base}/{quote(prefix + name)}"
                ) as response:
                    files[name] = await response.read()
        if not files:
            raise FileNotFoundError(
                "no files under the selected Hub directory"
            )
        return files
