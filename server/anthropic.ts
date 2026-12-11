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

/**
 * Credential order: ANTHROPIC_API_KEY, then ANTHROPIC_AUTH_TOKEN, then the
 * claude CLI's OAuth token on this machine (what `claude auth login` writes).
 * OAuth tokens can call the messages API but not the batches API.
 */
function cliAccessToken(): string | null {
  try {
    const file = path.join(os.homedir(), '.claude', '.credentials.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      claudeAiOauth?: { accessToken?: string; expiresAt?: number };
    };
    const oauth = data.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    if (oauth.expiresAt && oauth.expiresAt / 1000 < Date.now() / 1000 + 60) return null;
    return oauth.accessToken;
  } catch {
    return null;
  }
}

export function anthropicCredentials(): { apiKey?: string; authToken?: string } | null {
  if (process.env.ANTHROPIC_API_KEY) return { apiKey: process.env.ANTHROPIC_API_KEY };
  if (process.env.ANTHROPIC_AUTH_TOKEN) return { authToken: process.env.ANTHROPIC_AUTH_TOKEN };
  const token = cliAccessToken();
  return token ? { authToken: token } : null;
}

/** Alternate credentials used after an auth failure (a broke key vs a login). */
function alternateCreds(current: ResolvedCreds): ResolvedCreds | null {
  const token = process.env.ANTHROPIC_AUTH_TOKEN ?? cliAccessToken();
  if (current.kind === 'apiKey' && token) return { authToken: token, kind: 'authToken' };
  if (current.kind === 'authToken' && process.env.ANTHROPIC_API_KEY) {
    return { apiKey: process.env.ANTHROPIC_API_KEY, kind: 'apiKey' };
  }
  return null;
}

let resolved: ResolvedCreds | null = null;
let client: Anthropic | null = null;

export function anthropic(): { client: Anthropic; kind: CredKind } {
  if (!resolved) {
    const creds = anthropicCredentials();
    if (!creds) {
      throw new Error(
        'no Anthropic credentials: set ANTHROPIC_API_KEY in .env, or log in with the claude CLI',
      );
    }
    resolved = { ...creds, kind: creds.apiKey ? 'apiKey' : 'authToken' };
    client = new Anthropic({ apiKey: resolved.apiKey, authToken: resolved.authToken });
  }
  return { client: client!, kind: resolved.kind };
}

/**
 * Call after a request fails with an auth/billing error. When an alternate
 * credential exists (OAuth login for a broke API key, or vice versa) the
 * client is rebuilt with it and true is returned so the caller can retry.
 */
export function anthropicAuthFailed(err: unknown): boolean {
  const msg = String((err as { message?: string })?.message ?? '');
  if (!resolved || !/credit balance|401|authentication|invalid x-api-key|permission/i.test(msg)) {
    return false;
  }
  const alt = alternateCreds(resolved);
  if (!alt) return false;
  resolved = alt;
  client = new Anthropic({ apiKey: alt.apiKey, authToken: alt.authToken });
  return true;
}

/** Whether the resolved credential can use the Batches API. */
export function supportsBatches(): boolean {
  return resolved?.kind === 'apiKey';
}
