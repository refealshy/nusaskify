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

// A connection that waits in the pool can be closed from the other side: the database
// restarts, or the network drops. node-postgres reports that as an "error" event on the
// pool, and an "error" event that nobody listens to ends the whole process. Nothing has
// to be done about it: the pool has dropped that connection, and the next query opens a
// new one.
pool.on('error', (err) => {
  console.error(`A database connection was lost: ${err.message}`);
});
