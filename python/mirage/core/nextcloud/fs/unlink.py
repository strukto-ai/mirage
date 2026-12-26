from opendal.exceptions import NotFound

from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.util import nextcloud_key
from mirage.errors.fs import enoent
from mirage.observe.context import record, start_op
from mirage.types import PathSpec


async def unlink(client: NextcloudClient, path: PathSpec) -> None:
    key = nextcloud_key(path)
    op = client.operator()
    timer = start_op()
    try:
        await op.delete(key)
    except NotFound as exc:
        raise enoent(path) from exc
    record("unlink", path.virtual, "nextcloud", 0, timer)
