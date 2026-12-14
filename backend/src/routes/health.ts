import { Router } from 'express';
import { config } from '../config.js';
import { pool } from '../db.js';
import { ollama } from '../ollama.js';

export const healthRouter = Router();

/**
 * @openapi
 * /api/health:
 *   get:
 *     summary: Check that the database (with pgvector) and Ollama (with the configured models) are ready
 *     tags: [System]
 *     description: The one endpoint that needs no `X-Tenant-Id` header.
 *     responses:
 *       200:
 *         description: Database and Ollama are ready
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Health'
 *       503:
 *         description: Something is not ready. The same body, with `ok` false and an `error` or `missing` that says what.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Health'
 */
healthRouter.get('/health', async (_req, res) => {
  const [database, models] = await Promise.all([checkDatabase(), checkOllama()]);
  const ok = database.ok && models.ok;
  res.status(ok ? 200 : 503).json({ ok, database, ollama: models });
});

async function checkDatabase() {
  try {
    const { rows } = await pool.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    return rows.length > 0
      ? { ok: true, pgvector: rows[0].extversion }
      : { ok: false, error: 'The vector extension is not installed in this database' };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

async function checkOllama() {
  try {
    const { models } = await ollama.list();
    const pulled = new Set(models.map((m) => m.name));
    // Ollama lists a model that was pulled as "llama3.2" under the name "llama3.2:latest".
    const withTag = (model: string) => (/:[^/]*$/.test(model) ? model : `${model}:latest`);
    const missing = [config.embeddingModel, config.chatModel].filter((m) => !pulled.has(withTag(m)));
    return { ok: missing.length === 0, host: config.ollamaHost, missing };
  } catch (err) {
    return { ok: false, host: config.ollamaHost, error: errorMessage(err) };
  }
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
