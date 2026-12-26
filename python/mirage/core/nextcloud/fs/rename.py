from opendal.exceptions import NotFound

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.util import nextcloud_key
from mirage.errors.fs import enoent
from mirage.types import PathSpec


async def rename(
    client: NextcloudClient, src: PathSpec, dst: PathSpec
) -> None:
    src_key = nextcloud_key(src)
    dst_key = nextcloud_key(dst)
    op = client.operator()
    try:
        await op.rename(src_key, dst_key)
    except NotFound as exc:
        raise enoent(src) from exc
