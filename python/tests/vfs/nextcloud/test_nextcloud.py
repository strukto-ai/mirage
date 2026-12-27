from mirage.vfs.nextcloud import NextcloudConfig, NextcloudVFS


def _location(username: str) -> str | None:
    config = NextcloudConfig(
        url="https://cloud.example.com/", username=username
    )
    return NextcloudVFS(config).storage_location()


def test_one_user_on_one_server_is_one_store():
    assert _location("ada") == _location("ada")
    assert _location("ada") != _location("bob")
