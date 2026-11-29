import pytest

from mirage.core.dify import tree
from tests.fixtures.dify_dataset import CREATED, DOCUMENTS, document


def _names(rows, folder: str) -> list[str]:
    return [row.name for row in rows[folder]]


def _row(rows, folder: str, name: str):
    return next(row for row in rows[folder] if row.name == name)


@pytest.mark.asyncio
async def test_load_tree_keeps_the_source_size_in_extra(
    dify_dataset, dify_accessor
):
    # The listing names the archived, disabled and still indexing documents
    # too; the tree keeps only the live ones, from one listing.
    rows = await tree.load_tree(dify_accessor)

    quickstart = _row(rows, "/guides", "quickstart")
    readme = _row(rows, "/", "README.md")
    assert _names(rows, "/") == ["README.md", "guides"]
    assert _names(rows, "/guides") == ["auth", "quickstart"]
    assert quickstart.extra["document_id"] == "doc-1"
    assert quickstart.size is None
    assert quickstart.extra["source_size"] == 333
    assert quickstart.extra["slug"] == "guides/quickstart"
    assert quickstart.extra["raw_slug"] == "guides/quickstart"
    assert quickstart.extra["has_slug"] is True
    assert quickstart.modified == CREATED
    assert readme.extra["document_id"] == "doc-6"
    assert readme.extra["source_size"] is None
    assert readme.extra["raw_slug"] == "README.md"
    assert readme.extra["has_slug"] is False
    assert await dify_dataset.count(DOCUMENTS) == 1


@pytest.mark.asyncio
async def test_load_tree_pages_through_a_large_dataset(
    dify_dataset, dify_accessor
):
    # Dify answers at most 100 documents a page and says when more follow.
    await dify_dataset.documents(
        *(document(f"doc-{n}", f"note-{n:03}") for n in range(150))
    )

    rows = await tree.load_tree(dify_accessor)

    assert len(rows["/"]) == 150
    assert [
        p["page"] for p in await dify_dataset.run.params("GET", DOCUMENTS)
    ] == [
        "1",
        "2",
    ]


@pytest.mark.asyncio
async def test_load_tree_of_an_empty_dataset_lists_nothing(
    dify_dataset, dify_accessor
):
    await dify_dataset.documents()

    rows = await tree.load_tree(dify_accessor)

    assert rows.get("/", []) == []
    assert await dify_dataset.count(DOCUMENTS) == 1


@pytest.mark.asyncio
async def test_load_tree_skips_duplicate_slug(
    caplog, dify_dataset, dify_accessor
):
    await dify_dataset.documents(
        document("doc-1", "one", "same"), document("doc-2", "two", "same")
    )

    rows = await tree.load_tree(dify_accessor)

    assert _names(rows, "/") == ["same"]
    assert _row(rows, "/", "same").extra["document_id"] == "doc-1"
    assert "Skipping duplicate Dify document slug" in caplog.text


@pytest.mark.asyncio
async def test_load_tree_skips_path_collision(
    caplog, dify_dataset, dify_accessor
):
    await dify_dataset.documents(
        document("doc-1", "foo", "foo"), document("doc-2", "bar", "foo/bar")
    )

    rows = await tree.load_tree(dify_accessor)

    assert _names(rows, "/") == ["foo"]
    assert _row(rows, "/", "foo").extra["document_id"] == "doc-1"
    assert "/foo" not in rows
    assert "Skipping Dify document path collision" in caplog.text


def _listed(document_id: str, name: str | None, slug: str | None) -> dict:
    return {
        "id": document_id,
        "name": name,
        "doc_metadata": []
        if slug is None
        else [{"name": "slug", "value": slug}],
        "enabled": True,
        "indexing_status": "completed",
        "archived": False,
        "data_source_type": "upload_file",
        "created_at": 1716282000,
    }


async def invalid_documents(config):
    return [
        _listed("doc-1", "valid", "valid"),
        {"id": "doc-2"},
        _listed("doc-3", "bad", "../bad"),
        _listed("", "missing-id", "missing-id"),
        _listed("doc-4", None, None),
    ]


# Dify never lists a document without an id or a name, so the fake cannot
# serve one; this hands load_tree the malformed rows directly.
@pytest.mark.asyncio
async def test_load_tree_skips_invalid_documents(
    monkeypatch, caplog, dify_accessor
):
    monkeypatch.setattr(tree, "list_all_documents", invalid_documents)

    rows = await tree.load_tree(dify_accessor)

    assert _names(rows, "/") == ["valid"]
    assert caplog.text.count("Skipping invalid Dify document") == 4


def test_tree_slug_and_timestamp_helpers():
    assert tree.extract_slug(
        {"doc_metadata": {"slug": "a/b"}, "name": "fallback"}
    ) == ("a/b", True)
    assert tree.extract_slug(
        {
            "doc_metadata": [{"name": "path", "value": "docs/start"}],
            "name": "fallback",
        },
        "path",
    ) == ("docs/start", True)
    assert tree.extract_slug(
        {"doc_metadata": {"path": "docs/map"}, "name": "fallback"}, "path"
    ) == ("docs/map", True)
    assert (
        tree.extract_document_size(
            {"data_source_info": {"upload_file": {"size": 7}}}
        )
        == 7
    )
    assert tree.epoch_text(1716282000) == "2024-05-21T09:00:00Z"
    assert tree.epoch_text("2026-01-01T00:00:00Z") == "2026-01-01T00:00:00Z"
    assert tree.epoch_text(None) is None
