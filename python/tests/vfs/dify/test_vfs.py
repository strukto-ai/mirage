import pytest
from pydantic import ValidationError

from mirage.types import PathSpec, SearchQuery, VFSName
from mirage.utils.key_prefix import mount_key
from mirage.vfs.dify import DifyConfig, DifyVFS
from mirage.vfs.registry import REGISTRY, build_vfs
from tests.fixtures.dify_dataset import document
from tests.fixtures.mount_commands import mount_commands
from tests.fixtures.vfs_io import served, vfs_over


@pytest.mark.asyncio
async def test_dify_vfs_is_registered_and_redacts_api_key():
    assert VFSName.DIFY == "dify"
    assert REGISTRY["dify"].vfs_path == "mirage.vfs.dify:DifyVFS"
    assert REGISTRY["dify"].config_path == "mirage.vfs.dify:DifyConfig"

    vfs = build_vfs(
        "dify",
        {
            "api_key": "dataset-secret",
            "base_url": "https://api.dify.ai/v1/",
            "dataset_id": "dataset-1",
        },
    )

    assert vfs.name == VFSName.DIFY
    assert vfs.caches_reads is True
    assert vfs.supports_snapshot is False
    assert vfs.config.base_url == "https://api.dify.ai/v1"
    assert vfs.config.slug_metadata_name == "slug"
    assert vfs.config.max_concurrency == 10
    assert vfs.config.timeout == 30
    assert vfs.config.retry_attempts == 4
    assert vfs.config.retry_max_delay == 30.0
    assert vfs.accessor.config is vfs.config

    state = vfs.get_state()
    assert state["type"] == VFSName.DIFY
    assert state["needs_override"] is True
    assert "redacted_fields" not in state
    assert state["config"]["api_key"] == "<REDACTED>"
    assert state["config"]["dataset_id"] == "dataset-1"
    assert state["config"]["slug_metadata_name"] == "slug"
    assert state["config"]["max_concurrency"] == 10
    assert state["config"]["timeout"] == 30
    assert state["config"]["retry_attempts"] == 4
    assert state["config"]["retry_max_delay"] == 30.0


@pytest.mark.asyncio
async def test_dify_vfs_accepts_configured_slug_metadata_name():
    vfs = build_vfs(
        "dify",
        {
            "api_key": "dataset-secret",
            "base_url": "https://api.dify.ai/v1",
            "dataset_id": "dataset-1",
            "slug_metadata_name": "path",
        },
    )

    assert vfs.config.slug_metadata_name == "path"


@pytest.mark.parametrize(
    "field",
    [
        "max_concurrency",
        "timeout",
        "retry_attempts",
        "retry_max_delay",
    ],
)
def test_dify_config_rejects_non_positive_request_limits(field):
    values = {
        "api_key": "dataset-secret",
        "base_url": "https://api.dify.ai/v1",
        "dataset_id": "dataset-1",
        field: 0,
    }

    with pytest.raises(ValidationError):
        DifyConfig(**values)


@pytest.mark.asyncio
async def test_dify_vfs_registers_expected_commands_and_ops():
    vfs = build_vfs(
        "dify",
        {
            "api_key": "dataset-secret",
            "base_url": "https://api.dify.ai/v1",
            "dataset_id": "dataset-1",
        },
    )

    commands = {item.name for item in mount_commands(vfs)}
    ops = served(vfs)

    assert {"cat", "ls", "grep", "find", "head", "tail", "wc"}.issubset(
        commands
    )
    assert {"read", "readdir", "stat"}.issubset(ops)


@pytest.mark.asyncio
async def test_dify_vfs_close_closes_shared_client():
    vfs = build_vfs(
        "dify",
        {
            "api_key": "dataset-secret",
            "base_url": "https://api.dify.ai/v1",
            "dataset_id": "dataset-1",
        },
    )
    session = vfs.accessor.pool.get()

    await vfs.close()

    assert session.closed is True
    assert vfs.accessor.pool._session is None


@pytest.mark.asyncio
async def test_search_resolves_globs_and_passes_multiple_documents(
    dify_dataset,
):
    await dify_dataset.documents(
        document("doc-1", "API", "guides/api.md"),
        document("doc-7", "Auth", "guides/auth.md"),
    )
    vfs = vfs_over(DifyVFS, dify_dataset.accessor())
    try:
        # The store resolves a glob scope itself, as a batch ranking does.
        hits = await vfs.search_many(
            [
                PathSpec(
                    vfs_path=mount_key("/knowledge/guides/*.md", "/knowledge"),
                    virtual="/knowledge/guides/*.md",
                    directory="/knowledge/guides",
                    pattern="*.md",
                    resolved=False,
                )
            ],
            SearchQuery("login", options={"method": "semantic"}),
        )
    finally:
        await vfs.close()

    assert [record for _, record in hits or []] == [
        "/knowledge/guides/api.md:0.92\nfirst",
        "/knowledge/guides/auth.md:0.81\nauth segment",
    ]
    [body] = await dify_dataset.retrievals()
    assert body["retrieval_model"]["metadata_filtering_conditions"][
        "conditions"
    ] == [
        {
            "name": "slug",
            "comparison_operator": "in",
            "value": ["guides/api.md", "guides/auth.md"],
        }
    ]
