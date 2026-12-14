import type { Block } from './blocks.js';
import type { ChunkSizes } from './chunk-structure.js';
import { cutAtSpaces, pack, splitSentences } from './split-text.js';

/** Turns texts into vectors: one vector per text, in the same order. */
export type Embed = (texts: string[]) => Promise<number[][]>;

/** A small unit of text that chunks are built from: a sentence, or a whole list. */
export type Piece = {
  text: string;
  /** True when the piece starts on a new line of the document, false when it continues a paragraph. */
  newLine: boolean;
};

/**
 * Semantic chunking: cut the text where the meaning changes, whatever the layout says.
 *
 * 1. Split the text into small pieces (sentences).
 * 2. Embed each piece.
 * 3. Compute the cosine similarity between each piece and the next one.
 * 4. Go through the pieces in order. A piece joins the current chunk as long as the
 *    similarity stays up. Where it drops, or where the chunk would become too long,
 *    a new chunk starts.
 *
 * The embedding function is passed in, so that this file needs no model to be tested.
 */
export async function chunkBySemantics(blocks: Block[], sizes: ChunkSizes, embed: Embed): Promise<string[]> {
  const pieces = splitIntoPieces(blocks, sizes.maxChars);
  if (pieces.length === 0) return [];

  const vectors = await embed(pieces.map((piece) => piece.text));
  // similarities[i] compares piece i with piece i + 1: one number per gap between two pieces.
  const similarities = pieces.slice(1).map((_, i) => cosineSimilarity(vectors[i], vectors[i + 1]));

  return groupPieces(pieces, similarities, sizes);
}

// A sentence shorter than this says too little to be compared with its neighbours
// ("See section 4."), and it is often not a sentence at all: the splitter also stops
// after "Mr." or "No.". It joins the sentence next to it.
const MIN_SENTENCE_CHARS = 40;

/**
 * Step 1: the document as a row of small pieces. A piece is a sentence, except that:
 * - a heading is not a piece of its own: it stays on top of the sentence after it;
 * - a list is one piece: an item alone ("- a quiet place to work") means little;
 * - a line that ends with a colon stays with what it introduces.
 */
export function splitIntoPieces(blocks: Block[], maxChars: number): Piece[] {
  const pieces: Piece[] = [];
  let headings: string[] = []; // headings read so far that still wait for their text
  let inList = false; // the last piece is a list that the next item can still join

  for (const block of blocks) {
    if (block.text.trim() === '') continue;
    if (block.kind === 'heading') {
      headings.push(block.text);
      inList = false;
      continue;
    }
    if (block.kind === 'list_item' && inList) {
      pieces[pieces.length - 1].text += `\n${block.text}`;
      continue;
    }

    const texts = block.kind === 'list_item' ? [block.text] : joinShortSentences(splitSentences(block.text));
    texts.forEach((text, i) => {
      const onTop = i === 0 ? headings.map((heading) => `${heading}\n`).join('') : '';
      pieces.push({ text: onTop + text, newLine: i === 0 });
    });
    headings = [];
    inList = block.kind === 'list_item';
  }

  // Headings at the very end, with nothing under them.
  if (headings.length > 0) {
    const last = pieces.at(-1);
    if (last) last.text += `\n${headings.join('\n')}`;
    else pieces.push({ text: headings.join('\n'), newLine: true });
  }

  return joinIntroductions(pieces).flatMap((piece) => cutToFit(piece, maxChars));
}

function joinShortSentences(sentences: string[]): string[] {
  const joined: string[] = [];
  let waiting = ''; // short text that waits for the sentence after it
  for (const sentence of sentences) {
    const text = waiting ? `${waiting} ${sentence}` : sentence;
    if (text.length < MIN_SENTENCE_CHARS) {
      waiting = text;
    } else {
      joined.push(text);
      waiting = '';
    }
  }
  // A short sentence that ends the paragraph has none after it: it joins the one before.
  if (waiting) {
    if (joined.length > 0) joined[joined.length - 1] += ` ${waiting}`;
    else joined.push(waiting);
  }
  return joined;
}

/** "The daily limits are:" and the lines it introduces become one piece. */
function joinIntroductions(pieces: Piece[]): Piece[] {
  const joined: Piece[] = [];
  for (const piece of pieces) {
    const previous = joined.at(-1);
    if (previous && previous.text.endsWith(':')) previous.text = joinPieces([previous, piece]);
    else joined.push({ ...piece });
  }
  return joined;
}

