// Reconcile (pipeline step 6) and coverage-state logic. Pure functions over
// claims plus their latest decision, so tests can exercise them without a DB.

import { isFieldStale, isPubStale } from './staleness';
import { normaliseText } from './quotes';
import type { CellState, GuideField } from './fields';

export interface ReviewedClaim {
  id: number;
  /** Raw claim value as stored (field value text, or JSON pub payload). */
  value: string;
  /** Date the underlying fact was confirmed (YYYY-MM-DD), if known. */
  checked_on: string | null;
  created_at: string;
  decision_action: 'approved' | 'rejected' | null;
  /** Edited value supplied at decision time; wins over the raw value. */
  decided_value: string | null;
  decided_by: string | null;
  decided_at: string | null;
}

export type ClaimStatus = 'pending' | 'approved' | 'rejected';

export function claimStatus(c: ReviewedClaim): ClaimStatus {
  return c.decision_action ?? 'pending';
}

/** The value an approved claim contributes (edit wins over raw value). */
export function effectiveValue(c: ReviewedClaim): string {
  return c.decided_value ?? c.value;
}

// Words that carry no distinguishing meaning in short fact values: venue
// nouns, connectors and boilerplate. What survives is the identity of the
// fact ("The Arkles pub, Anfield Road" and "The World Famous Arkles" both
// distil to {arkles}).
const VALUE_STOPS = new Set(
  (
    'the a an and of at on in is are to for by or with near next opposite behind from ' +
    'pub bar inn tavern hotel corner road rd street st lane ln avenue ave place square ' +
    'world famous designated official away fans supporters fan entrance turnstile turnstiles ' +
    'gate gates meet meeting point ground stadium area zone located short walk minute minutes min'
  ).split(' '),
);

function distilledTokens(value: string): Set<string> {
  const out = new Set<string>();
  for (const t of normaliseText(value).split(/[^a-z0-9]+/)) {
    if (t && !VALUE_STOPS.has(t)) out.add(t);
  }
  return out;
}

function subsetOf(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0) return false;
  for (const t of a) if (!b.has(t)) return false;
  return true;
}

/**
 * Two claim values agree when they are the same fact said differently:
 * identical text, or distilled token sets that are equal, nested or mostly
 * shared. Genuine disagreements ("The Arkles" vs "The Glenbuck") still differ.
 */
export function valuesAgree(a: string, b: string): boolean {
  if (normaliseText(a) === normaliseText(b)) return true;
  const ta = distilledTokens(a);
  const tb = distilledTokens(b);
  if (subsetOf(ta, tb) || subsetOf(tb, ta)) return true;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared > 0 && shared / (ta.size + tb.size - shared) >= 0.6;
}

export interface FieldState {
  state: CellState;
  pending: number;
  approvedValue: string | null;
  checkedOn: string | null;
  approvedBy: string | null;
}

/**
 * Cell state for one guide field. Priority:
 * approved (or stale when past its refresh age), then conflict when pending
 * candidates disagree, then candidate, then missing.
 */
export function fieldState(claims: ReviewedClaim[], field: GuideField, now = new Date()): FieldState {
  const approved = claims
    .filter((c) => claimStatus(c) === 'approved')
    .sort((a, b) => (a.decided_at ?? '').localeCompare(b.decided_at ?? '') || a.id - b.id);
  if (approved.length > 0) {
    const winner = approved[approved.length - 1]!;
    const checkedOn = winner.checked_on ?? dateOnly(winner.decided_at!);
    const stale = isFieldStale(field, checkedOn, now);
    return {
      state: stale ? 'stale' : 'approved',
      pending: claims.length - approved.length - claims.filter((c) => claimStatus(c) === 'rejected').length,
      approvedValue: effectiveValue(winner),
      checkedOn,
      approvedBy: winner.decided_by,
    };
  }
  const pending = claims.filter((c) => claimStatus(c) === 'pending');
  if (pending.length === 0) {
    return { state: 'missing', pending: 0, approvedValue: null, checkedOn: null, approvedBy: null };
  }
  // Group pending values into clusters that describe the same fact; a
  // conflict is two or more clusters, not two or more phrasings.
  const parent = pending.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < pending.length; i++) {
    for (let j = i + 1; j < pending.length; j++) {
      if (valuesAgree(pending[i]!.value, pending[j]!.value)) parent[find(i)] = find(j);
    }
  }
  const clusters = new Set(pending.map((_, i) => find(i)));
  return {
    state: clusters.size > 1 ? 'conflict' : 'candidate',
    pending: pending.length,
    approvedValue: null,
    checkedOn: null,
    approvedBy: null,
  };
}

export interface PubState {
  state: CellState;
  pending: number;
  approved: number;
}

/** Cell state for the "pubs" column: approved pubs may go stale. */
export function pubsState(claims: ReviewedClaim[], now = new Date()): PubState {
  const byName = new Map<string, ReviewedClaim[]>();
  for (const c of claims) {
    const key = pubKey(JSON.parse(c.value) as { name?: string });
    const list = byName.get(key) ?? [];
    list.push(c);
    byName.set(key, list);
  }
  let pending = 0;
  let approved = 0;
  let anyStale = false;
  let anyApproved = false;
  for (const group of byName.values()) {
    const ok = group.filter((c) => claimStatus(c) === 'approved');
    if (ok.length > 0) {
      approved++;
      anyApproved = true;
      const latest = ok.sort((a, b) => (a.decided_at ?? '').localeCompare(b.decided_at ?? ''))[ok.length - 1]!;
      if (isPubStale(latest.checked_on ?? dateOnly(latest.decided_at!), now)) anyStale = true;
    } else if (group.some((c) => claimStatus(c) === 'pending')) {
      pending++;
    }
  }
  const state: CellState = anyApproved
    ? anyStale
      ? 'stale'
      : 'approved'
    : pending > 0
      ? 'candidate'
      : 'missing';
  return { state, pending, approved };
}

function pubKey(v: { name?: string }): string {
  return normaliseText(v.name ?? '');
}

export function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}
