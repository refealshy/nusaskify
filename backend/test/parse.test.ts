// Parsing: an uploaded file -> ordered blocks (headings, paragraphs, list items).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { HttpError } from '../src/errors.js';
import { type Block, numberedListsToItems } from '../src/ingestion/blocks.js';
import { htmlToBlocks } from '../src/ingestion/parse-docx.js';
import { dropPageFurniture, linesToBlocks } from '../src/ingestion/parse-pdf.js';
import { detectFileType, parseDocument } from '../src/ingestion/parse.js';
import { cleanText } from '../src/text.js';

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url));
const parse = async (name: string) => (await parseDocument({ name, buffer: await fixture(name) })).blocks;
const texts = (blocks: Block[], kind: Block['kind']) => blocks.filter((b) => b.kind === kind).map((b) => b.text);
const rejects = (status: number, code: string) => (err: unknown) =>
  err instanceof HttpError && err.status === status && err.code === code;

const heading = (text: string): Block => ({ kind: 'heading', text });
const paragraph = (text: string): Block => ({ kind: 'paragraph', text });

// ---------- real files ----------

test('PDF with numbered headings: headings are found and wrapped lines become paragraphs again', async () => {
  const blocks = await parse('annual-leave-policy.pdf');

  assert.deepEqual(texts(blocks, 'heading'), [
    'Annual Leave Policy',
    '1. Purpose',
    '2. Entitlement',
    '3. Applying for leave',
    '4. Carry-over',
    '5. Public holidays',
    '6. Leave during probation',
    '7. Leave when employment ends',
    '8. Contact',
  ]);
  // In the PDF this paragraph is three separate lines.
  assert.equal(
    blocks[2].text,
    'This policy sets out how much paid annual leave employees receive and how they apply for it. ' +
      'It applies to all employees, whatever their department or location.',
  );
  assert.ok(texts(blocks, 'paragraph').some((text) => text.includes('Carried-over days must be used by 31 March.')));
});

test('PDF without headings: title, bullets and a numbered list are found; page headers and footers are dropped', async () => {
  const blocks = await parse('company-laptop-guidelines.pdf');

  assert.deepEqual(texts(blocks, 'heading'), ['Company Laptop Guidelines']);
  assert.deepEqual(texts(blocks, 'list_item'), [
    '- the disk is encrypted',
    '- the screen locks after 5 minutes without use',
    '- the company VPN client is installed and up to date',
    '1. Call the IT Service Desk within 24 hours',
    '2. Change your network password from another device',
    '3. File a police report and send a copy to your line manager',
  ]);
  // Every page of the file has "Internal use only" at the top and "Page 1 of 2" at the bottom.
  const all = blocks.map((b) => b.text).join('\n');
  assert.doesNotMatch(all, /Internal use only|Page \d of \d/);
});

test('DOCX with heading styles: headings, bullets and numbered steps', async () => {
  const blocks = await parse('remote-work-policy.docx');

  assert.deepEqual(texts(blocks, 'heading'), [
    'Remote Work Policy', // Word's "Title" style
    '1. Purpose',
    '2. Eligibility',
    '3. Exceptions',
    '4. Working hours',
    '5. Equipment and data security',
    '6. Requesting remote work',
    'Review', // no heading style, only bold
  ]);
  assert.deepEqual(texts(blocks, 'list_item'), [
    '- a quiet place to work',
    '- a stable internet connection',
    '- keeping their screen out of sight of other people',
    // Word stores no numbers for a numbered list; they are put back.
    '1. Submit the request in the HR portal.',
    '2. The line manager approves or declines within 2 working days.',
    '3. HR records the approved days in the attendance system.',
  ]);
});

test('DOCX without heading styles: auto-numbered headings, a table and hand-typed bullets', async () => {
  const blocks = await parse('expense-claims-policy.docx');

  // The title is plain text. The three headings are what Word makes of a typed "1. Purpose":
  // a numbered list with one item each.
  assert.deepEqual(texts(blocks, 'heading'), [
    'Expense Claims Policy',
    'Purpose',
    'What can be claimed',
    'How to claim',
  ]);
  assert.deepEqual(texts(blocks, 'list_item'), [
    '1. Keep the original receipt',
    '2. Fill in the claim form within 30 days of the expense',
    '3. Send both to the finance team',
    '- Claims without a receipt are refused.',
    '- Claims above the daily limit need approval from a director.',
  ]);
  // One block per table row.
  const rows = texts(blocks, 'paragraph').filter((text) => text.includes(' | '));
  assert.deepEqual(rows, ['Expense | Limit per day', 'Meals | 50 dollars', 'Hotel | 180 dollars']);
});

