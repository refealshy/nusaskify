export type Health = {
  ok: boolean;
  database: { ok: boolean; pgvector?: string; error?: string };
  ollama: { ok: boolean; host: string; missing?: string[]; error?: string };
};

export async function getHealth(): Promise<Health> {
  const res = await fetch('/api/health');
  // 503 still carries a JSON body that says what is not ready.
  if (!res.ok && res.status !== 503) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
