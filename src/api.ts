export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? res.statusText);
  return body as T;
}

export interface CellInfo {
  state: 'missing' | 'candidate' | 'conflict' | 'approved' | 'stale';
  pending: number;
  approvedValue?: string | null;
}

export interface GridRow {
  wikidata_venue: string;
  venue_name: string;
  city: string | null;
  teams: string[];
  competitions: string[];
  local_language: string | null;
  cells: Record<string, CellInfo>;
  pubs: { state: string; pending: number; approved: number };
  attractions: { state: string; pending: number; approved: number };
}

export interface ClaimJson {
  id: number;
  value: string;
  quote: string;
  source_url: string;
  source_kind: string;
  source_tier: number | null;
  model_confidence: number | null;
  quote_verified: boolean | null;
  checked_on: string | null;
  created_at: string;
  status: 'pending' | 'approved' | 'rejected';
  decided_value: string | null;
  decided_by: string | null;
  decided_at: string | null;
  pub_name?: string | null;
}

export interface DocumentInfo {
  id: number;
  url: string;
  status: string;
  http_status: number | null;
  source_query: string | null;
  fetched_at: string | null;
  error: string | null;
}

export interface GroundDetail {
  ground: Omit<GridRow, 'cells' | 'pubs'>;
  fields: Record<
    string,
    {
      state: string;
      approvedValue: string | null;
      checked_on: string | null;
      approved_by: string | null;
      candidates: ClaimJson[];
    }
  >;
  pubs: { name: string; claims: ClaimJson[] }[];
  attractions: { name: string; claims: ClaimJson[]; shoutouts: ClaimJson[] }[];
  documents: DocumentInfo[];
}

export interface RunRow {
  id: number;
  scope: string;
  step: string;
  status: string;
  counts: string;
  cost_usd: number;
  errors: string;
  created_at: string;
  finished_at: string | null;
}
