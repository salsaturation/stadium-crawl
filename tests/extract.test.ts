import { describe, expect, it } from 'vitest';
import { extractionToClaims, type ExtractionResult } from '../server/extract';

const PAGE = [
  'Visiting supporters are housed in the South Stand, blocks S1 to S4.',
  'The stadium is fully cashless.',
  'The Railway Tavern welcomes away fans from two hours before kick-off.',
].join(' ');

const extraction = (over: Partial<ExtractionResult> = {}): ExtractionResult => ({
  language: 'en',
  claims: [],
  pubs: [],
  ...over,
});

describe('extractionToClaims', () => {
  it('keeps claims whose quote is verbatim on the page', () => {
    const r = extractionToClaims(
      extraction({
        claims: [
          {
            field: 'away_section',
            value: 'South Stand S1-S4',
            quote: 'Visiting supporters are housed in the South Stand, blocks S1 to S4.',
            confidence: 0.9,
          },
        ],
      }),
      PAGE,
    );
    expect(r.fieldClaims).toHaveLength(1);
    expect(r.stats.inserted).toBe(1);
  });

  it('drops claims whose quote is not on the page (made-up fact guard)', () => {
    const r = extractionToClaims(
      extraction({
        claims: [{ field: 'away_section', value: 'North Stand', quote: 'Away fans sit in the North Stand.', confidence: 0.5 }],
      }),
      PAGE,
    );
    expect(r.fieldClaims).toHaveLength(0);
    expect(r.stats.droppedUnverified).toBe(1);
  });

  it('drops invalid field names and invalid enum values', () => {
    const r = extractionToClaims(
      extraction({
        claims: [
          { field: 'parking', value: 'x', quote: PAGE.slice(0, 40), confidence: 0.5 },
          { field: 'cashless', value: 'mostly', quote: 'The stadium is fully cashless.', confidence: 0.9 },
        ],
      }),
      PAGE,
    );
    expect(r.stats.droppedInvalid).toBe(2);
  });

  it('keeps valid enum values', () => {
    const r = extractionToClaims(
      extraction({
        claims: [{ field: 'cashless', value: 'yes', quote: 'The stadium is fully cashless.', confidence: 0.9 }],
      }),
      PAGE,
    );
    expect(r.fieldClaims[0]!.value).toBe('yes');
  });

  it('keeps pubs with valid stance and verified quote, drops the rest', () => {
    const r = extractionToClaims(
      extraction({
        pubs: [
          {
            name: 'The Railway Tavern',
            stance: 'away',
            quote: 'The Railway Tavern welcomes away fans from two hours before kick-off.',
            confidence: 0.8,
          },
          { name: 'Mystery Bar', stance: 'avoid', quote: 'Not on the page at all.', confidence: 0.4 },
          { name: '', stance: 'home', quote: PAGE.slice(0, 30), confidence: 0.9 },
        ],
      }),
      PAGE,
    );
    expect(r.pubClaims).toHaveLength(1);
    expect(r.pubClaims[0]!.name).toBe('The Railway Tavern');
    expect(r.stats.droppedUnverified).toBe(1);
    expect(r.stats.droppedInvalid).toBe(1);
  });
});
