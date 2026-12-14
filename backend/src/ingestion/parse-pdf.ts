import { PasswordException, PDFParse } from 'pdf-parse';
import { HttpError } from '../errors.js';
import { cleanText } from '../text.js';
import {
  type Block,
  looksLikeHeading,
  looksLikeTitle,
  numberedListsToItems,
  stripBullet,
} from './blocks.js';

/**
 * PDF -> blocks.
 *
 * A PDF stores where each piece of text sits on the page, not what it is. What we get
 * back is the visual lines of each page: no paragraphs, no headings, no lists.
 * So the structure is rebuilt by guessing: see linesToBlocks.
 */
export async function parsePdf(data: Buffer): Promise<Block[]> {
  // pdf.js may take over the bytes it is given, so hand it a copy.
  const parser = new PDFParse({ data: new Uint8Array(data) });
  let pages: string[][];
  try {
    const result = await parser.getText({ pageJoiner: '' });
    pages = result.pages.map((page) =>
      page.text
        .split('\n')
        .map(cleanText)
        .filter((line) => line !== ''),
    );
  } catch (err) {
    if (err instanceof PasswordException) {
      throw new HttpError(
        422,
        'file_password_protected',
        'The PDF is password protected. Remove the password and upload it again.',
      );
    }
    console.warn(`PDF could not be parsed: ${err instanceof Error ? err.message : String(err)}`);
    throw new HttpError(422, 'file_unreadable', 'The PDF could not be read. It may be damaged.');
  } finally {
    await parser.destroy().catch(() => {});
  }
  return linesToBlocks(dropPageFurniture(pages).flat());
}

const EDGE_LINES = 2;
// "7", "Page 7", "Page 7 of 9", "7/9", "- 7 -"
const PAGE_NUMBER = /^(page\s+)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$|^[-–—]\s*\d{1,4}\s*[-–—]$/i;
const PAGE_COUNTER = /\bpage\s+\d+|\b\d+\s*(of|\/)\s*\d+\b/i;

/**
 * Removes running headers, footers and page numbers: lines at the top or bottom of a
 * page that repeat on most pages. Left in, they would end up in the middle of a
 * paragraph that continues on the next page.
 *
 * A line is not removed for looking like a page number alone. "180" as the last line of
 * a page can just as well be the last cell of a table, and losing it would lose the
 * number someone asks about. A page number is told by what it does: it is there on most
 * pages, and it goes up by one from each page to the next. In a file of one page
 * nothing is removed.
 */
export function dropPageFurniture(pages: string[][]): string[][] {
  const isEdge = (index: number, count: number) => index < EDGE_LINES || index >= count - EDGE_LINES;
  // What makes two lines "the same line", given the page (counted from 0) each is on.
  const key = (line: string, page: number) => {
    // A page number, in any form: "7", "Page 7 of 9", "- 7 -". Take away how far into
    // the file its page is, and every page number of one numbering leaves the same
    // rest: 1 for "1", "2", "3" on the first three pages. "2026" on the first page and
    // "180" on the second leave 2026 and 179.
    if (PAGE_NUMBER.test(line)) return `#page number ${Number(/\d+/.exec(line)?.[0]) - page}`;
    // Footers that differ only in their page counter, like "ACME - Page 1 of 9" and
    // "ACME - Page 2 of 9". Other lines must repeat exactly.
    return PAGE_COUNTER.test(line) ? line.replace(/\d+/g, '#') : line;
  };

  const pagesWithLine = new Map<string, number>();
  pages.forEach((lines, page) => {
    const edgeKeys = new Set(lines.filter((_, i) => isEdge(i, lines.length)).map((line) => key(line, page)));
    for (const k of edgeKeys) pagesWithLine.set(k, (pagesWithLine.get(k) ?? 0) + 1);
  });
  const needed = Math.max(2, Math.ceil(pages.length * 0.6));
  const repeats = (line: string, page: number) => (pagesWithLine.get(key(line, page)) ?? 0) >= needed;

  return pages.map((lines, page) => lines.filter((line, i) => !(isEdge(i, lines.length) && repeats(line, page))));
}

/**
 * Rebuilds headings, paragraphs and list items from visual lines.
 * - A line that looks like a heading becomes one. So does the first line of the
 *   document when it is short: a title.
 * - A line that starts with a bullet starts a list item.
 * - Other lines continue the paragraph or list item before them. Only the last line
 *   of a wrapped paragraph stops before the right margin, so a paragraph ends at a
 *   line that is clearly shorter than a full line and closes a sentence. A list item
 *   often has no full stop, so there the short line is enough.
 */
export function linesToBlocks(lines: string[]): Block[] {
  const fullWidth = typicalFullWidth(lines);
  const stopsEarly = (line: string) => fullWidth === 0 || line.length < fullWidth * 0.85;

  const blocks: Block[] = [];
  let open: Block | null = null; // the paragraph or list item that may still continue

  for (const [index, line] of lines.entries()) {
    const isTitle = index === 0 && looksLikeTitle(line) && stopsEarly(line);
    if (isTitle || looksLikeHeading(line)) {
      blocks.push({ kind: 'heading', text: line });
      open = null;
      continue;
    }

    const item = stripBullet(line);
    if (item !== null) {
      open = { kind: 'list_item', text: `- ${item}` };
      blocks.push(open);
    } else if (open) {
      open.text = joinLines(open.text, line);
    } else {
      open = { kind: 'paragraph', text: line };
      blocks.push(open);
    }

    const closesSentence = /[.!?:]["'”’)\]]*$/.test(line);
    if (stopsEarly(line) && (closesSentence || open.kind === 'list_item')) open = null;
  }
  return numberedListsToItems(blocks);
}

/** Length of a line that runs to the right margin; 0 when there are too few lines to tell. */
function typicalFullWidth(lines: string[]): number {
  if (lines.length < 8) return 0;
  const lengths = lines.map((line) => line.length).sort((a, b) => a - b);
  return lengths[Math.floor(lengths.length * 0.9)];
}

function joinLines(paragraph: string, line: string): string {
  if (!paragraph) return line;
  // "carried-" + "over": a word broken at its hyphen continues without a space.
  const brokenAtHyphen = /\p{L}-$/u.test(paragraph) && /^\p{L}/u.test(line);
  return brokenAtHyphen ? paragraph + line : `${paragraph} ${line}`;
}
