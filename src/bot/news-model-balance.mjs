import { boundedResponseBytes } from '../content-ops-worker/protocol.mjs';
import { DEEPSEEK_OFFICIAL_BASE_URL } from '../model-routing/registry.mjs';
import { fail } from './core-store.mjs';

const BALANCE_URL = DEEPSEEK_OFFICIAL_BASE_URL + '/user/balance';
const CACHE_MS = 60_000;
const INSUFFICIENT = 'NEWS_MODEL_BALANCE_INSUFFICIENT';
const UNAVAILABLE = 'NEWS_MODEL_BALANCE_UNAVAILABLE';

export function isOfficialNewsModelEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.origin === DEEPSEEK_OFFICIAL_BASE_URL && !url.username && !url.password && !url.search && !url.hash &&
      ['/', '/v1', '/v1/'].includes(url.pathname);
  } catch {
    return false;
  }
}

export function createNewsModelBalance({ endpoint, apiKey, fetchImpl = fetch, clock = Date.now }) {
  if (!isOfficialNewsModelEndpoint(endpoint) || typeof apiKey !== 'string' || !apiKey.trim()) {
    fail(422, 'BOT_MODEL_UNCONFIGURED', 'A direct provider account is required for a balance check.');
  }
  let cached;
  async function read() {
    try {
      const response = await fetchImpl(BALANCE_URL, { method: 'GET', credentials: 'omit', redirect: 'error',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(6000) });
      if (response.status !== 200 || response.redirected || (response.url && response.url !== BALANCE_URL)) {
        await response.body?.cancel();
        return UNAVAILABLE;
      }
      const data = JSON.parse((await boundedResponseBytes(response, 16_384)).toString('utf8'));
      if (typeof data?.is_available !== 'boolean' || !Array.isArray(data.balance_infos)) return UNAVAILABLE;
      return data.is_available ? null : INSUFFICIENT;
    } catch {
      return UNAVAILABLE;
    }
  }
  async function requireAvailable() {
    if (!cached || cached.expiresAt <= clock()) cached = { expiresAt: clock() + CACHE_MS, result: read() };
    const checked = cached;
    const code = await checked.result;
    // A provider denial from a concurrent paid request takes precedence over an older probe.
    if (cached !== checked) return requireAvailable();
    if (code) fail(503, code, 'News editing is waiting for an available provider balance.');
  }
  return {
    requireAvailable,
    recordInsufficient() { cached = { expiresAt: clock() + CACHE_MS, result: Promise.resolve(INSUFFICIENT) }; },
  };
}
