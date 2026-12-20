import pytest

from mirage.types import ContentType, FileType, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.dify import DifyVFS
from tests.fixtures.dify_dataset import CREATED
from tests.fixtures.mounted import Mounted


@pytest.mark.asyncio
async def test_stat_answers_from_the_listing(dify_accessor, guide_path):
    item = await Mounted(DifyVFS, dify_accessor, "/knowledge").stat(guide_path)

    assert item.name == "quickstart"
    assert item.content == ContentType.TEXT
    assert item.size is None
    assert item.extra["document_id"] == "doc-1"
    assert item.extra["source_size"] == 333
    assert item.modified == CREATED
    assert item.birthtime == CREATED
    assert item.extra["slug"] == "guides/quickstart"


@pytest.mark.asyncio
async def test_stat_of_a_directory(dify_accessor):
    guides = PathSpec.from_str_path(
        "/knowledge/guides", mount_key("/knowledge/guides", "/knowledge")
    )

    item = await Mounted(DifyVFS, dify_accessor, "/knowledge").stat(guides)

    assert item.name == "guides"
    assert item.type == FileType.DIRECTORY
