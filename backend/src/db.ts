import pg from 'pg';
import pgvector from 'pgvector/pg';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  // Awaited for every new connection before it is used: teaches node-postgres to
  // read pgvector's `vector` type as number[]. To pass an embedding as a query
  // parameter, use pgvector.toSql(embedding).
  onConnect: (client) => pgvector.registerTypes(client),
});
