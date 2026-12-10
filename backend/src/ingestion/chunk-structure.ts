import type { Block } from './blocks.js';

export type ChunkSizes = {
  /** A chunk is split before it grows beyond this many characters. */
  maxChars: number;
  /** In a document without sections, a paragraph shorter than this joins its neighbour. */
  minChars: number;
};

/**
 * Structure-based chunking: follow the document's own outline.
 *
 * - A document with headings is cut into its sections: one chunk per heading, with
 *   everything under it.
 * - A document without headings is cut into its paragraphs.
 *
 * Text too long for one chunk is split between paragraphs, then between sentences.
 */
export function chunkByStructure(blocks: Block[], sizes: ChunkSizes): string[] {
  // Headings divide a document into sections only when one of them comes after some
  // text. A title on the first line, with no heading after it, divides nothing.
  const firstText = blocks.findIndex((block) => block.kind !== 'heading');
  const hasSections = firstText !== -1 && blocks.some((block, i) => i > firstText && block.kind === 'heading');
  return hasSections ? chunkBySection(blocks, sizes.maxChars) : chunkByParagraph(blocks, sizes);
}

/** One chunk per section: a heading and everything under it. */
function chunkBySection(blocks: Block[], maxChars: number): string[] {
  const chunks: string[] = [];
  // The section being read. It has several headings when some of them have nothing
  // under them, like a title right above "1. Purpose": they all go on top of the
  // same chunk, instead of becoming chunks that hold a heading and nothing else.
  let headings: string[] = [];
  let body: string[] = [];

  for (const block of blocks) {
    if (block.kind !== 'heading') {
      body.push(block.text);
      continue;
    }
    if (body.length > 0) {
      chunks.push(...splitToFit(headings.join('\n'), body, maxChars));
      headings = [];
      body = [];
    }
    headings.push(block.text);
  }

  if (body.length > 0) {
    chunks.push(...splitToFit(headings.join('\n'), body, maxChars));
  } else if (headings.length > 0) {
    // Headings at the very end, with nothing under them.
    const tail = headings.join('\n');
    if (chunks.length > 0) chunks[chunks.length - 1] += `\n${tail}`;
    else chunks.push(tail);
  }
  return chunks;
}

/** One chunk per paragraph, together with the list items that follow it. */
function chunkByParagraph(blocks: Block[], sizes: ChunkSizes): string[] {
  const paragraphs: string[][] = [];
  for (const block of blocks) {
    const current = paragraphs.at(-1);
    if (current && block.kind === 'list_item') current.push(block.text);
    else paragraphs.push([block.text]);
  }
  const chunks = paragraphs.flatMap((lines) => splitToFit('', lines, sizes.maxChars));
  return mergeShort(chunks, sizes);
}

/**
 * Turns a heading and the lines under it into one chunk, or into several when one
 * would be too long. The heading is repeated on every part, so that each part still
 * says what it is about.
 */
function splitToFit(heading: string, lines: string[], maxChars: number): string[] {
  const prefix = heading ? `${heading}\n` : '';
  const whole = prefix + lines.join('\n');
  if (whole.length <= maxChars) return [whole];

  // Room for text on each part once the heading is on it.
  const room = Math.max(maxChars - prefix.length, Math.floor(maxChars / 2));
  const parts = pack(
    lines.flatMap((line) => splitLongText(line, room)),
    room,
    '\n',
  );
  return parts.map((part) => prefix + part);
}

/** Splits text longer than the limit between sentences. */
function splitLongText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const sentences = splitSentences(text).flatMap((sentence) => cutAtSpaces(sentence, limit));
  return pack(sentences, limit, ' ');
}

/** Joins consecutive pieces for as long as the result stays within the limit. */
function pack(pieces: string[], limit: number, separator: string): string[] {
  const packed: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (current && current.length + separator.length + piece.length > limit) {
      packed.push(current);
      current = piece;
    } else {
      current = current ? current + separator + piece : piece;
    }
  }
  if (current) packed.push(current);
  return packed;
}

// A fixed locale, so that the same text is split the same way on every machine.
const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

function splitSentences(text: string): string[] {
  return [...sentenceSegmenter.segment(text)].map((part) => part.segment.trim()).filter((sentence) => sentence !== '');
}

/** Last resort for one "sentence" longer than the limit, e.g. a table dumped as text. */
function cutAtSpaces(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const space = rest.lastIndexOf(' ', limit);
    const cut = space > 0 ? space : limit;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/**
 * A very short paragraph, such as a title or a line that introduces what follows,
 * means little alone. It is joined to the paragraph after it.
 */
function mergeShort(chunks: string[], { minChars, maxChars }: ChunkSizes): string[] {
  const fits = (a: string, b: string) => a.length + 1 + b.length <= maxChars;
  const merged: string[] = [];
  for (const chunk of chunks) {
    const previous = merged.at(-1);
    if (previous !== undefined && previous.length < minChars && fits(previous, chunk)) {
      merged[merged.length - 1] = `${previous}\n${chunk}`;
    } else {
      merged.push(chunk);
    }
  }
  // A short paragraph at the very end has none after it: it joins the one before.
  if (merged.length >= 2) {
    const last = merged[merged.length - 1];
    const before = merged[merged.length - 2];
    if (last.length < minChars && fits(before, last)) merged.splice(-2, 2, `${before}\n${last}`);
  }
  return merged;
}
