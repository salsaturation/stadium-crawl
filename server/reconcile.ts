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

export function valuesAgree(a: string, b: string): boolean {
  return normaliseText(a) === normaliseText(b);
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
  const distinct = new Set(pending.map((c) => normaliseText(c.value)));
  return {
    state: distinct.size > 1 ? 'conflict' : 'candidate',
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
