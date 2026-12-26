from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.fs.stat import stat
from mirage.types import PathSpec


async def exists(client: NextcloudClient, path: PathSpec) -> bool:
    try:
        await stat(client, path)
        return True
    except (FileNotFoundError, ValueError):
        return False
