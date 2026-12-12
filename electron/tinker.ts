import { net } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// Tinker's OpenAI-compatible API
const TINKER_API_URL = 'https://tinker.thinkingmachines.dev/services/tinker-prod/oai/api/v1';

// Without a key in Settings, use the TINKER_API_KEY environment variable or a ~/.tinker-key file
const getTinkerApiKey = (settingsKey: string): string => {
  if (settingsKey.trim()) return settingsKey.trim();
  if (process.env.TINKER_API_KEY) return process.env.TINKER_API_KEY.trim();
  try {
    return fs.readFileSync(path.join(os.homedir(), '.tinker-key'), 'utf-8').trim();
  } catch {
    return '';
  }
};

export async function tinkerRequest(apiPath: string, apiKey: string, body: string) {
  if (apiPath !== '/completions' && apiPath !== '/chat/completions') {
    throw new Error(`Unsupported Tinker API path: ${apiPath}`);
  }

  const key = getTinkerApiKey(apiKey);
  if (!key) {
    return { ok: false, status: 401, statusText: 'Unauthorized', body: 'No Tinker API key. Add one in Settings.' };
  }

  const response = await net.fetch(TINKER_API_URL + apiPath, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body,
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });

  return { ok: response.ok, status: response.status, statusText: response.statusText, body: await response.text() };
}
