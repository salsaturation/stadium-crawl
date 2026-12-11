import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type CredKind = 'apiKey' | 'authToken';
export interface ResolvedCreds {
  apiKey?: string;
  authToken?: string;
  kind: CredKind;
}

interface CliOauth {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const credsFile = () => path.join(os.homedir(), '.claude', '.credentials.json');

function cliOauth(): CliOauth | null {
  try {
    const data = JSON.parse(fs.readFileSync(credsFile(), 'utf8')) as { claudeAiOauth?: CliOauth };
    return data.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

function tokenFresh(oauth: CliOauth | null): oauth is CliOauth & { accessToken: string } {
  return Boolean(oauth?.accessToken) && (!oauth?.expiresAt || oauth.expiresAt / 1000 > Date.now() / 1000 + 60);
}

function cliAccessToken(): string | null {
  const oauth = cliOauth();
  return tokenFresh(oauth) ? oauth!.accessToken! : null;
}

// Refresh the claude CLI OAuth token and write the rotated tokens back. The
// server returns a NEW refresh token each time; losing it kills the chain, so
// the file write is part of the refresh, not an afterthought.
let refreshing: Promise<string | null> | null = null;
function refreshCliToken(): Promise<string | null> {
  refreshing ??= (async () => {
    try {
      const oauth = cliOauth();
      if (!oauth?.refreshToken) return null;
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: oauth.refreshToken,
          client_id: CLAUDE_CLIENT_ID,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const tok = (await res.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!tok.access_token) return null;
      const data = JSON.parse(fs.readFileSync(credsFile(), 'utf8')) as { claudeAiOauth?: CliOauth };
      const o = data.claudeAiOauth ?? (data.claudeAiOauth = {});
      o.accessToken = tok.access_token;
      o.refreshToken = tok.refresh_token ?? oauth.refreshToken;
      o.expiresAt = Date.now() + (tok.expires_in ?? 28800) * 1000;
      fs.writeFileSync(credsFile(), JSON.stringify(data));
      return tok.access_token;
    } catch {
      return null;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/**
 * Credential order: ANTHROPIC_API_KEY, then ANTHROPIC_AUTH_TOKEN, then the
 * claude CLI's OAuth token on this machine (what `claude auth login` writes,
 * refreshed as needed). OAuth tokens can call the messages API but not the
 * batches API.
 */
export function anthropicCredentials(): { apiKey?: string; authToken?: string } | null {
  if (process.env.ANTHROPIC_API_KEY) return { apiKey: process.env.ANTHROPIC_API_KEY };
  if (process.env.ANTHROPIC_AUTH_TOKEN) return { authToken: process.env.ANTHROPIC_AUTH_TOKEN };
  const token = cliAccessToken();
  return token ? { authToken: token } : null;
}

let resolved: ResolvedCreds | null = null;
let client: Anthropic | null = null;

function setCreds(creds: ResolvedCreds): void {
  resolved = creds;
  client = new Anthropic({ apiKey: creds.apiKey, authToken: creds.authToken });
}

export async function anthropic(): Promise<{ client: Anthropic; kind: CredKind }> {
  if (!resolved) {
    const env = anthropicCredentials();
    if (env) {
      setCreds({ ...env, kind: env.apiKey ? 'apiKey' : 'authToken' });
    } else {
      // Nothing valid on disk: try refreshing the CLI token once before failing.
      const token = await refreshCliToken();
      if (!token) {
        throw new Error(
          'no Anthropic credentials: set ANTHROPIC_API_KEY in .env, or log in with the claude CLI',
        );
      }
      setCreds({ authToken: token, kind: 'authToken' });
    }
  }
  return { client: client!, kind: resolved!.kind };
}

/**
 * Call after a request fails with an auth/billing error. When an alternate
 * credential exists (OAuth login for a broke API key, or vice versa) the
 * client is rebuilt with it and true is returned so the caller can retry.
 */
export async function anthropicAuthFailed(err: unknown): Promise<boolean> {
  const msg = String((err as { message?: string })?.message ?? '');
  if (!resolved || !/credit balance|401|authentication|invalid x-api-key|permission|401/i.test(msg)) {
    return false;
  }
  if (resolved.kind === 'apiKey') {
    const token = process.env.ANTHROPIC_AUTH_TOKEN ?? cliAccessToken() ?? (await refreshCliToken());
    if (!token) return false;
    setCreds({ authToken: token, kind: 'authToken' });
    return true;
  }
  if (process.env.ANTHROPIC_API_KEY) {
    setCreds({ apiKey: process.env.ANTHROPIC_API_KEY, kind: 'apiKey' });
    return true;
  }
  return false;
}

/** Whether the resolved credential can use the Batches API. */
export function supportsBatches(): boolean {
  return resolved?.kind === 'apiKey';
}