// ---------- which files are accepted ----------

test('the file type comes from the content, not from the name', async () => {
  const pdf = await fixture('annual-leave-policy.pdf');
  const docx = await fixture('remote-work-policy.docx');

  assert.equal(detectFileType({ name: 'renamed.txt', buffer: pdf }), 'pdf');
  assert.equal(detectFileType({ name: 'renamed.pdf', buffer: docx }), 'docx');
});

test('other file types are rejected with a clear error', () => {
  const unsupported = rejects(415, 'unsupported_file_type');
  const text = Buffer.from('Annual leave: 14 days per year.');
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('xl/workbook.xml')]);
  const oldWord = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]);

  assert.throws(() => detectFileType({ name: 'notes.txt', buffer: text }), unsupported);
  assert.throws(() => detectFileType({ name: 'notes.pdf', buffer: text }), unsupported); // a text file named .pdf
  assert.throws(() => detectFileType({ name: 'budget.xlsx', buffer: zip }), unsupported);
  assert.throws(
    () => detectFileType({ name: 'policy.doc', buffer: oldWord }),
    (err) => unsupported(err) && /Save it as \.docx/.test((err as Error).message),
  );
});

test('a damaged file is rejected', async () => {
  const brokenPdf = Buffer.from('%PDF-1.7\nthis is not really a PDF');
  const brokenDocx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml, cut off')]);
  const unreadable = rejects(422, 'file_unreadable');

  await assert.rejects(parseDocument({ name: 'broken.pdf', buffer: brokenPdf }), unreadable);
  await assert.rejects(parseDocument({ name: 'broken.docx', buffer: brokenDocx }), unreadable);
});

test('a file with no text in it, like a scanned PDF, is rejected', async () => {
  // A valid PDF of one empty page.
  const emptyPage = Buffer.from(
    '%PDF-1.4\n' +
      '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
      '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n' +
      'trailer<</Root 1 0 R>>\n%%EOF\n',
  );
  await assert.rejects(parseDocument({ name: 'scan.pdf', buffer: emptyPage }), rejects(422, 'file_has_no_text'));
});

test('invisible characters are removed from extracted text', () => {
  // NUL (which the database cannot store), a tab, a non-breaking space, a soft hyphen, a zero-width space.
  const raw = `  Annual${String.fromCharCode(0)} leave:\t14${String.fromCharCode(0xa0)}days per cal${String.fromCharCode(0xad)}en${String.fromCharCode(0x200b)}dar year \n`;
  assert.equal(cleanText(raw), 'Annual leave: 14 days per calendar year');
});

// ---------- the guesses behind PDF parsing, on hand-made lines ----------

test('PDF pages: repeated header and footer lines and page numbers are removed', () => {
  const pages = [
    ['ACME Policies', 'Travel is booked through the travel desk.', 'Flights need approval.', 'Page 1 of 3'],
    ['ACME Policies', 'Hotels are booked the same way.', 'Keep all receipts.', 'Page 2 of 3'],
    ['ACME Policies', 'Claims are paid monthly.', '3'],
  ];
  assert.deepEqual(dropPageFurniture(pages), [
    ['Travel is booked through the travel desk.', 'Flights need approval.'],
    ['Hotels are booked the same way.', 'Keep all receipts.'],
    ['Claims are paid monthly.'],
  ]);
});

test('PDF lines: a paragraph ends at a short line that closes a sentence', () => {
  const lines = [
    'Employees may carry over up to five unused days into the next calendar year,',
    'and those days must be used by the end of March. Days that are not used by then',
    'are lost.',
    'Public holidays are not counted as annual leave. When a public holiday falls in a',
    'period of approved leave, that day is not deducted from the balance of the employee',
    'concerned.',
    'Part-time employees receive the same entitlement in proportion to the hours that',
    'they work.',
  ];
  const blocks = linesToBlocks(lines);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['paragraph', 'paragraph', 'paragraph'],
  );
  assert.ok(blocks[0].text.endsWith('are lost.'));
  assert.ok(blocks[1].text.startsWith('Public holidays'));
});

