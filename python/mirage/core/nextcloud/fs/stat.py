from opendal.exceptions import NotFound
from opendal.types import EntryMode

from mirage.accessor.nextcloud import NextcloudAccessor
from mirage.errors.fs import enoent
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.filetype import content_type_for_path
from mirage.utils.key_prefix import raw_path_of


def stat_of(
    name: str, folder: bool, size: int | None, modified: str
) -> FileStat:
    """A listed row as ``stat`` renders it, the same from a listing and
    from a search.

    Args:
        name (str): the entry's name.
        folder (bool): whether it is a folder.
        size (int | None): a file's byte length.
        modified (str): its last-modified stamp, empty when unknown.
    """
    if folder:
        return FileStat(
            name=name, type=FileType.DIRECTORY, modified=modified or None
        )
    return FileStat(
        name=name,
        size=size,
        modified=modified or None,
        type=FileType.FILE,
        content=content_type_for_path(name),
    )


async def stat(accessor: NextcloudAccessor, path: PathSpec) -> FileStat:
    """What is at ``path``, asked by its WebDAV path.

    Args:
        accessor (NextcloudAccessor): Nextcloud accessor.
        path (PathSpec): the path.
    """
    raw = raw_path_of(path)
    stripped = raw.strip("/")
    if not stripped:
        return FileStat(name="/", type=FileType.DIRECTORY)
    op = accessor.operator()
    try:
        md = await op.stat(stripped)
    except NotFound as exc:
        raise enoent(path) from exc
    modified = md.last_modified.isoformat() if md.last_modified else None
    if md.mode == EntryMode.Dir:
        return FileStat(
            name=stripped.rsplit("/", 1)[-1] or "/",
            type=FileType.DIRECTORY,
            modified=modified,
        )
    return FileStat(
        name=stripped.rsplit("/", 1)[-1],
        size=md.content_length,
        modified=modified,
        type=FileType.FILE,
        content=content_type_for_path(raw),
        fingerprint=md.etag,
        extra={"etag": md.etag} if md.etag else {},
    )
