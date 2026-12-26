import asyncio

from mirage.core.s3.client import S3StorageClient
from mirage.core.s3.fs.read import read
from mirage.core.s3.fs.readdir import read_tree, readdir
from mirage.types import PathSpec
from mirage.vfs.s3 import S3Config
from tests.e2e.s3_mock import patch_s3_multi


def _make_config(key_prefix: str | None = None) -> S3Config:
    return S3Config(
        bucket="test-bucket",
        region="us-east-1",
        aws_access_key_id="fake",
        aws_secret_access_key="fake",
        key_prefix=key_prefix,
    )


def test_readdir_no_prefix_backward_compat():
    store = {"test-bucket": {"dir/a.txt": b"a", "dir/b.txt": b"b"}}
    with patch_s3_multi(store):
        config = _make_config(key_prefix=None)
        client = S3StorageClient(config)
        path = PathSpec(vfs_path="dir", virtual="/dir", directory="/dir")
        entries = asyncio.run(readdir(client, path))
    assert [row.name for row in entries] == ["a.txt", "b.txt"]


def test_readdir_strips_key_prefix_from_entries():
    store = {"test-bucket": {"prod/dir/a.txt": b"a", "prod/dir/b.txt": b"b"}}
    with patch_s3_multi(store):
        config = _make_config(key_prefix="prod")
        client = S3StorageClient(config)
        path = PathSpec(vfs_path="dir", virtual="/dir", directory="/dir")
        entries = asyncio.run(readdir(client, path))
    assert [row.name for row in entries] == ["a.txt", "b.txt"]


def test_read_bytes_with_key_prefix():
    store = {"test-bucket": {"prod/hello.txt": b"hello"}}
    with patch_s3_multi(store):
        config = _make_config(key_prefix="prod")
        client = S3StorageClient(config)
        path = PathSpec(
            vfs_path="hello.txt", virtual="/hello.txt", directory="/hello.txt"
        )
        data = asyncio.run(read(client, path))
    assert data == b"hello"


def test_tree_strips_key_prefix_from_keys():
    store = {"test-bucket": {"prod/dir/a.txt": b"a", "prod/dir/b.txt": b"b"}}
    with patch_s3_multi(store):
        config = _make_config(key_prefix="prod")
        client = S3StorageClient(config)
        path = PathSpec(vfs_path="dir", virtual="/dir", directory="/dir")
        found = asyncio.run(read_tree(client, path))
    assert found is not None
    assert sorted(found) == ["", "a.txt", "b.txt"]
