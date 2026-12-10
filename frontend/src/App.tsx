import { useEffect, useState } from 'react';
import { getHealth, type Health } from './api';

export default function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getHealth()
      .then(setHealth)
      .catch((err: Error) => setError(err.message));
  }, []);

  return (
    <main>
      <h1>NUSAskify</h1>
      <p className="muted">Internal policy Q&amp;A</p>

      <section>
        <h2>System status</h2>
        {error && <p className="bad">Backend unreachable: {error}</p>}
        {!health && !error && <p>Checking…</p>}
        {health && (
          <ul>
            <li className={health.database.ok ? 'good' : 'bad'}>
              Database: {health.database.ok ? `pgvector ${health.database.pgvector}` : health.database.error}
            </li>
            <li className={health.ollama.ok ? 'good' : 'bad'}>
              Ollama:{' '}
              {health.ollama.ok
                ? 'models ready'
                : (health.ollama.error ?? `missing ${health.ollama.missing?.join(', ')}`)}
            </li>
          </ul>
        )}
      </section>
    </main>
  );
}
