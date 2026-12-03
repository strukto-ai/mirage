from mirage.vfs.nextcloud import NextcloudConfig, NextcloudVFS
from tests.fixtures.mount_commands import mount_commands


def test_nextcloud_write_commands_tagged():
    vfs = NextcloudVFS(
        NextcloudConfig(
            url="https://cloud.example.com/remote.php/dav/files/user/"
        )
    )
    write_names = {
        "awk",
        "cp",
        "csplit",
        "gunzip",
        "xz",
        "unxz",
        "bzip2",
        "bunzip2",
        "xzcat",
        "lzma",
        "unlzma",
        "lzcat",
        "bzcat",
        "gzip",
        "iconv",
        "ln",
        "mkdir",
        "mktemp",
        "mv",
        "patch",
        "rm",
        "rmdir",
        "sed",
        "shuf",
        "sort",
        "split",
        "tar",
        "tee",
        "touch",
        "uniq",
        "unlink",
        "truncate",
        "unzip",
        "xxd",
        "zip",
    }
    for rc in mount_commands(vfs):
        if rc.name in write_names:
            assert rc.write is True, f"{rc.name} should be write=True"
        else:
            assert rc.write is False, f"{rc.name} should be write=False"


def test_nextcloud_vfs_registers_commands():
    config = NextcloudConfig(
        url="https://cloud.example.com/remote.php/dav/files/user/"
    )
    vfs = NextcloudVFS(config)
    command_names = {rc.name for rc in mount_commands(vfs)}
    assert "ls" in command_names
    assert "cat" in command_names
    assert "grep" in command_names
    assert "find" in command_names
    assert "mkdir" in command_names
    assert "rm" in command_names


def _location(username: str) -> str | None:
    config = NextcloudConfig(
        url="https://cloud.example.com/", username=username
    )
    return NextcloudVFS(config).storage_location()


def test_one_user_on_one_server_is_one_store():
    assert _location("ada") == _location("ada")
    assert _location("ada") != _location("bob")
