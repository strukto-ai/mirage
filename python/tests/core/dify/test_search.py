import pytest

from mirage.core.dify import search
from mirage.core.dify.search import (
    render_records,
    response_records,
    search_segments,
)
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from tests.fixtures.dify_dataset import document


def spec(virtual: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(virtual, "/knowledge"),
        virtual=virtual,
        directory=virtual,
    )


@pytest.mark.asyncio
async def test_search_segments_scopes_folder_to_all_documents(
    dify_dataset, dify_accessor
):
    result = await search.search_segments(
        dify_accessor,
        "login docs",
        [spec("/knowledge/guides")],
        method="hybrid",
        top_k=2,
        threshold=0.4,
    )

    assert result == [
        (
            "/knowledge/guides/quickstart",
            "/knowledge/guides/quickstart:0.92\nfirst",
        ),
        (
            "/knowledge/guides/auth",
            "/knowledge/guides/auth:0.81\nauth segment",
        ),
    ]
    [body] = await dify_dataset.retrievals()
    retrieval = body["retrieval_model"]
    assert retrieval["search_method"] == "hybrid_search"
    assert retrieval["top_k"] == 2
    assert retrieval["score_threshold_enabled"] is True
    assert retrieval["score_threshold"] == 0.4
    assert retrieval["metadata_filtering_conditions"] == {
        "logical_operator": "or",
        "conditions": [
            {
                "name": "slug",
                "comparison_operator": "in",
                "value": ["guides/auth", "guides/quickstart"],
            }
        ],
    }


@pytest.mark.asyncio
async def test_search_segments_unions_slug_and_name_based_paths(
    dify_dataset, dify_accessor
):
    result = await search.search_segments(
        dify_accessor,
        "setup",
        [spec("/knowledge/guides/quickstart"), spec("/knowledge/README.md")],
    )

    assert result == []
    [body] = await dify_dataset.retrievals()
    assert body["retrieval_model"]["metadata_filtering_conditions"] == {
        "logical_operator": "or",
        "conditions": [
            {
                "name": "slug",
                "comparison_operator": "in",
                "value": ["guides/quickstart"],
            },
            {
                "name": "document_name",
                "comparison_operator": "in",
                "value": ["README.md"],
            },
        ],
    }


@pytest.mark.asyncio
async def test_search_segments_uses_configured_slug_metadata_name(
    dify_dataset,
):
    await dify_dataset.documents(
        document("doc-1", "API", "guides/api", metadata_name="path")
    )
    accessor = dify_dataset.accessor(slug_metadata_name="path")
    try:
        await search.search_segments(
            accessor, "setup", [spec("/knowledge/guides/api")]
        )
    finally:
        await accessor.close()

    [body] = await dify_dataset.retrievals()
    assert body["retrieval_model"]["metadata_filtering_conditions"] == {
        "logical_operator": "or",
        "conditions": [
            {
                "name": "path",
                "comparison_operator": "in",
                "value": ["guides/api"],
            }
        ],
    }


@pytest.mark.asyncio
async def test_search_segments_empty_paths_searches_whole_dataset(
    dify_dataset, dify_accessor
):
    result = await search.search_segments(
        dify_accessor,
        "anything",
        [],
        mount_prefix="/knowledge/",
    )

    assert result == [
        ("/knowledge/README.md", "/knowledge/README.md:0.77\nreadme")
    ]
    [body] = await dify_dataset.retrievals()
    assert "metadata_filtering_conditions" not in body["retrieval_model"]


def test_render_records_formats_absolute_paths_and_scores():
    result = render_records(
        [
            {
                "segment": {
                    "content": "api segment",
                    "document": {
                        "name": "API",
                        "doc_metadata": [
                            {"name": "slug", "value": "guides/api"}
                        ],
                    },
                },
                "score": 0.92,
            },
            {
                "segment": {
                    "content": "auth segment",
                    "document": {
                        "name": "README.md",
                        "doc_metadata": None,
                    },
                },
            },
        ],
        "slug",
        "/knowledge/",
    )

    assert result == [
        ("/knowledge/guides/api", "/knowledge/guides/api:0.92\napi segment"),
        ("/knowledge/README.md", "/knowledge/README.md\nauth segment"),
    ]


@pytest.mark.parametrize("value", [None, {}, ["invalid"]])
def test_response_records_rejects_malformed_payload(value):
    with pytest.raises(ValueError, match="records must be"):
        response_records(value)


def test_render_records_keeps_multiple_chunks_for_same_document():
    result = render_records(
        [
            {
                "segment": {
                    "content": "first chunk",
                    "document": {
                        "name": "refunds.md",
                        "doc_metadata": [
                            {"name": "slug", "value": "policies/refunds"}
                        ],
                    },
                },
                "score": 0.82,
            },
            {
                "segment": {
                    "content": "second chunk",
                    "document": {
                        "name": "refunds.md",
                        "doc_metadata": [
                            {"name": "slug", "value": "policies/refunds"}
                        ],
                    },
                },
                "score": 0.79,
            },
        ],
        "slug",
        "/knowledge/",
    )

    assert result == [
        (
            "/knowledge/policies/refunds",
            "/knowledge/policies/refunds:0.82\nfirst chunk",
        ),
        (
            "/knowledge/policies/refunds",
            "/knowledge/policies/refunds:0.79\nsecond chunk",
        ),
    ]


def test_render_records_skips_records_with_invalid_slug():
    result = render_records(
        [
            {
                "segment": {
                    "content": "bad chunk",
                    "document": {
                        "name": "ok.md",
                        "doc_metadata": [{"name": "slug", "value": ""}],
                    },
                },
                "score": 0.82,
            },
            {
                "segment": {
                    "content": "good chunk",
                    "document": {
                        "name": "refunds.md",
                        "doc_metadata": [
                            {"name": "slug", "value": "policies/refunds"}
                        ],
                    },
                },
                "score": 0.79,
            },
        ],
        "slug",
        "/knowledge/",
    )

    assert result == [
        (
            "/knowledge/policies/refunds",
            "/knowledge/policies/refunds:0.79\ngood chunk",
        )
    ]


def test_render_records_omits_score_for_non_numeric_values():
    result = render_records(
        [
            {
                "segment": {
                    "content": "chunk",
                    "document": {
                        "name": "refunds.md",
                        "doc_metadata": [
                            {"name": "slug", "value": "policies/refunds"}
                        ],
                    },
                },
                "score": True,
            }
        ],
        "slug",
        "/knowledge/",
    )

    assert result == [
        ("/knowledge/policies/refunds", "/knowledge/policies/refunds\nchunk")
    ]


@pytest.mark.asyncio
async def test_search_segments_caps_top_k_at_dify_limit(
    dify_dataset, dify_accessor
):
    await search.search_segments(dify_accessor, "anything", [], top_k=150)

    [body] = await dify_dataset.retrievals()
    assert body["retrieval_model"]["top_k"] == 100


@pytest.mark.asyncio
async def test_search_segments_validates_arguments(dify_accessor):
    with pytest.raises(ValueError, match="query is required"):
        await search_segments(dify_accessor, "", [])
    with pytest.raises(ValueError, match="top-k must be positive"):
        await search_segments(dify_accessor, "x", [], top_k=0)
    with pytest.raises(ValueError, match="threshold must be in"):
        await search_segments(dify_accessor, "x", [], threshold=1.2)
    with pytest.raises(ValueError, match="method must be one of"):
        await search_segments(dify_accessor, "x", [], method="bad")
