import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import express from 'express';
import { createArchiveSearchRouter } from '../src/routes/archive-search.js';
import { createArchiveDocumentRouter } from '../src/routes/archive-documents.js';

async function withServer(router, path, callback) {
  const app = express();
  app.use(path, router);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await callback('http://127.0.0.1:' + server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('public archive discovery paginates results without a session', async () => {
  const statements = [];
  const pool = { async execute(sql, params) {
    statements.push({ sql, params });
    if (sql.includes('COUNT(*)')) {
      assert.deepEqual(params, ['Bosco', null, null, null, null]);
      return [[{ total: 81 }]];
    }
    assert.match(sql, /LIMIT \? OFFSET \?/);
    return [[{ document_id: 7, publication: 'Don Bosco en España', publication_year: 1922, page_number: 12, text_content: 'Bosco' }]];
  } };
  await withServer(createArchiveSearchRouter(pool), '/api/archive', async (base) => {
    const response = await fetch(base + '/api/archive/search?q=Bosco');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-boscochat-search-api'), 'paginated-v1');
    const payload = await response.json();
    assert.equal(payload.results.length, 1);
    assert.equal(payload.results[0].page_number, 12);
    assert.deepEqual({ total: payload.total, page: payload.page, pageSize: payload.pageSize, totalPages: payload.totalPages },
      { total: 81, page: 1, pageSize: 10, totalPages: 9 });
    assert.deepEqual(statements[1].params, ['Bosco', 'Bosco', null, null, null, null, 10, 0]);

    const later = await fetch(base + '/api/archive/search?q=Bosco&page=3&pageSize=20');
    assert.equal(later.status, 200);
    const laterPayload = await later.json();
    assert.deepEqual({ page: laterPayload.page, pageSize: laterPayload.pageSize, totalPages: laterPayload.totalPages },
      { page: 3, pageSize: 20, totalPages: 5 });
    assert.deepEqual(statements[3].params, ['Bosco', 'Bosco', null, null, null, null, 20, 40]);

    for (const invalid of ['page=0', 'page=abc', 'pageSize=1000']) {
      const response = await fetch(base + '/api/archive/search?q=Bosco&' + invalid);
      assert.equal(response.status, 400, invalid);
    }
    assert.equal(statements.length, 4, 'invalid pagination must not reach the database');
  });
});

test('anonymous users cannot retrieve a full source page', async () => {
  const authService = { async session() { return null; } };
  const pool = { async execute() { throw new Error('database should not be accessed'); } };
  await withServer(createArchiveDocumentRouter(pool, authService), '/api/archive/documents', async (base) => {
    const response = await fetch(base + '/api/archive/documents/7/pages/12');
    assert.equal(response.status, 401);
  });
});

test('authenticated source page returns only the requested document page', async () => {
  const authService = { async session() { return { id: 1, role: 'free' }; } };
  let values;
  const pool = { async execute(sql, params) {
    values = params;
    return [[{ id: 7, page_number: 12, publication: 'Don Bosco en España', publication_year: 1922, text_content: 'Texto de la página' }]];
  } };
  await withServer(createArchiveDocumentRouter(pool, authService), '/api/archive/documents', async (base) => {
    const response = await fetch(base + '/api/archive/documents/7/pages/12', { headers: { cookie: 'boscochat_session=test' } });
    assert.equal(response.status, 200);
    assert.deepEqual(values, [7, 12]);
    assert.equal((await response.json()).page.page_number, 12);
  });
});

test('catalog lists indexed publications with pages, exposing only metadata and bounded pages', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, publication: 'Revista', publication_year: 2000, first_page: 1 }));
  const pool = { async query(sql, params) {
    assert.match(sql, /WHERE d.indexed_at IS NOT NULL/);
    assert.match(sql, /HAVING first_page IS NOT NULL/);
    assert.doesNotMatch(sql, /s3_key|text_content/);
    assert.deepEqual(params, [24]);
    return [rows];
  } };
  await withServer(createArchiveSearchRouter(pool), '/api/archive', async (base) => {
    const result = await fetch(base + '/api/archive/catalog?page=2');
    assert.deepEqual(await result.json(), { issues: rows.slice(0, 24), has_more: true });
    assert.equal((await fetch(base + '/api/archive/catalog?page=0')).status, 400);
  });
});

test('catalog applies the publication filter before pagination and rejects invalid sources', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: i + 25, publication: 'Boletín Salesiano', publication_year: 2000, first_page: 1,
  }));
  const calls = [];
  const pool = { async query(sql, params) {
    calls.push(params);
    assert.match(sql, /WHERE d\.indexed_at IS NOT NULL\s+AND d\.publication = \?[\s\S]+LIMIT 25 OFFSET \?/);
    return [rows];
  } };
  await withServer(createArchiveSearchRouter(pool), '/api/archive', async (base) => {
    const url = new URL(base + '/api/archive/catalog');
    url.search = new URLSearchParams({ page: '2', publication: 'Boletín Salesiano' });
    const result = await fetch(url);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('x-boscochat-catalog-api'), 'publication-filter-v1');
    assert.deepEqual(await result.json(), { issues: rows.slice(0, 24), has_more: true });
    assert.equal((await fetch(base + '/api/archive/catalog?publication=unknown')).status, 400);
    assert.equal((await fetch(base + '/api/archive/catalog?publication=a&publication=b')).status, 400);
    assert.deepEqual(calls, [['Boletín Salesiano', 24]]);
  });
});
