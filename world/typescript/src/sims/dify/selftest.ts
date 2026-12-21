// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import assert from 'node:assert/strict'
import { start } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { difySim } from './sim.ts'

let checks = 0

function check(name: string, fn: () => void): void {
  fn()
  checks += 1
  process.stdout.write(`  ok   ${String(checks).padStart(2, '0')} ${name}\n`)
}

async function getJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, JsonValue> }> {
  const res = await fetch(url, { headers })
  return { status: res.status, body: (await res.json()) as Record<string, JsonValue> }
}

async function postJson(
  url: string,
  payload: JsonValue,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, JsonValue> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  })
  return { status: res.status, body: (await res.json()) as Record<string, JsonValue> }
}

export async function selftest(fixtureRoot: string): Promise<void> {
  const started = await start(difySim, { port: 0, fixtureRoot, fixture: 'v1' })
  try {
    const base = started.endpoint

    // 1. Legacy v1 fixture compatibility and bogus dataset isolation.
    const v1Docs = await getJson(`${base}/datasets/kb-7f3a/documents`)
    check('legacy v1 fixture serves 5 documents on kb-7f3a', () => {
      assert.equal(v1Docs.status, 200)
      assert.equal((v1Docs.body.data as JsonValue[]).length, 5)
    })

    const bogusDocs = await getJson(`${base}/datasets/nonexistent-dataset-xyz/documents`)
    check('unknown datasetId returns 0 documents instead of leaking legacy rows', () => {
      assert.equal(bogusDocs.status, 200)
      assert.deepEqual(bogusDocs.body.data, [])
      assert.equal(bogusDocs.body.total, 0)
    })

    const bogusDoc = await getJson(`${base}/datasets/nonexistent-dataset-xyz/documents/doc-auth`)
    check('unknown datasetId returns 404 for document detail', () => {
      assert.equal(bogusDoc.status, 404)
    })

    const bogusRet = await postJson(`${base}/datasets/nonexistent-dataset-xyz/retrieve`, {
      query: 'rate limit',
    })
    check('unknown datasetId returns empty records on retrieve', () => {
      assert.equal(bogusRet.status, 200)
      assert.deepEqual(bogusRet.body.records, [])
    })

    // Live probe regression on v1: top_k=1 + score_threshold=0.90 returns ONLY [0.92].
    const v1Narrow = await postJson(`${base}/datasets/kb-7f3a/retrieve`, {
      query: 'rate limit',
      retrieval_model: {
        search_method: 'semantic_search',
        top_k: 1,
        score_threshold_enabled: true,
        score_threshold: 0.9,
      },
    })
    check('v1 retrieve with top_k=1 and threshold=0.90 returns only 0.92 hit', () => {
      assert.equal(v1Narrow.status, 200)
      const records = v1Narrow.body.records as Array<{ score: number }>
      assert.deepEqual(
        records.map((r) => r.score),
        [0.92],
      )
    })

    // 2. Legacy unit fixture compatibility in a separate run.
    const unitRun = `${base}/_run/unitcheck`
    const resetUnit = await postJson(`${unitRun}/reset`, { fixture: 'unit' })
    assert.equal(resetUnit.status, 200)
    const unitDocs = await getJson(`${unitRun}/datasets/dataset-1/documents`)
    check('legacy unit fixture serves 7 documents on dataset-1', () => {
      assert.equal(unitDocs.status, 200)
      assert.equal((unitDocs.body.data as JsonValue[]).length, 7)
    })

    // 3. Multi-dataset, segment filter, and retrieval_model checks in isolated run.
    const run = `${base}/_run/scoped`
    const resetEmpty = await postJson(`${run}/reset`, { world: { tables: {} } })
    assert.equal(resetEmpty.status, 200)

    const seed = await fetch(`${run}/_world/rows`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documents: [
          { id: 'da-1', datasetId: 'ds-a', name: 'Guide A', slug: 'guides/a', createdAt: 100 },
          { id: 'da-2', datasetId: 'ds-a', name: 'Notes.md', slug: null, createdAt: 100 },
          {
            id: 'da-3',
            datasetId: 'ds-a',
            name: 'Disabled Doc',
            slug: 'guides/off',
            createdAt: 100,
            enabled: false,
          },
          { id: 'db-1', datasetId: 'ds-b', name: 'Guide B', slug: 'guides/b', createdAt: 100 },
        ],
        segments: [
          { documentId: 'da-1', content: 'seg-1', status: 'completed', enabled: true, seq: 0 },
          { documentId: 'da-1', content: 'seg-2', status: 'completed', enabled: true, seq: 1 },
          { documentId: 'da-1', content: 'seg-3', status: 'completed', enabled: true, seq: 2 },
          { documentId: 'da-1', content: 'seg-off', status: 'completed', enabled: false, seq: 3 },
          { documentId: 'da-1', content: 'seg-idx', status: 'indexing', enabled: true, seq: 4 },
          { documentId: 'db-1', content: 'b-seg', status: 'completed', enabled: true, seq: 0 },
        ],
        retrievalRules: [
          { id: 'r-a-kw', datasetId: 'ds-a', keywords: 'alpha', searchMethod: 'keyword_search' },
          { id: 'r-a-all', datasetId: 'ds-a', keywords: 'alpha' },
          { id: 'r-b', datasetId: 'ds-b', keywords: 'alpha' },
        ],
        hits: [
          { ruleId: 'r-a-kw', documentId: 'da-2', content: 'kw-only', score: 0.99, seq: 0 },
          { ruleId: 'r-a-all', documentId: 'da-2', content: 'mid-score', score: 0.85, seq: 0 },
          { ruleId: 'r-a-all', documentId: 'da-1', content: 'top-score', score: 0.95, seq: 1 },
          { ruleId: 'r-a-all', documentId: 'da-1', content: 'low-score', score: 0.65, seq: 2 },
          { ruleId: 'r-a-all', documentId: 'da-3', content: 'hidden-doc', score: 0.98, seq: 3 },
          { ruleId: 'r-a-all', documentId: 'db-1', content: 'cross-ds-hit', score: 0.99, seq: 4 },
          { ruleId: 'r-b', documentId: 'db-1', content: 'b-hit', score: 0.9, seq: 0 },
        ],
      }),
    })
    assert.equal(seed.status, 200, await seed.text())

    // Dataset isolation on listDocuments, getDocument, listSegments.
    const dsADocs = await getJson(`${run}/datasets/ds-a/documents`)
    const dsBDocs = await getJson(`${run}/datasets/ds-b/documents`)
    const crossDoc = await getJson(`${run}/datasets/ds-a/documents/db-1`)
    const crossSeg = await getJson(`${run}/datasets/ds-a/documents/db-1/segments`)
    const legacyOnScoped = await getJson(`${run}/datasets/kb-7f3a/documents`)
    check('multi-dataset documents and segments are strictly isolated', () => {
      assert.deepEqual(
        (dsADocs.body.data as Array<{ id: string }>).map((d) => d.id),
        ['da-1', 'da-2', 'da-3'],
      )
      assert.deepEqual(
        (dsBDocs.body.data as Array<{ id: string }>).map((d) => d.id),
        ['db-1'],
      )
      assert.equal(crossDoc.status, 404)
      assert.equal(crossSeg.status, 404)
      assert.deepEqual(legacyOnScoped.body.data, [])
    })

    // Segment filtering & pagination.
    const allSegs = await getJson(`${run}/datasets/ds-a/documents/da-1/segments`)
    const liveSegsP1 = await getJson(
      `${run}/datasets/ds-a/documents/da-1/segments?status=completed&enabled=true&limit=2&page=1`,
    )
    const liveSegsP2 = await getJson(
      `${run}/datasets/ds-a/documents/da-1/segments?status=completed&enabled=true&limit=2&page=2`,
    )
    const disabledSegs = await getJson(`${run}/datasets/ds-a/documents/da-1/segments?enabled=false`)
    const indexingSegs = await getJson(
      `${run}/datasets/ds-a/documents/da-1/segments?status=indexing`,
    )
    const badEnabled = await getJson(`${run}/datasets/ds-a/documents/da-1/segments?enabled=yes`)
    check('listSegments filters by status and enabled and paginates filtered totals', () => {
      assert.equal((allSegs.body.data as JsonValue[]).length, 5)
      assert.deepEqual(
        (liveSegsP1.body.data as Array<{ content: string }>).map((s) => s.content),
        ['seg-1', 'seg-2'],
      )
      assert.equal(liveSegsP1.body.total, 3)
      assert.equal(liveSegsP1.body.has_more, true)
      assert.deepEqual(
        (liveSegsP2.body.data as Array<{ content: string }>).map((s) => s.content),
        ['seg-3'],
      )
      assert.equal(liveSegsP2.body.has_more, false)
      assert.deepEqual(
        (disabledSegs.body.data as Array<{ content: string }>).map((s) => s.content),
        ['seg-off'],
      )
      assert.deepEqual(
        (indexingSegs.body.data as Array<{ content: string }>).map((s) => s.content),
        ['seg-idx'],
      )
      assert.equal(badEnabled.status, 400)
    })

    // Retrieve: excludes disabled docs & cross-dataset docs, sorts by score desc.
    const retAll = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: { search_method: 'semantic_search', reranking_enable: false },
    })
    check('retrieve skips disabled/cross-dataset docs and sorts by score desc', () => {
      assert.equal(retAll.status, 200)
      const recs = retAll.body.records as Array<{ segment: { content: string }; score: number }>
      assert.deepEqual(
        recs.map((r) => [r.segment.content, r.score]),
        [
          ['top-score', 0.95],
          ['mid-score', 0.85],
          ['low-score', 0.65],
        ],
      )
    })

    // score_threshold ignored when score_threshold_enabled is false/omitted; applied when true.
    const retDisabledThresh = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        score_threshold_enabled: false,
        score_threshold: 0.9,
      },
    })
    const retEnabledThresh = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        score_threshold_enabled: true,
        score_threshold: 0.8,
        top_k: 1,
      },
    })
    check('retrieve enforces score_threshold only when enabled and caps by top_k', () => {
      assert.equal((retDisabledThresh.body.records as JsonValue[]).length, 3)
      const recs = retEnabledThresh.body.records as Array<{
        segment: { content: string }
        score: number
      }>
      assert.deepEqual(
        recs.map((r) => [r.segment.content, r.score]),
        [['top-score', 0.95]],
      )
    })

    // search_method pinning, omitted retrieval_model fallback, and validation.
    const retOmittedMethod = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
    })
    const retKw = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: { search_method: 'keyword_search' },
    })
    const retBadMethod = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: { search_method: 'bogus_method' },
    })
    check(
      'retrieve skips method-pinned rules when method is omitted and honors explicit pin',
      () => {
        const omittedRecs = retOmittedMethod.body.records as Array<{
          segment: { content: string }
        }>
        assert.deepEqual(
          omittedRecs.map((r) => r.segment.content),
          ['top-score', 'mid-score', 'low-score'],
        )
        const recs = retKw.body.records as Array<{ segment: { content: string } }>
        assert.deepEqual(
          recs.map((r) => r.segment.content),
          ['kw-only'],
        )
        assert.equal(retBadMethod.status, 400)
      },
    )

    // metadata_filtering_conditions: OR, AND, empty conditions, unknown field, invalid op.
    const retMetaSlug = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: {
          logical_operator: 'or',
          conditions: [{ name: 'slug', comparison_operator: 'in', value: ['guides/a'] }],
        },
      },
    })
    const retMetaName = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: {
          logical_operator: 'or',
          conditions: [{ name: 'document_name', comparison_operator: 'in', value: ['Notes.md'] }],
        },
      },
    })
    const retMetaAnd = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: {
          logical_operator: 'and',
          conditions: [
            { name: 'slug', comparison_operator: 'in', value: ['guides/a'] },
            { name: 'document_name', comparison_operator: 'in', value: ['Notes.md'] },
          ],
        },
      },
    })
    const retMetaUnknownField = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: {
          logical_operator: 'or',
          conditions: [{ name: 'other_field', comparison_operator: 'in', value: ['x'] }],
        },
      },
    })
    const retMetaEmpty = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: { logical_operator: 'or', conditions: [] },
      },
    })
    const retMetaBadOp = await postJson(`${run}/datasets/ds-a/retrieve`, {
      query: 'alpha',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: {
          logical_operator: 'or',
          conditions: [{ name: 'slug', comparison_operator: 'contains', value: ['a'] }],
        },
      },
    })
    check(
      'retrieve enforces metadata_filtering_conditions (in, or/and, empty, unknown field, bad op)',
      () => {
        assert.deepEqual(
          (retMetaSlug.body.records as Array<{ segment: { document_id: string } }>).map(
            (r) => r.segment.document_id,
          ),
          ['da-1', 'da-1'],
        )
        assert.deepEqual(
          (retMetaName.body.records as Array<{ segment: { document_id: string } }>).map(
            (r) => r.segment.document_id,
          ),
          ['da-2'],
        )
        assert.deepEqual(retMetaAnd.body.records, [])
        assert.deepEqual(retMetaUnknownField.body.records, [])
        assert.equal((retMetaEmpty.body.records as JsonValue[]).length, 3)
        assert.equal(retMetaBadOp.status, 400)
      },
    )

    // Dataset B retrieve sees only ds-b.
    const retB = await postJson(`${run}/datasets/ds-b/retrieve`, { query: 'alpha' })
    check('ds-b retrieve returns only ds-b hits', () => {
      const recs = retB.body.records as Array<{ segment: { content: string } }>
      assert.deepEqual(
        recs.map((r) => r.segment.content),
        ['b-hit'],
      )
    })

    // Custom metadataName === 'document_name' matches its slug even when title differs.
    const customSeed = await fetch(`${run}/_world/rows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documents: [
          {
            id: 'dc-1',
            datasetId: 'ds-c',
            name: 'Guide C Title',
            slug: 'guides/c-slug',
            metadataName: 'document_name',
            createdAt: 100,
          },
        ],
        retrievalRules: [{ id: 'r-c', datasetId: 'ds-c', keywords: 'custom' }],
        hits: [{ ruleId: 'r-c', documentId: 'dc-1', content: 'custom-hit', score: 0.9, seq: 0 }],
      }),
    })
    assert.equal(customSeed.status, 200, await customSeed.text())
    const retCustomSlug = await postJson(`${run}/datasets/ds-c/retrieve`, {
      query: 'custom',
      retrieval_model: {
        search_method: 'semantic_search',
        metadata_filtering_conditions: {
          logical_operator: 'or',
          conditions: [
            { name: 'document_name', comparison_operator: 'in', value: ['guides/c-slug'] },
          ],
        },
      },
    })
    check('metadataName=document_name matches slug when title differs', () => {
      const recs = retCustomSlug.body.records as Array<{ segment: { document_id: string } }>
      assert.deepEqual(
        recs.map((r) => r.segment.document_id),
        ['dc-1'],
      )
    })

    process.stdout.write(`dify selftest: ${String(checks)} checks passed\n`)
  } finally {
    await started.close()
  }
}
