from collections.abc import AsyncIterator

import pytest_asyncio

from mirage.accessor.linear import LinearAccessor
from tests.fixtures.linear_account import LinearAccount, linear_account

__all__ = ["linear_account"]


@pytest_asyncio.fixture
async def accessor(
    linear_account: LinearAccount,
) -> AsyncIterator[LinearAccessor]:
    """A Mirage accessor on the test's Linear workspace."""
    accessor = linear_account.accessor()
    yield accessor
    await accessor.close()
