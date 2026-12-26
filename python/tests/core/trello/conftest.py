import pytest

from tests.fixtures.trello_account import TrelloAccount, trello_account

__all__ = ["trello_account"]


@pytest.fixture
def client(trello_account: TrelloAccount):
    """A Mirage client on the test's Trello account."""
    return trello_account.client()
