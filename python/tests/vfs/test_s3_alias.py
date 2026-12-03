# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

from typing import NamedTuple

import pytest
from pydantic import SecretStr, ValidationError

from mirage.vfs.aliyun import AliyunConfig, AliyunVFS
from mirage.vfs.backblaze import BackblazeConfig, BackblazeVFS
from mirage.vfs.ceph import CephConfig, CephVFS
from mirage.vfs.digitalocean import DigitalOceanConfig, DigitalOceanVFS
from mirage.vfs.gcs import GCSVFS, GCSConfig
from mirage.vfs.minio import MinIOConfig, MinIOVFS
from mirage.vfs.oci import OCIVFS, OCIConfig
from mirage.vfs.qingstor import QingStorConfig, QingStorVFS
from mirage.vfs.r2 import R2VFS, R2Config
from mirage.vfs.registry import build_vfs
from mirage.vfs.s3 import S3Config
from mirage.vfs.s3_alias import S3AliasConfig, S3AliasVFS
from mirage.vfs.scaleway import ScalewayConfig, ScalewayVFS
from mirage.vfs.seaweedfs import SeaweedFSConfig, SeaweedFSVFS
from mirage.vfs.supabase import SupabaseConfig, SupabaseVFS
from mirage.vfs.tencent import TencentConfig, TencentVFS
from mirage.vfs.wasabi import WasabiConfig, WasabiVFS
from mirage.workspace.mount.backends import backend_commands
from tests.fixtures.vfs_io import served


class AliasCase(NamedTuple):
    name: str
    driver: type[S3AliasVFS]
    config: S3AliasConfig
    region: str
    endpoint: str
    path_style: bool = False


ALIASES = [
    AliasCase(
        "aliyun",
        AliyunVFS,
        AliyunConfig(bucket="b", region="cn-hangzhou"),
        "cn-hangzhou",
        "https://s3.oss-cn-hangzhou.aliyuncs.com",
    ),
    AliasCase(
        "backblaze",
        BackblazeVFS,
        BackblazeConfig(bucket="b", region="us-west-002"),
        "us-west-002",
        "https://s3.us-west-002.backblazeb2.com",
    ),
    AliasCase(
        "ceph",
        CephVFS,
        CephConfig(bucket="b", endpoint_url="https://ceph.example.com"),
        "us-east-1",
        "https://ceph.example.com",
        True,
    ),
    AliasCase(
        "digitalocean",
        DigitalOceanVFS,
        DigitalOceanConfig(bucket="b", region="nyc3"),
        "nyc3",
        "https://nyc3.digitaloceanspaces.com",
    ),
    AliasCase(
        "gcs",
        GCSVFS,
        GCSConfig(bucket="b"),
        "auto",
        "https://storage.googleapis.com",
    ),
    AliasCase(
        "minio",
        MinIOVFS,
        MinIOConfig(bucket="b", endpoint_url="http://localhost:9000"),
        "us-east-1",
        "http://localhost:9000",
        True,
    ),
    AliasCase(
        "oci",
        OCIVFS,
        OCIConfig(bucket="b", namespace="ns", region="us-ashburn-1"),
        "us-ashburn-1",
        "https://ns.compat.objectstorage.us-ashburn-1.oci.customer-oci.com",
        True,
    ),
    AliasCase(
        "qingstor",
        QingStorVFS,
        QingStorConfig(bucket="b", region="pek3b"),
        "pek3b",
        "https://s3.pek3b.qingstor.com",
    ),
    AliasCase(
        "r2",
        R2VFS,
        R2Config(bucket="b", account_id="acct"),
        "auto",
        "https://acct.r2.cloudflarestorage.com",
    ),
    AliasCase(
        "scaleway",
        ScalewayVFS,
        ScalewayConfig(bucket="b", region="fr-par"),
        "fr-par",
        "https://s3.fr-par.scw.cloud",
    ),
    AliasCase(
        "seaweedfs",
        SeaweedFSVFS,
        SeaweedFSConfig(bucket="b", endpoint_url="http://localhost:8333"),
        "us-east-1",
        "http://localhost:8333",
        True,
    ),
    AliasCase(
        "supabase",
        SupabaseVFS,
        SupabaseConfig(bucket="b", project_ref="abc", region="us-east-1"),
        "us-east-1",
        "https://abc.storage.supabase.co/storage/v1/s3",
        True,
    ),
    AliasCase(
        "tencent",
        TencentVFS,
        TencentConfig(bucket="b", region="ap-guangzhou"),
        "ap-guangzhou",
        "https://cos.ap-guangzhou.myqcloud.com",
    ),
    AliasCase(
        "wasabi",
        WasabiVFS,
        WasabiConfig(bucket="b"),
        "us-east-1",
        "https://s3.wasabisys.com",
    ),
]


@pytest.fixture(params=ALIASES, ids=lambda case: case.name)
def alias(request) -> AliasCase:
    return request.param


