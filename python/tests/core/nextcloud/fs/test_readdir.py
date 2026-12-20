import pytest

from mirage.core.nextcloud.fs.readdir import read_tree, readdir
from mirage.core.nextcloud.search import SearchEntry
from mirage.types import ContentType, FileStat, FileType, PathSpec


@pytest.mark.asyncio
async def test_readdir_root_returns_children(make_acc):
    acc = make_acc({"hello.txt": b"x", "data/file.txt": b"y"})
    rows = await readdir(acc, PathSpec.from_str_path("/"))
    assert [(row.name, row.type) for row in rows] == [
        ("data", FileType.DIRECTORY),
        ("hello.txt", FileType.FILE),
    ]


@pytest.mark.asyncio
async def test_readdir_subdir(make_acc):
    acc = make_acc(
        {"data/a.txt": b"a", "data/sub/b.txt": b"b", "other.txt": b"o"}
    )
    rows = await readdir(acc, PathSpec.from_str_path("/data"))
    assert [row.name for row in rows] == ["a.txt", "sub"]


@pytest.mark.asyncio
async def test_readdir_file_raises_enotdir(make_acc):
    acc = make_acc({"data/a.txt": b"a"})
    with pytest.raises(NotADirectoryError):
        await readdir(acc, PathSpec.from_str_path("/data/a.txt"))


@pytest.mark.asyncio
async def test_readdir_rows_carry_size_and_type(make_acc):
    acc = make_acc({"f.txt": b"hello"})
    (row,) = await readdir(acc, PathSpec.from_str_path("/"))
    assert row.size == 5
    assert row.type is FileType.FILE


@pytest.mark.asyncio
async def test_readdir_rows_carry_remote_time_for_files(make_acc):
    acc = make_acc({"f.txt": b"hello"})
    (row,) = await readdir(acc, PathSpec.from_str_path("/"))
    assert row.modified == "2026-01-01T00:00:00+00:00"


@pytest.mark.asyncio
async def test_readdir_missing_path_is_enoent(make_acc):
    acc = make_acc({"data/a.txt": b"a"})
    with pytest.raises(FileNotFoundError):
        await readdir(acc, PathSpec.from_str_path("/never.txt"))


@pytest.mark.asyncio
async def test_readdir_missing_path_stats_each_component_once(make_acc):
    acc = make_acc({"data/a.txt": b"a"})
    fake = acc._fake
    asked: list[str] = []
    real_stat = fake.stat

    async def _counted(key):
        asked.append(key)
        return await real_stat(key)

    fake.stat = _counted
    with pytest.raises(FileNotFoundError):
        await readdir(acc, PathSpec.from_str_path("/data/never"))
    assert asked == ["data/never", "data"]


@pytest.mark.asyncio
async def test_readdir_missing_nested_path_is_enoent(make_acc):
    acc = make_acc({"data/a.txt": b"a"})
    with pytest.raises(FileNotFoundError):
        await readdir(acc, PathSpec.from_str_path("/nodir/deep"))


@pytest.mark.asyncio
async def test_readdir_below_a_file_is_enotdir(make_acc):
    acc = make_acc({"data/a.txt": b"a"})
    with pytest.raises(NotADirectoryError):
        await readdir(acc, PathSpec.from_str_path("/data/a.txt/x"))


@pytest.mark.asyncio
async def test_readdir_empty_directory_is_empty_not_missing(make_acc):
    # PROPFIND lists the collection itself, which is the only thing that
    # tells an empty directory apart from a path the server does not have.
    acc = make_acc({})
    await acc.operator().create_dir("empty/")
    entries = await readdir(acc, PathSpec.from_str_path("/empty"))
    assert entries == []


def _rows(*entries: SearchEntry):
    async def search_files(_accessor, _path):
        return list(entries)

    return search_files


@pytest.mark.asyncio
async def test_tree_renders_each_row_as_a_listed_stat(make_acc, monkeypatch):
    when = "2026-07-11T12:00:00+00:00"
    monkeypatch.setitem(
        read_tree.__globals__,
        "search_files",
        _rows(
            SearchEntry("/docs/a.txt", "f", 3, when),
            SearchEntry("/docs/sub", "d", None, when),
            SearchEntry("/docs/sub/b.txt", "f", 0, None),
            SearchEntry("/other.txt", "f", 1, when),
        ),
    )
    found = await read_tree(make_acc({}), PathSpec.from_str_path("/docs"))
    assert found == {
        "a.txt": FileStat(
            name="a.txt",
            size=3,
            modified=when,
            type=FileType.FILE,
            content=ContentType.TEXT,
        ),
        "sub": FileStat(name="sub", type=FileType.DIRECTORY, modified=when),
        "sub/b.txt": FileStat(
            name="b.txt", size=0, type=FileType.FILE, content=ContentType.TEXT
        ),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "rows",
    [None, [SearchEntry("/docs/a.txt", "f", None, None)]],
)
async def test_tree_leaves_no_search_or_a_sizeless_file_to_the_walk(
    make_acc, monkeypatch, rows
):
    async def search_files(_accessor, _path):
        return rows

    monkeypatch.setitem(read_tree.__globals__, "search_files", search_files)
    assert (
        await read_tree(make_acc({}), PathSpec.from_str_path("/docs")) is None
    )
