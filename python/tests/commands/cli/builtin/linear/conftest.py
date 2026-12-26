from collections.abc import AsyncIterator

import pytest_asyncio

from mirage.core.linear.client import LinearClient
from tests.fixtures.linear_account import LinearAccount, linear_account

__all__ = ["linear_account"]


@pytest_asyncio.fixture
async def client(
    linear_account: LinearAccount,
) -> AsyncIterator[LinearClient]:
    """A Mirage client on the test's Linear workspace."""
    client = linear_account.client()
    yield client
    await client.close()
