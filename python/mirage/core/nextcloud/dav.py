from collections.abc import AsyncIterable
from urllib.parse import quote, urlsplit, urlunsplit

import httpx

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.search.client import auth
from mirage.core.nextcloud.search.types import XmlElement
from mirage.core.nextcloud.search.xml import dav, successful_properties
from mirage.core.nextcloud.util import nextcloud_key
from mirage.types import PathSpec
from mirage.vfs.secrets import reveal_secret


def dav_url(
    client: NextcloudClient, path: PathSpec, folder: bool = False
) -> str:
    """The WebDAV URL of a path, its segments percent-encoded.

    Args:
        client (NextcloudClient): Nextcloud client.
        path (PathSpec): a path on the mount.
        folder (bool): end the URL with a slash, as a collection's.
    """
    key = quote(nextcloud_key(path).rstrip("/"))
    url = str(client.config.url).rstrip("/") + ("/" + key if key else "")
    return url + "/" if folder else url


def uploads_url(client: NextcloudClient) -> str | None:
    """The collection the mount's user uploads chunks into,
    ``<server>/remote.php/dav/uploads/<user>``, or None for a URL that
    names no user.

    Args:
        client (NextcloudClient): Nextcloud client.
    """
    config = client.config
    url = urlsplit(config.url)
    head, files, rest = url.path.partition("/remote.php/dav/files/")
    user = rest.partition("/")[0]
    if not files:
        head, webdav, _ = url.path.partition("/remote.php/webdav")
        user = quote(reveal_secret(config.username) or "") if webdav else ""
    if not user:
        return None
    path = f"{head}/remote.php/dav/uploads/{user}"
    return urlunsplit((url.scheme, url.netloc, path, "", ""))


async def dav_request(
    client: NextcloudClient,
    method: str,
    url: str,
    headers: dict[str, str] | None = None,
    content: bytes | AsyncIterable[bytes] | None = None,
) -> httpx.Response:
    """Send one WebDAV request with the mount's credentials.

    Args:
        client (NextcloudClient): Nextcloud client.
        method (str): the WebDAV method.
        url (str): the target, from :func:`dav_url`.
        headers (dict[str, str] | None): extra request headers.
        content (bytes | AsyncIterable[bytes] | None): the request body;
            a stream goes up as it is read, sized by a ``Content-Length``
            in ``headers``.
    """
    config = client.config
    async with httpx.AsyncClient(
        auth=auth(client),
        timeout=config.timeout,
        verify=config.verify_ssl,
    ) as sdk:
        return await sdk.request(method, url, headers=headers, content=content)


def answered(root: XmlElement, name: str) -> str | None:
    """A property's text from a group the server answered 200 for, None
    when no such group holds it.

    Args:
        root (XmlElement): a multistatus answer.
        name (str): the DAV property, e.g. ``lastmodified``.
    """
    for group in successful_properties(root):
        prop = group.find(dav(name))
        if prop is not None:
            return (prop.text or "").strip()
    return None
