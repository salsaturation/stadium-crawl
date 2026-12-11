import { describe, expect, it } from 'vitest';
import { fieldSupportProblem, isOneOffNotice, pubSupportProblem } from '../server/support';

describe('quote support', () => {
  it('an entrance is not a block', () => {
    const quote = 'Away supporters enter the Anfield Road End via entrances Q and R.';
    expect(fieldSupportProblem('away_section', 'Anfield Road End, blocks Q and R', quote)).toMatch(/block/);
    expect(fieldSupportProblem('away_entrance', 'Entrances Q and R', quote)).toBeNull();
  });
  it('no number the quote does not hold', () => {
    const quote = 'All supporters may be asked to show photo ID.';
    expect(fieldSupportProblem('id_policy', 'Photo ID may be requested; under 16s need an adult', quote)).toMatch(/number/);
    expect(fieldSupportProblem('id_policy', 'Photo ID may be requested', quote)).toBeNull();
  });
  it('a meeting point is somewhere people meet', () => {
    expect(fieldSupportProblem('away_meeting_point', 'The Arkles', 'The Arkles is a popular pub near the ground.')).toMatch(/meets/);
    expect(fieldSupportProblem('away_meeting_point', 'Stanley Park coach park', 'Away coaches park and fans gather at Stanley Park coach park.')).toBeNull();
  });
  it('a pub stance needs words that say it', () => {
    expect(pubSupportProblem('home', 'The Sandon is where the club was founded in 1892.')).toMatch(/home/);
    expect(pubSupportProblem('away', 'The Arkles welcomes away fans with colours.')).toBeNull();
  });
  it('a one-off match notice is not a standing arrangement', () => {
    const quote = 'For this fixture, Yates on Lime Street will be the designated pub for away supporters.';
    expect(isOneOffNotice(quote)).toBe(true);
    expect(pubSupportProblem('away', quote)).toMatch(/one match/);
  });
});