def test_provider_defaults_and_endpoint(alias):
    config = alias.config
    assert config.resolved_endpoint_url() == alias.endpoint
    assert config.region == alias.region
    assert config.path_style is alias.path_style
    assert config.timeout == 30
    assert config.proxy is None
    s3 = config.to_s3_config()
    assert isinstance(s3, S3Config)
    assert s3.region == alias.region
    assert s3.endpoint_url == alias.endpoint
    assert s3.path_style is alias.path_style
    assert s3.aws_access_key_id is None
    assert s3.aws_secret_access_key is None


@pytest.mark.parametrize(
    ("overrides", "prefix"),
    [
        pytest.param({"key_prefix": "pre/"}, "pre/", id="provider-endpoint"),
        pytest.param(
            {
                "endpoint_url": "https://custom.example",
                "path_style": True,
                "key_prefix": "/team/reports/",
            },
            "team/reports/",
            id="custom-endpoint",
        ),
    ],
)
@pytest.mark.parametrize("secret", [str, SecretStr], ids=["plain", "secret"])
def test_options_reach_the_s3_client_config(alias, overrides, prefix, secret):
    options = {
        **alias.config.model_dump(exclude_unset=True),
        **overrides,
        "bucket": "my-bucket",
        "access_key_id": secret("AKIA"),
        "secret_access_key": secret("SECRET"),
        "session_token": secret("TOKEN"),
        "proxy": secret("http://proxy:3128"),
        "timeout": 7,
    }
    config = type(alias.config)(**options)
    endpoint = overrides.get("endpoint_url", alias.endpoint)
    assert config.resolved_endpoint_url() == endpoint
    s3 = config.to_s3_config()
    assert s3.bucket == "my-bucket"
    assert s3.region == alias.region
    assert s3.endpoint_url == endpoint
    assert s3.path_style is overrides.get("path_style", alias.path_style)
    assert s3.aws_access_key_id.get_secret_value() == "AKIA"
    assert s3.aws_secret_access_key.get_secret_value() == "SECRET"
    assert s3.aws_session_token.get_secret_value() == "TOKEN"
    assert s3.proxy.get_secret_value() == "http://proxy:3128"
    assert s3.key_prefix == prefix
    assert s3.timeout == 7
    direct = alias.driver(config)
    assert direct.alias_config is config
    assert direct.accessor.config == s3
    assert direct.accessor.config.bucket == "my-bucket"


def test_alias_forwards_the_aws_profile(alias):
    config = type(alias.config)(
        **alias.config.model_dump(exclude_unset=True), aws_profile="prod"
    )
    assert config.to_s3_config().aws_profile == "prod"


@pytest.mark.parametrize(
    "cls",
    [
        AliyunConfig,
        BackblazeConfig,
        DigitalOceanConfig,
        QingStorConfig,
        ScalewayConfig,
        TencentConfig,
    ],
)
def test_regional_providers_require_a_region(cls):
    with pytest.raises(ValidationError, match="region"):
        cls(bucket="b", access_key_id="k", secret_access_key="s")


@pytest.mark.parametrize(
    ("cls", "region"),
    [
        (AliyunConfig, "cn-beijing"),
        (QingStorConfig, "sh1a"),
        (ScalewayConfig, "nl-ams"),
        (TencentConfig, "ap-beijing"),
        (WasabiConfig, "eu-central-1"),
    ],
)
def test_custom_endpoint_wins_in_another_provider_region(cls, region):
    endpoint = "https://custom.example.com"
    config = cls(bucket="b", region=region, endpoint_url=endpoint)
    assert config.resolved_endpoint_url() == endpoint
    assert config.to_s3_config().region == region


def test_an_alias_carries_its_own_name_and_config(alias):
    direct = alias.driver(alias.config)
    assert direct.alias_config is alias.config
    assert direct.accessor.config.bucket == "b"
    assert direct.accessor.config.endpoint_url == alias.endpoint
    vfs = build_vfs(alias.name, alias.config.model_dump(exclude_unset=True))
    assert type(vfs) is alias.driver
    assert vfs.name == alias.name
    assert isinstance(vfs.config, S3Config)
    assert {"read", "readdir", "stat", "write"} <= served(vfs)
    assert backend_commands(vfs) == []
    assert vfs.storage_location() == f"s3:{alias.endpoint}:b"
    state = vfs.get_state()
    assert state["type"] == alias.name
    rebuilt = build_vfs(state["type"], state["config"])
    assert type(rebuilt) is alias.driver
    assert rebuilt.alias_config == alias.config


def test_an_alias_and_s3_on_one_endpoint_are_one_store():
    endpoint = {"bucket": "b", "endpoint_url": "http://localhost:9000"}
    minio = build_vfs("minio", endpoint)
    s3 = build_vfs("s3", {**endpoint, "region": "us-east-1"})
    assert minio.storage_location() == s3.storage_location()
    r2 = build_vfs(
        "r2", {"bucket": "b", "account_id": "acc", "key_prefix": "/team/x/"}
    )
    assert (
        r2.storage_location()
        == "s3:https://acc.r2.cloudflarestorage.com:b/team/x"
    )
    assert build_vfs("s3", {"bucket": "b"}).storage_location() == "s3:aws:b"
