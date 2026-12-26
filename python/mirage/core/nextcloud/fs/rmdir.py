from mirage.core.nextcloud.client import NextcloudClient
from mirage.core.nextcloud.fs.rm import remove
from mirage.types import PathSpec


async def rmdir(client: NextcloudClient, path: PathSpec) -> None:
    """Remove an empty collection, refusing one that holds a child or
    gains one before the DELETE lands (:func:`remove`).

    Args:
        client (NextcloudClient): Nextcloud client.
        path (PathSpec): collection to remove.
    """
    await remove(client, path, empty=True)
