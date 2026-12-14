// Small text tools shared by the two chunking strategies.

// A fixed locale, so that the same text is split the same way on every machine.
const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/**
 * Splits text into sentences. The splitter knows no abbreviations: it also stops after
 * "Mr." or "No.", so a short "sentence" may be a fragment.
 */
export function splitSentences(text: string): string[] {
  return [...sentenceSegmenter.segment(text)].map((part) => part.segment.trim()).filter((sentence) => sentence !== '');
}

/** Joins consecutive pieces for as long as the result stays within the limit. */
export function pack(pieces: string[], limit: number, separator: string): string[] {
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

/** Last resort for text without a usable break, e.g. a table dumped as one "sentence". */
export function cutAtSpaces(text: string, limit: number): string[] {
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
