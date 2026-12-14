// Uploads the sample documents (samples/manifest.json) through the API, each under its
// tenant and with its metadata. A document that is already there is left alone.
//
//   pnpm samples:load              upload what is missing
//   pnpm samples:load --replace    delete the sample documents first, then upload them all
//
// The API must be running (pnpm dev). API_URL says where, default http://localhost:3000.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { API_URL, api, failure, findSamples, readManifest, run, SAMPLES_DIR, type SampleDocument, table } from './samples.js';

run(async () => {
  const { values } = parseArgs({ options: { replace: { type: 'boolean', default: false } } });
  const manifest = await readManifest();
  const before = await findSamples(manifest);
  console.log(`Loading ${manifest.length} sample documents into ${API_URL}\n`);

  for (const sample of manifest) {
    const name = `${sample.tenant}: ${sample.title} v${sample.version}`;
    const existing = before.get(sample.key);
    if (existing && !values.replace) {
      console.log(`  already there   ${name}`);
      continue;
    }
    if (existing) {
      const deleted = await api('DELETE', `/api/documents/${existing.id}`, { tenant: sample.tenant });
      if (deleted.status !== 204) throw failure(`Deleting ${name}`, deleted);
    }
    const started = Date.now();
    const uploaded = await api('POST', '/api/documents', { tenant: sample.tenant, form: await uploadForm(sample) });
    if (uploaded.status !== 201) throw failure(`Uploading ${sample.file}`, uploaded);
    console.log(`  ${existing ? 'replaced' : 'uploaded'}        ${name}   (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  }

  // What the API holds now, and whether it sees each document as the set means it.
  const after = await findSamples(manifest);
  const rows: (string | number)[][] = [['id', 'tenant', 'document', 'in effect', 'status', 'searched', 'chunks: structure', 'semantic']];
  const surprises: string[] = [];
  for (const sample of manifest) {
    const document = after.get(sample.key);
    if (!document) throw new Error(`${sample.title} v${sample.version} was uploaded but is not in the list of ${sample.tenant}`);
    rows.push([
      document.id,
      sample.tenant,
      `${document.title} v${document.version}`,
      `${document.valid_from} to ${document.valid_to ?? '(no end)'}`,
      document.status,
      document.searchable ? 'yes' : 'no',
      document.chunk_counts.structure,
      document.chunk_counts.semantic,
    ]);
    const name = `${sample.tenant}: ${sample.title} v${sample.version}`;
    if (sample.expired && document.searchable) surprises.push(`${name} is an expired version, but the API still searches it`);
    if (!sample.expired && !document.searchable) surprises.push(`${name} is in effect, but the API does not search it`);
  }
  console.log(`\n${table(rows)}`);
  if (surprises.length > 0) throw new Error(`\nNot as the sample set means it:\n  ${surprises.join('\n  ')}`);
  console.log('\nNext: pnpm samples:questions');
});

async function uploadForm(sample: SampleDocument): Promise<FormData> {
  const form = new FormData();
  const bytes = await readFile(new URL(sample.file, SAMPLES_DIR));
  form.set('file', new Blob([bytes]), path.basename(sample.file));
  form.set('title', sample.title);
  form.set('version', String(sample.version));
  form.set('valid_from', sample.valid_from);
  if (sample.valid_to) form.set('valid_to', sample.valid_to);
  return form;
}
