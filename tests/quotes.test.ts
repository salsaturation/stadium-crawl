import { describe, expect, it } from 'vitest';
import { normaliseText, truncateQuote, verifyQuote } from '../server/quotes';

const PAGE = `Away fans are housed in the South Stand.\n\nBlocks S1 to S4   are reserved
for visiting supporters.  Tickets are digital only.`;

describe('verifyQuote', () => {
  it('finds an exact quote', () => {
    expect(verifyQuote('Away fans are housed in the South Stand.', PAGE)).toBe(true);
  });

  it('finds a quote across different whitespace', () => {
    expect(verifyQuote('Blocks S1 to S4 are reserved for visiting supporters.', PAGE)).toBe(true);
  });

  it('is case insensitive after normalisation', () => {
    expect(verifyQuote('away fans are housed in the south stand.', PAGE)).toBe(true);
  });

  it('rejects a quote that is not on the page', () => {
    expect(verifyQuote('Away fans are kept behind for 30 minutes.', PAGE)).toBe(false);
  });

  it('rejects an empty quote', () => {
    expect(verifyQuote('   ', PAGE)).toBe(false);
    expect(verifyQuote('', PAGE)).toBe(false);
  });

  it('rejects a partial-value paraphrase', () => {
    expect(verifyQuote('Blocks S1 and S4 are reserved', PAGE)).toBe(false);
  });
});

describe('normaliseText', () => {
  it('collapses whitespace and trims', () => {
    expect(normaliseText('  a\n\tb   c ')).toBe('a b c');
  });
});

describe('truncateQuote', () => {
  it('caps at 240 characters', () => {
    expect(truncateQuote('x'.repeat(300))).toHaveLength(240);
    expect(truncateQuote('short')).toBe('short');
  });
});
