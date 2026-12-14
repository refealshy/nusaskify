import mammoth from 'mammoth';
import { HttpError } from '../errors.js';
import { cleanText } from '../text.js';
import {
  type Block,
  looksLikeHeading,
  looksLikeTitle,
  numberedListsToItems,
  stripBullet,
} from './blocks.js';

// Word's "Title" and "Subtitle" styles are headings too; mammoth does not map them by default.
const STYLE_MAP = ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"];

/**
 * DOCX -> blocks.
 *
 * Unlike a PDF, a Word file knows its own structure. mammoth turns it into simple HTML
 * (h1-h6, p, ul/ol/li, table), which is read here block by block. The plain-text
 * export would lose exactly what structure-based chunking needs: which paragraphs
 * are headings, and which are list items.
 */
export async function parseDocx(buffer: Buffer): Promise<Block[]> {
  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { buffer },
      {
        styleMap: STYLE_MAP,
        // Pictures are not searchable text; this also keeps them out of the HTML.
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      },
    );
    html = result.value;
  } catch (err) {
    console.warn(`DOCX could not be parsed: ${err instanceof Error ? err.message : String(err)}`);
    throw new HttpError(
      422,
      'file_unreadable',
      'The file could not be read as a Word document. It may be damaged, or not a .docx file.',
    );
  }
  return htmlToBlocks(html);
}

const TOKEN = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>|([^<]+)/g;
const HEADING_TAG = /^h[1-6]$/;
// A whole paragraph given a heading style by mistake is still a paragraph.
const MAX_STYLED_HEADING_CHARS = 200;

type OpenList = { ordered: boolean; count: number; firstBlock: number };

/** Reads mammoth's HTML (simple and well-formed) into blocks. */
export function htmlToBlocks(html: string): Block[] {
  const blocks: Block[] = [];
  const styledHeadings = new Set<Block>();
  const openLists: OpenList[] = []; // innermost last
  let text = ''; // text of the block being read
  let boldText = ''; // the part of it that is bold
  let boldDepth = 0;
  // The table rows being read, innermost last: a cell can hold a table of its own.
  // `outerText` is what the cell around that inner table had said so far.
  const openRows: { cells: string[]; outerText: string }[] = [];

  const emit = (kind: Block['kind']) => {
    const clean = cleanText(text);
    const allBold = clean !== '' && cleanText(boldText) === clean;
    text = '';
    boldText = '';
    if (!clean) return;

    if (kind === 'list_item') {
      const list = openLists.at(-1);
      // Word does not store the numbers of a numbered list as text; put them back.
      blocks.push({ kind, text: `${list?.ordered ? `${list.count}.` : '-'} ${clean}` });
      return;
    }
    if (kind === 'heading' && clean.length <= MAX_STYLED_HEADING_CHARS) {
      const heading: Block = { kind, text: clean };
      styledHeadings.add(heading);
      blocks.push(heading);
      return;
    }
    // A list typed by hand, with "-" or "•" in front of each paragraph.
    const typedItem = stripBullet(clean);
    if (typedItem !== null) {
      blocks.push({ kind: 'list_item', text: `- ${typedItem}` });
      return;
    }
    // Not everyone uses heading styles. A heading can also be typed as normal text
    // ("3. Eligibility"), or be a short line in bold, or be the title on the first line.
    const isTitle = (allBold || blocks.length === 0) && looksLikeTitle(clean);
    blocks.push({ kind: isTitle || looksLikeHeading(clean) ? 'heading' : 'paragraph', text: clean });
  };

  const closeList = () => {
    const list = openLists.pop();
    const only = blocks.at(-1);
    if (!list?.ordered || list.count !== 1 || blocks.length !== list.firstBlock + 1 || !only) return;
    // A numbered list of one item. Its number cannot be trusted: Word files do not say
    // where a list continues, and this one probably continues an earlier list. Often it
    // is really a heading: typing "2. Eligibility" in Word makes a numbered list of it.
    const itemText = only.text.replace(/^1\. /, '');
    const isHeading = openLists.length === 0 && looksLikeTitle(itemText);
    blocks[blocks.length - 1] = isHeading
      ? { kind: 'heading', text: itemText }
      : { kind: 'list_item', text: `- ${itemText}` };
  };

  for (const [, closing, rawTag, rawText] of html.matchAll(TOKEN)) {
    if (rawText !== undefined) {
      const decoded = decodeEntities(rawText);
      text += decoded;
      if (boldDepth > 0) boldText += decoded;
      continue;
    }
    const tag = rawTag.toLowerCase();
    const inList = openLists.length > 0;

    if (tag === 'strong' || tag === 'b') {
      boldDepth += closing ? -1 : 1;
    } else if (tag === 'br') {
      text += ' ';
    } else if (tag === 'ul' || tag === 'ol') {
      if (closing) {
        closeList();
      } else {
        emit(inList ? 'list_item' : 'paragraph'); // text of the parent item, before a nested list
        openLists.push({ ordered: tag === 'ol', count: 0, firstBlock: blocks.length });
      }
    } else if (tag === 'li') {
      if (closing) {
        emit('list_item');
      } else {
        const list = openLists.at(-1);
        if (list) list.count += 1;
      }
    } else if (tag === 'tr') {
      if (closing) {
        const row = openRows.pop();
        const cells = (row?.cells ?? []).filter((cell) => cell !== '');
        if (cells.length > 0) blocks.push({ kind: 'paragraph', text: cells.join(' | ') });
        // Back in the cell around this table, if there is one: go on with its text.
        text = row?.outerText ?? '';
        boldText = '';
      } else {
        openRows.push({ cells: [], outerText: text });
        text = '';
        boldText = '';
      }
    } else if (tag === 'td' || tag === 'th') {
      if (closing) {
        openRows.at(-1)?.cells.push(cleanText(text));
        text = '';
        boldText = '';
      }
    } else if (HEADING_TAG.test(tag)) {
      if (closing) emit('heading');
    } else if (tag === 'p' && closing) {
      // Inside a table cell or a list item, the paragraph is part of that cell or item.
      if (openRows.length > 0 || inList) text += ' ';
      else emit('paragraph');
    }
  }
  emit('paragraph');
  return numberedListsToItems(blocks, styledHeadings);
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (!name.startsWith('#')) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    const isHex = name[1] === 'x' || name[1] === 'X';
    const codePoint = Number.parseInt(name.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
  });
}
