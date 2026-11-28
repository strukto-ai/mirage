from collections.abc import AsyncIterator

import pytest
import pytest_asyncio

from mirage.accessor.dify import DifyAccessor
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from tests.fixtures.dify_dataset import DifyDataset, dify_dataset

__all__ = ["dify_dataset"]


@pytest_asyncio.fixture
async def dify_accessor(
    dify_dataset: DifyDataset,
) -> AsyncIterator[DifyAccessor]:
    """A Mirage accessor on the test's Dify knowledge base."""
    accessor = dify_dataset.accessor()
    yield accessor
    await accessor.close()


@pytest.fixture
def guide_path() -> PathSpec:
    return PathSpec.from_str_path(
        "/knowledge/guides/quickstart",
        mount_key("/knowledge/guides/quickstart", "/knowledge"),
    )
