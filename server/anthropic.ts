import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Credential order: ANTHROPIC_API_KEY, then ANTHROPIC_AUTH_TOKEN, then the
 * claude CLI's OAuth token on this machine (what `claude auth login` writes).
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

let client: Anthropic | null = null;
export function anthropic(): Anthropic {
  if (client) return client;
  const creds = anthropicCredentials();
  if (!creds) {
    throw new Error(
      'no Anthropic credentials: set ANTHROPIC_API_KEY in .env, or log in with the claude CLI',
    );
  }
  client = new Anthropic(creds);
  return client;
}
