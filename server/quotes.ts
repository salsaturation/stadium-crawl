// The quote check (pipeline step 5). Code, not the model, verifies that the
// exact sentence a claim cites really appears in the fetched page text.

/**
 * Normalise for comparison: unicode NFKC, collapse all whitespace runs to a
 * single space, trim, and fold case. Whitespace normalisation is required by
 * the spec; case folding keeps the check robust to page styling.
 */
export function normaliseText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** True when the quote appears in the page text after normalisation. */
export function verifyQuote(quote: string, pageText: string): boolean {
  const q = normaliseText(quote);
  if (!q) return false;
  return normaliseText(pageText).includes(q);
}

/** Quotes exported to Squadvoy prove a single fact; keep them short. */
export const MAX_QUOTE_LENGTH = 240;

export function truncateQuote(quote: string): string {
  return quote.length <= MAX_QUOTE_LENGTH ? quote : quote.slice(0, MAX_QUOTE_LENGTH);
}
