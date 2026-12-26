import logging
from http import HTTPStatus

import httpx
from opendal.exceptions import NotFound

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.constants import (
    MAX_UPLOAD_CHUNKS,
    UPLOAD_CHUNK_SIZE,
)
from mirage.core.nextcloud.dav import dav_request, dav_url, uploads_url
from mirage.core.nextcloud.util import nextcloud_key
from mirage.errors.fs import eacces, enoent
from mirage.io.spool import ByteSpool
from mirage.io.types import ByteSource
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.ids import SystemIdSource

logger = logging.getLogger(__name__)


def _refused(response: httpx.Response, path: PathSpec) -> None:
    """Refuse a chunked upload's failed step as the file error a single PUT
    gives, any other failure as its HTTP error.

    Args:
        response (httpx.Response): the step's answer.
        path (PathSpec): the destination.
    """
    status = response.status_code
    if status in (HTTPStatus.NOT_FOUND, HTTPStatus.CONFLICT):
        raise enoent(path)
    if status in (HTTPStatus.FORBIDDEN, HTTPStatus.LOCKED):
        raise eacces(path)
    response.raise_for_status()


async def _chunked(
    client: NextcloudClient,
    path: PathSpec,
    spool: ByteSpool,
    uploads: str,
) -> None:
    """Upload a spooled file through Nextcloud's chunked upload: an upload
    folder, one PUT per chunk streamed from the spool, then a MOVE of its
    ``.file`` onto the destination. A failed upload's folder is deleted.

    Args:
        client (NextcloudClient): Nextcloud client.
        path (PathSpec): the destination.
        spool (ByteSpool): the file's bytes.
        uploads (str): the user's upload collection, from
            :func:`uploads_url`.
    """
    folder = f"{uploads}/mirage-{SystemIdSource().uuid7()}"
    target = {"Destination": dav_url(client, path)}
    headers = {**target, "OC-Total-Length": str(spool.size)}
    part = max(UPLOAD_CHUNK_SIZE, -(-spool.size // MAX_UPLOAD_CHUNKS))
    _refused(await dav_request(client, "MKCOL", folder, target), path)
    try:
        for number, start in enumerate(range(0, spool.size, part), 1):
            size = min(part, spool.size - start)
            response = await dav_request(
                client,
                "PUT",
                f"{folder}/{number:05d}",
                {**headers, "Content-Length": str(size)},
                spool.stream(start, size),
            )
            _refused(response, path)
        response = await dav_request(
            client, "MOVE", f"{folder}/.file", headers
        )
        _refused(response, path)
    except BaseException:
        try:
            await dav_request(client, "DELETE", folder)
        except Exception:
            logger.debug(
                "Could not delete Nextcloud upload %s", folder, exc_info=True
            )
        raise


async def write(
    client: NextcloudClient,
    path: PathSpec,
    data: ByteSource,
) -> None:
    """Write a file, spooled first so its size picks the upload: past one
    chunk it goes up in chunks where the mount's URL names its user, else
    in one PUT through opendal. Either way the missing parents are made.

    Args:
        client (NextcloudClient): Nextcloud client.
        path (PathSpec): the file.
        data (ByteSource): its new content, consumed once.
    """
    key = nextcloud_key(path)
    op = client.operator()
    uploads = uploads_url(client)
    async with ByteSpool() as spool:
        await spool.fill(data)
        timer = start_op()
        try:
            if uploads is not None and spool.size > UPLOAD_CHUNK_SIZE:
                parent = key.rpartition("/")[0]
                if parent:
                    await op.create_dir(parent + "/")
                await _chunked(client, path, spool, uploads)
            else:
                await op.write(key, await spool.read(0, spool.size))
        except NotFound as exc:
            raise enoent(path) from exc
    record("write", path.virtual, "nextcloud", spool.size, timer)
