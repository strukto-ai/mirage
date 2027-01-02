from dataclasses import dataclass
from typing import Any

from mirage.cache.types import ConditionSupport
from mirage.vfs.s3.config import S3Config


@dataclass(frozen=True, slots=True)
class S3Provider:
    """What an S3-compatible provider does where the stores differ.

    Each provider's VFS declares its own beside its name; the ``s3`` VFS
    has its endpoint's.

    Args:
        conditions (ConditionSupport | None): the writes it checks a
            condition on, all of S3's when None.
        conditional_parts (bool): whether it checks one as a multipart
            upload completes; else a conditional write goes whole.
        equal_parts (bool): whether a multipart upload's parts, the last
            aside, must be one size.
        md5_etag (bool): whether the ETag of an object sent whole and kept
            unencrypted is its MD5.
    """

    conditions: ConditionSupport | None = None
    conditional_parts: bool = False
    equal_parts: bool = False
    md5_etag: bool = False


@dataclass(frozen=True, slots=True)
class S3Conn:
    """One open S3 client, the config that shaped it, and its provider.

    Args:
        client (Any): open aioboto3 S3 client.
        config (S3Config): the client's config.
        provider (S3Provider): what the store it reaches does.
    """

    client: Any
    config: S3Config
    provider: S3Provider


@dataclass(frozen=True, slots=True)
class CopyReceipt:
    """The copied object's identity, as returned by the store.

    Args:
        fingerprint (str | None): the destination ETag.
        revision (str | None): the exact destination version, when enabled.
        retried (bool): whether an earlier copy attempt may have committed.
    """

    fingerprint: str | None
    revision: str | None
    retried: bool = False
