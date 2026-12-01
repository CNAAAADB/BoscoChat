import express from 'express';
import { searchArchivePages } from '../documents/archive-search.js';
import { parseArchiveKey } from '../documents/archive-keys.js';

export function createArchiveSearchRouter(pool) {
  const router = express.Router();
  // Public discovery, with no PDF download or direct object keys exposed.
  // Apply WAF/API Gateway rate limits before opening this endpoint to the Internet.
  router.get('/search', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const result = await searchArchivePages(pool, req.query.q, { year: req.query.year, month: req.query.month, publication: req.query.publication, mode: req.query.mode, page: req.query.page, pageSize: req.query.pageSize });
      // Explicit protocol marker for diagnosing frontend/backend deployment drift.
      res.set('X-BoscoChat-Search-API', 'paginated-v1');
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });
  router.get('/catalog', async (req, res, next) => {
    const page = Number(req.query.page ?? 1);
    const offset = (page - 1) * 24;
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) {
      return res.status(400).json({ error: { code: 'INVALID_PAGE', message: 'Página inválida.' } });
    }
    try {
      const [rows] = await pool.query(
        `SELECT d.id, d.publication, d.publication_year, d.s3_key,
                (SELECT MIN(p.page_number) FROM archive_pages p WHERE p.document_id = d.id) AS first_page
           FROM archive_documents d
          WHERE d.indexed_at IS NOT NULL
          HAVING first_page IS NOT NULL
          ORDER BY d.publication_year DESC, d.publication, d.id
          LIMIT 25 OFFSET ?`, [offset],
      );
      const issues = rows.slice(0, 24).map(({ id, publication, publication_year, first_page, s3_key }) => {
        const parsed = parseArchiveKey(s3_key);
        const date = publication === 'Boletín Salesiano' && parsed.status === 'recognized'
            && parsed.publication === publication && parsed.year === publication_year
          ? { month: parsed.month, issue_number: parsed.issueNumber } : {};
        return { id, publication, publication_year, first_page, ...date };
      });
      return res.json({ issues, has_more: rows.length > 24 });
    } catch (error) {
      return next(error);
    }
  });
  return router;
}
