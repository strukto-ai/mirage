from dataclasses import dataclass
from typing import Any

from mirage.cache.types import ConditionSupport
from mirage.vfs.s3.config import S3Config


@dataclass(frozen=True, slots=True)
class S3Provider:
    """How an S3-compatible provider differs from the others.

    Each provider's VFS declares its own. The ``s3`` VFS goes by its
    endpoint: AWS or not.

    Args:
        conditions (ConditionSupport | None): which requests it checks a
            condition on (write, copy, delete); None for all of them.
        conditional_parts (bool): whether a conditional write can go in
            parts. If not, the file is sent in one request.
        equal_parts (bool): whether all parts of an upload, except the
            last, must be the same size.
        md5_etag (bool): whether the ETag is the file's MD5, for a file
            sent in one request and stored unencrypted.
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
        provider (S3Provider): how its store differs from S3.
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
