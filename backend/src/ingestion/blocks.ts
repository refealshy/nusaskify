/**
 * What every parser produces: the document as an ordered list of blocks.
 * Chunking works on blocks, so it does not care whether the file was a PDF or a DOCX.
 */
export type Block = {
  kind: 'heading' | 'paragraph' | 'list_item';
  text: string;
};

const MAX_HEADING_CHARS = 80;
// "3. Eligibility", "2.1 Scope", "2.1. Scope", "IV. Leave", "A) General". The capital
// letter after the number keeps out a wrapped line such as "2.5 days of leave".
const NUMBERED = /^(\d{1,2}[.)]|\d{1,2}(\.\d{1,2}){1,3}[.)]?|[IVXLC]{1,7}[.)]|[A-Z][.)])\s+\p{Lu}/u;
// "Section 4", "Article II: Leave", "Appendix A – Forms", "Điều 5. Phạm vi"
const NAMED =
  /^(section|article|chapter|part|appendix|annex|clause|điều|chương|mục|phần|phụ lục)\s+(\d{1,3}|[IVXLC]{1,7}|[A-Z])(?![\p{L}\d])[.:]?\s*(.*)$/iu;

function isNamedHeading(text: string): boolean {
  const named = NAMED.exec(text);
  if (!named) return false;
  const [, , number, rest] = named;
  // The name may be in any case, the number may not: "Part A", not "part a".
  // And "Section 4 applies to all staff" is a wrapped line, not a heading.
  return /^(\d+|[IVXLC]+|[A-Z])$/.test(number) && (rest === '' || /^[–—-]?\s*\p{Lu}/u.test(rest));
}

/**
 * Guesses from the text alone whether a line is a heading. PDFs keep no styles, so
 * this is the only signal there: a short line with no closing punctuation that is
 * numbered ("3. Eligibility"), named ("Section 4") or written in capitals.
 */
export function looksLikeHeading(text: string): boolean {
  if (text.length > MAX_HEADING_CHARS || /[.,;:!?]$/.test(text)) return false;
  if (NUMBERED.test(text) || isNamedHeading(text)) return true;

  const letters = text.replace(/[^\p{L}]/gu, '');
  const isUpperCase = letters === letters.toUpperCase() && letters !== letters.toLowerCase();
  const words = text.split(' ').length;
  return isUpperCase && (letters.length >= 5 || (words >= 2 && letters.length >= 3));
}

/** A short line with no closing punctuation: could be a document title. */
export function looksLikeTitle(text: string): boolean {
  return text.length <= MAX_HEADING_CHARS && !/[.,;:!?]$/.test(text);
}

// What a typed list item starts with. \p{Co} is the "private use" range, which is
// where the bullets of Word's Symbol and Wingdings fonts end up in a PDF.
const BULLET = /^([•◦▪▫■□●○‣⁃∙·*–—-]|\p{Co})\s+(?=\S)/u;

/** "• a quiet place" -> "a quiet place". Null when the text does not start with a bullet. */
export function stripBullet(text: string): string | null {
  const bullet = BULLET.exec(text);
  return bullet ? text.slice(bullet[0].length) : null;
}

type Numbering = { style: string; value: number };

/** The "3." of "3. Eligibility", or the "B)" of "B) Scope" (B counts as 2). */
function leadingNumber(block: Block | undefined): Numbering | null {
  const match = block && /^(\d{1,2}|[A-Z])([.)])\s/.exec(block.text);
  if (!match) return null;
  const [, label, closer] = match;
  const isDigit = /\d/.test(label);
  return {
    style: (isDigit ? '1' : 'A') + closer,
    value: isDigit ? Number(label) : label.charCodeAt(0) - 'A'.charCodeAt(0) + 1,
  };
}

/**
 * Corrects one wrong guess of looksLikeHeading. The items of a numbered list look
 * exactly like numbered headings when they have no full stop:
 *
 *     1. Fill in the form
 *     2. Ask your line manager
 *
 * What tells them apart is what comes next. A heading has text under it; a list item
 * is followed by the next number. So:
 * - a numbered heading directly followed by the next number is a list item
 *   (the lines of a table of contents are such a list too);
 * - the last number of such a run is a list item as well, unless it has text under it
 *   and counts on from the heading before it: after the headings 1, 2 and 3, a "4."
 *   is the next heading, even when a list of three items comes just before it.
 *
 * `styled` holds the headings that are known to be headings, because the author gave
 * them a heading style. Those are left alone.
 */
export function numberedListsToItems(blocks: Block[], styled: ReadonlySet<Block> = new Set()): Block[] {
  const follows = (first: Numbering | null, second: Numbering | null) =>
    first !== null && second !== null && first.style === second.style && second.value === first.value + 1;
  const lastHeading = new Map<string, number>(); // numbering style -> number of the latest heading

  return blocks.map((block, i) => {
    if (block.kind !== 'heading') return block;
    const [before, own, after] = [blocks[i - 1], block, blocks[i + 1]].map(leadingNumber);
    if (own === null) return block;

    const next = blocks[i + 1];
    const hasTextUnder = next !== undefined && next.kind !== 'heading';
    const countsOn = own.value === (lastHeading.get(own.style) ?? 0) + 1;
    const endsList = follows(before, own) && !(hasTextUnder && countsOn);
    if (!styled.has(block) && (follows(own, after) || endsList)) return { ...block, kind: 'list_item' };

    lastHeading.set(own.style, own.value);
    return block;
  });
}
