/**
 * Tidies text that came from outside (a parsed file, a form field): one line, single
 * spaces, and none of the invisible characters that files are full of. Some of those,
 * like the NUL character, cannot even be stored in the database.
 */
export function cleanText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\s/g, ' ') // tabs, line breaks and non-breaking spaces become plain spaces
    .replace(/[\p{Cc}\p{Cf}]/gu, '') // control codes, soft hyphens, zero-width characters
    .replace(/ +/g, ' ')
    .trim();
}
