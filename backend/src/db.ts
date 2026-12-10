import pg from 'pg';
import pgvector from 'pgvector/pg';
import { config } from './config.js';

// Read DATE columns as the plain 'YYYY-MM-DD' text Postgres sends. By default
// node-postgres builds a JS Date at local midnight, which becomes the previous day
// once it is printed in UTC in a JSON response (in any time zone ahead of UTC).
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  // Awaited for every new connection before it is used: teaches node-postgres to
  // read pgvector's `vector` type as number[]. To pass an embedding as a query
  // parameter, use pgvector.toSql(embedding).
  onConnect: (client) => pgvector.registerTypes(client),
});
