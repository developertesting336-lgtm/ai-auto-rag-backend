/**
 * Lightweight Upstash Redis REST client (no extra npm packages required).
 * Uses UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN from environment.
 */

function getUpstashConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL?.replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return { url, token };
}

async function runRedisCommand(commandArgs) {
  const cfg = getUpstashConfig();
  if (!cfg) return null;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commandArgs),
      signal: controller.signal,
    });

    if (!res.ok) return null;
    const data = await res.json();
    return data?.result ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function getCachedJson(key) {
  const raw = await runRedisCommand(['GET', key]);
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function setCachedJson(key, value, ttlSeconds = 3600) {
  const serialized = JSON.stringify(value);
  await runRedisCommand(['SET', key, serialized, 'EX', ttlSeconds]);
}

export async function deleteCachedKey(key) {
  if (!key) return;
  await runRedisCommand(['DEL', key]);
}

export async function deleteCachedKeys(keys = []) {
  const valid = keys.filter((k) => typeof k === 'string' && k.length > 0);
  if (valid.length === 0) return;
  await runRedisCommand(['DEL', ...valid]);
}

export async function deleteCachedByPattern(pattern) {
  if (!pattern) return;
  let cursor = '0';
  let iterations = 0;
  do {
    const scanRes = await runRedisCommand(['SCAN', cursor, 'MATCH', pattern, 'COUNT', '100']);
    if (!Array.isArray(scanRes) || scanRes.length < 2) break;
    cursor = String(scanRes[0] ?? '0');
    const keys = Array.isArray(scanRes[1]) ? scanRes[1] : [];
    if (keys.length > 0) {
      await deleteCachedKeys(keys);
    }
    iterations++;
  } while (cursor !== '0' && iterations < 10);
}
