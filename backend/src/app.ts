import express, { type ErrorRequestHandler } from 'express';
import swaggerUi from 'swagger-ui-express';
import { openapiSpec } from './openapi.js';
import { healthRouter } from './routes/health.js';

export const app = express();

app.use(express.json());

// Interactive API docs (Swagger UI) and the raw OpenAPI spec.
app.get('/api-docs.json', (_req, res) => {
  res.json(openapiSpec);
});
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openapiSpec));

app.use('/api', healthRouter);

// Unknown /api routes get a JSON 404 instead of Express's HTML page.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Express 5 also routes rejected promises from async handlers here.
const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err instanceof Error ? err.message : 'Internal server error' });
};
app.use(errorHandler);