test('PDF lines: a wrapped line that only looks like a heading is not one', () => {
  const blocks = linesToBlocks([
    'Employees who are asked to work on a public holiday are paid at their normal rate and receive',
    '2.5 days of extra leave for every week worked in this way, as set out in',
    'Section 4 of this policy, and that leave must be taken within the same',
    'year.',
  ]);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['paragraph'],
  );
});

test('headings are recognised by their numbering, their name or their capitals', () => {
  const isHeading = (text: string) => linesToBlocks(['Some first line that is not a title, on purpose.', text])[1]?.kind === 'heading';

  for (const text of ['3. Eligibility', '2.1 Scope', 'IV. Leave', 'A) General', 'Section 4', 'Appendix A – Forms', 'Điều 5. Phạm vi áp dụng', 'WORKING HOURS']) {
    assert.ok(isHeading(text), text);
  }
  for (const text of ['Employees may work remotely', '3. Submit the form.', 'Phần mềm chỉ được cài từ kho phần mềm', 'HR']) {
    assert.ok(!isHeading(text), text);
  }
});

test('numbered list items without a full stop are told apart from numbered headings', () => {
  const blocks = numberedListsToItems([
    heading('1. Purpose'),
    paragraph('Why this policy exists.'),
    heading('2. Scope'),
    paragraph('Who it applies to.'),
    heading('3. How to apply'),
    paragraph('To apply for leave:'),
    heading('1. Fill in the form'),
    heading('2. Ask your line manager'),
    heading('3. Wait for the confirmation'),
    heading('4. Carry-over'),
    paragraph('Unused days move to the next year.'),
  ]);
  assert.deepEqual(texts(blocks, 'heading'), ['1. Purpose', '2. Scope', '3. How to apply', '4. Carry-over']);
  assert.deepEqual(texts(blocks, 'list_item'), [
    '1. Fill in the form',
    '2. Ask your line manager',
    '3. Wait for the confirmation',
  ]);
});

test('a numbered list followed by plain text is a list to its last item', () => {
  const blocks = numberedListsToItems([
    paragraph('To report a lost laptop:'),
    heading('1. Call the service desk'),
    heading('2. Change your password'),
    heading('3. File a police report'),
    paragraph('Personal use of the laptop is allowed in moderation.'),
  ]);
  assert.deepEqual(texts(blocks, 'heading'), []);
});

test('the lines of a table of contents are not headings', () => {
  const blocks = numberedListsToItems([
    heading('Contents'),
    heading('1. Purpose 2'),
    heading('2. Scope 2'),
    heading('3. Rules 3'),
    heading('1. Purpose'),
    paragraph('Why this policy exists.'),
  ]);
  assert.deepEqual(texts(blocks, 'heading'), ['Contents', '1. Purpose']);
});

// ---------- DOCX: the HTML that mammoth produces ----------

test('DOCX HTML: nested lists, bold headings and special characters', () => {
  const blocks = htmlToBlocks(
    '<p><strong>Benefits &amp; allowances</strong></p>' +
      '<p>Staff on <em>permanent</em> contracts receive:<br />the items below.</p>' +
      '<ul><li>Health insurance<ul><li>for the employee</li><li>for children &lt; 18</li></ul></li><li>A transport pass</li></ul>' +
      '<p><strong>Note that all benefits end on the last day of employment, including the transport pass.</strong></p>',
  );
  assert.deepEqual(blocks, [
    { kind: 'heading', text: 'Benefits & allowances' },
    { kind: 'paragraph', text: 'Staff on permanent contracts receive: the items below.' },
    { kind: 'list_item', text: '- Health insurance' },
    { kind: 'list_item', text: '- for the employee' },
    { kind: 'list_item', text: '- for children < 18' },
    { kind: 'list_item', text: '- A transport pass' },
    // Bold, but a whole sentence: not a heading.
    { kind: 'paragraph', text: 'Note that all benefits end on the last day of employment, including the transport pass.' },
  ]);
});
