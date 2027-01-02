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

import os
from collections.abc import Iterable
from typing import Any
from urllib.parse import urlparse

from mirage.core.api.base import BackendClient
from mirage.core.api.pool import ClientFactory, LoopClientCache
from mirage.core.api.responses import FoundPaths, ResponseCache
from mirage.core.s3.constants import AWS, CUSTOM, PROVIDER_DOMAINS
from mirage.core.s3.types import S3Provider
from mirage.vfs.s3.config import S3Config


def _provider_at(endpoint: str | None) -> S3Provider:
    if not endpoint:
        return AWS
    host = urlparse(endpoint).hostname or ""
    for domain, provider in PROVIDER_DOMAINS.items():
        if host == domain or host.endswith("." + domain):
            return provider
    return CUSTOM


def declared_endpoint(config: S3Config) -> str | None:
    """The endpoint a mount declares.

    The config's, else ``AWS_ENDPOINT_URL_S3`` or ``AWS_ENDPOINT_URL``
    unless ``AWS_IGNORE_CONFIGURED_ENDPOINT_URLS`` is true. An endpoint
    set only in an AWS profile is not read.

    Args:
        config (S3Config): the mount's config.
    """
    if config.endpoint_url:
        return config.endpoint_url
    env = os.environ
    if env.get("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "").lower() == "true":
        return None
    return (
        env.get("AWS_ENDPOINT_URL_S3") or env.get("AWS_ENDPOINT_URL") or None
    )


class S3StorageClient(BackendClient):
    """A mount's S3 clients, one for each event loop.

    Args:
        config (S3Config): the bucket, endpoint and credentials.
        provider (S3Provider | None): how the store differs from S3; None
            to go by the endpoint.
    """

    def __init__(
        self, config: S3Config, provider: S3Provider | None = None
    ) -> None:
        self.config = config
        self._provider = provider
        # One live client per event loop, the way GridFSClient keeps its
        # motor client. Opening one costs ~50ms (botocore builds the S3
        # service model and a fresh connection pool), so the old
        # client-per-operation made every op 24x its own cost.
        #
        # The cache owns the lifetime and the driver owns the construction:
        # building a client needs the kwargs helpers in mirage.core.s3.transport,
        # a layer above the client, so constructing one here would import
        # against the dependency direction.
        self._clients = LoopClientCache[Any]("s3")
        self.found = FoundPaths()

    @property
    def endpoint(self) -> str | None:
        """Where this client's requests go, None for AWS's default.

        With none in the config, it is the one the running loop's client
        opened with, or the environment's before it opens. Mirrors TS
        ``endpoint``, whose client opens for each op.
        """
        if self.config.endpoint_url:
            return self.config.endpoint_url
        opened = self.open_client()
        if opened is None:
            return declared_endpoint(self.config)
        return str(opened.meta.endpoint_url)

    @property
    def provider(self) -> S3Provider:
        """How the store behind this client differs from S3.

        A VFS built for one provider, such as ``r2``, says so itself. The
        ``s3`` VFS goes by its endpoint. Mirrors TS ``provider``.
        """
        if self._provider is not None:
            return self._provider
        return _provider_at(self.endpoint)

    def caches(self) -> Iterable[ResponseCache[Any, Any]]:
        return (self.found,)

    async def cached_client(self, factory: ClientFactory[Any]) -> Any:
        """Return this loop's open client, opening one when there is none.

        Args:
            factory (ClientFactory[Any]): builds the client manager, called
                only when this loop has no client yet.

        Returns:
            Any: the open aioboto3 client for the running loop.
        """
        return await self._clients.get(factory)

    def open_client(self) -> Any:
        """Return the running loop's open client, None before its first op."""
        return self._clients.peek()

    async def close(self) -> None:
        """Close every client this client opened."""
        await self._clients.close()
