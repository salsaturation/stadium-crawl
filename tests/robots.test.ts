import { describe, expect, it } from 'vitest';
import { isPathAllowed, parseRobots } from '../server/robots';

const UA = 'stadium-crawl/0.1';

describe('parseRobots + isPathAllowed', () => {
  it('allows everything when no rules match', () => {
    expect(isPathAllowed(parseRobots('User-agent: *\nDisallow: /admin'), '/away-fans', UA)).toBe(true);
  });

  it('disallows matching prefixes', () => {
    const p = parseRobots('User-agent: *\nDisallow: /tickets\nDisallow: /shop/item');
    expect(isPathAllowed(p, '/tickets/away', UA)).toBe(false);
    expect(isPathAllowed(p, '/shop/item/1', UA)).toBe(false);
    expect(isPathAllowed(p, '/visit', UA)).toBe(true);
  });

  it('allow beats disallow on equal-or-longer prefix', () => {
    const p = parseRobots('User-agent: *\nDisallow: /tickets\nAllow: /tickets/away');
    expect(isPathAllowed(p, '/tickets/away', UA)).toBe(true);
    expect(isPathAllowed(p, '/tickets/home', UA)).toBe(false);
  });

  it('honours a specific user-agent group over *', () => {
    const p = parseRobots('User-agent: *\nDisallow:\n\nUser-agent: stadium-crawl\nDisallow: /private');
    expect(isPathAllowed(p, '/private', UA)).toBe(false);
    expect(isPathAllowed(p, '/other', UA)).toBe(true);
  });

  it('parses crawl-delay', () => {
    expect(parseRobots('User-agent: *\nCrawl-delay: 5').crawlDelay).toBe(5);
    expect(parseRobots('User-agent: *\nDisallow: /x').crawlDelay).toBeNull();
  });

  it('handles comments and blank separators between groups', () => {
    const p = parseRobots('# comment\nUser-agent: *\nDisallow: /a\n\nUser-agent: goodbot\nDisallow: /b');
    expect(p.rules).toHaveLength(2);
  });
});
