import logging
from http import HTTPStatus

import httpx

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.search.constants import (
    SEARCH_HEADERS,
    SEARCH_METHOD,
    SEARCH_PAGE_SIZE,
    UNAVAILABLE_STATUS_CODES,
)
from mirage.core.nextcloud.search.query import request_body
from mirage.core.nextcloud.search.response import parse_page
from mirage.core.nextcloud.search.target import search_target
from mirage.core.nextcloud.search.types import SearchEntry
from mirage.types import PathSpec
from mirage.vfs.secrets import reveal_secret

logger = logging.getLogger(__name__)


def auth(client: NextcloudClient) -> httpx.BasicAuth | None:
    username = reveal_secret(client.config.username)
    if not username:
        return None
    password = reveal_secret(client.config.password) or ""
    return httpx.BasicAuth(username, password)


async def search_files(
    client: NextcloudClient,
    path: PathSpec,
) -> list[SearchEntry] | None:
    """Every file and folder under a directory, from Nextcloud's file
    search, a page of a thousand per request. None from a server without
    the search (plain WebDAV), and for a ``path`` it cannot find or that is
    a file.

    Args:
        client (NextcloudClient): Nextcloud client.
        path (PathSpec): the directory.
    """
    target = search_target(client.config.url)
    if target is None:
        logger.debug(
            "Nextcloud Files Search unavailable for URL %s",
            client.config.url,
        )
        return None
    entries: dict[str, SearchEntry] = {}
    offset = 0
    async with httpx.AsyncClient(
        auth=auth(client),
        follow_redirects=True,
        headers=SEARCH_HEADERS,
        timeout=client.config.timeout,
        verify=client.config.verify_ssl,
    ) as sdk:
        while True:
            response = await sdk.request(
                SEARCH_METHOD,
                target.endpoint,
                content=request_body(target, path, offset),
            )
            if response.status_code in UNAVAILABLE_STATUS_CODES:
                logger.debug(
                    "Nextcloud Files Search unavailable with HTTP %d",
                    response.status_code,
                )
                return None
            response.raise_for_status()
            if response.status_code != HTTPStatus.MULTI_STATUS:
                raise ValueError(
                    "Nextcloud Files Search returned HTTP "
                    f"{response.status_code}, expected "
                    f"{HTTPStatus.MULTI_STATUS.value}"
                )
            page = parse_page(response.content, target)
            previous_count = len(entries)
            for entry in page:
                entries.setdefault(entry.key, entry)
            if page and len(entries) == previous_count:
                logger.debug(
                    "Nextcloud Files Search pagination made no progress"
                )
                return None
            if len(page) < SEARCH_PAGE_SIZE:
                break
            offset += len(page)
    return list(entries.values())