/** A piece may not be longer than a chunk: a long list is cut between its lines, a long sentence at spaces. */
function cutToFit(piece: Piece, maxChars: number): Piece[] {
  if (piece.text.length <= maxChars) return [piece];
  const lines = piece.text.split('\n').flatMap((line) => cutAtSpaces(line, maxChars));
  return pack(lines, maxChars, '\n').map((text, i) => ({ text, newLine: i === 0 ? piece.newLine : true }));
}

/** The pieces as one text again: a line break where the document had one, a space otherwise. */
function joinPieces(pieces: Piece[]): string {
  return pieces.reduce((text, piece, i) => (i === 0 ? piece.text : text + (piece.newLine ? '\n' : ' ') + piece.text), '');
}

/**
 * Step 3: how alike two vectors point, whatever their lengths. 1 = same direction
 * (same meaning), 0 = unrelated, -1 = opposite.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let squaresA = 0;
  let squaresB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    squaresA += a[i] * a[i];
    squaresB += b[i] * b[i];
  }
  const lengths = Math.sqrt(squaresA * squaresB);
  return lengths === 0 ? 0 : dot / lengths;
}

/**
 * Step 4's question: is the similarity at this gap low?
 *
 * It is judged against its neighbours, not against a fixed number: the similarity is
 * low where it dips, that is, where it is lower than both the gap before and the gap
 * after. A fixed number does not carry over from one text to the next. Measured with
 * qwen3-embedding:0.6b on the files in test/fixtures: in one policy neighbouring
 * sentences score around 0.43, in another around 0.49, and a change of section scored
 * 0.53 between gaps of 0.64 and 0.74, which is more than many pairs of sentences that
 * belong together.
 *
 * The price of this rule: of two low gaps next to each other only the lower one counts,
 * so a topic that is a single piece cannot be cut off on both sides.
 */
export function isDip(similarities: number[], gap: number): boolean {
  const here = similarities[gap];
  const before = similarities[gap - 1];
  const after = similarities[gap + 1];
  if (before === undefined && after === undefined) return false; // a single gap: nothing to compare with
  return (before === undefined || here < before) && (after === undefined || here < after);
}

/** Pieces `first` to `last` of the document, which together make one chunk. */
type Range = { first: number; last: number };

/**
 * Step 4: go through the pieces in order and decide where one chunk ends and the next
 * begins. `similarities[i]` is the similarity between piece i and piece i + 1.
 */
export function groupPieces(pieces: Piece[], similarities: number[], sizes: ChunkSizes): string[] {
  if (pieces.length === 0) return [];
  const length = lengthOfRange(pieces);

  const chunks: Range[] = [];
  let current: Range = { first: 0, last: 0 };
  for (let next = 1; next < pieces.length; next++) {
    const similarityIsLow = isDip(similarities, next - 1);
    const tooLong = length(current.first, next) > sizes.maxChars;
    if (similarityIsLow || tooLong) {
      chunks.push(current);
      current = { first: next, last: next };
    } else {
      current.last = next;
    }
  }
  chunks.push(current);

  return joinShortChunks(chunks, pieces, similarities, sizes).map(({ first, last }) =>
    joinPieces(pieces.slice(first, last + 1)),
  );
}

/** Gives a function that tells how long the text of pieces `first` to `last` is. */
function lengthOfRange(pieces: Piece[]) {
  return (first: number, last: number) => joinPieces(pieces.slice(first, last + 1)).length;
}

/**
 * A chunk too short to mean much on its own, such as one sentence cut off on both
 * sides, joins the neighbouring chunk it is more similar to.
 */
function joinShortChunks(chunks: Range[], pieces: Piece[], similarities: number[], { maxChars, minChars }: ChunkSizes): Range[] {
  const length = lengthOfRange(pieces);
  const done: Range[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const before = done.at(-1);
    const after = chunks[i + 1];

    if (length(chunk.first, chunk.last) < minChars) {
      const canJoinBefore = before !== undefined && length(before.first, chunk.last) <= maxChars;
      const canJoinAfter = after !== undefined && length(chunk.first, after.last) <= maxChars;
      // The similarity across each of the chunk's two borders.
      const toBefore = canJoinBefore ? similarities[chunk.first - 1] : -Infinity;
      const toAfter = canJoinAfter ? similarities[chunk.last] : -Infinity;

      if (canJoinBefore && toBefore >= toAfter) {
        before.last = chunk.last;
        continue;
      }
      if (canJoinAfter) {
        after.first = chunk.first; // the next round looks at the chunk this makes
        continue;
      }
    }
    done.push(chunk);
  }
  return done;
}
