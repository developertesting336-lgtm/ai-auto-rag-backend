/**
 * Unipile API v2 Client (with automatic v1 fallback for legacy DSNs).
 * v2 uses path-based account routing:
 *   - List: GET  {base}/v2/{account_id}/emails
 *   - Get:  GET  {base}/v2/{account_id}/emails/{email_id}
 *   - Send: POST {base}/v2/{account_id}/emails/send (application/json)
 */

export function normalizeUnipileBaseUrl(dsn) {
  const raw = (dsn || 'https://api.unipile.com').trim().replace(/\/+$/, '');
  return raw.replace(/\/(v2|api\/v1)$/i, '');
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function fetchUnipileEmailsList({ dsn, apiKey, accountId, limit = 25 }) {
  const baseUrl = normalizeUnipileBaseUrl(dsn);
  const encAccount = encodeURIComponent(accountId);
  const endpoints = [
    `${baseUrl}/v2/${encAccount}/emails?limit=${limit}`,
    `${baseUrl}/api/v1/emails?account_id=${encAccount}&limit=${limit}`,
  ];

  let lastRes = null;
  for (const url of endpoints) {
    const res = await fetchWithTimeout(url, {
      headers: {
        'X-API-KEY': apiKey,
        Accept: 'application/json',
      },
    });
    lastRes = res;
    if (res.ok) {
      const data = await res.json();
      return { ok: true, status: res.status, data };
    }
    if (res.status !== 404 && res.status !== 405) {
      break;
    }
  }

  const errText = lastRes ? await lastRes.text().catch(() => '') : 'Unipile request failed';
  return { ok: false, status: lastRes?.status || 500, errorText: errText };
}

export async function fetchUnipileEmailById({ dsn, apiKey, accountId, messageId }) {
  const baseUrl = normalizeUnipileBaseUrl(dsn);
  const encMsg = encodeURIComponent(messageId);
  const endpoints = [
    ...(accountId ? [`${baseUrl}/v2/${encodeURIComponent(accountId)}/emails/${encMsg}`] : []),
    `${baseUrl}/v2/emails/${encMsg}`,
    `${baseUrl}/api/v1/emails/${encMsg}`,
    `${baseUrl}/api/v1/messages/${encMsg}`,
  ];

  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const res = await fetchWithTimeout(
        endpoint,
        {
          headers: {
            'X-API-KEY': apiKey,
            Accept: 'application/json',
          },
        },
        7000
      );
      if (res.ok) {
        const data = await res.json();
        if (data && (data.id || data.email_id || data.subject || data.body || data.plain_text || data.body_plain || data.body_html)) {
          return { ok: true, data };
        }
      }
    } catch (err) {
      lastError = err.message;
    }
  }
  return { ok: false, error: lastError };
}

export async function sendUnipileEmail({
  dsn,
  apiKey,
  accountId,
  toEmail,
  toName,
  subject,
  text,
  replyToMessageId,
}) {
  const baseUrl = normalizeUnipileBaseUrl(dsn);
  const encAccount = encodeURIComponent(accountId);

  // Unipile API v2: POST /v2/{account_id}/emails/send (JSON)
  const v2Endpoint = `${baseUrl}/v2/${encAccount}/emails/send`;
  const v2Payload = {
    to: [{ identifier: toEmail, display_name: toName || toEmail }],
    subject,
    plain_text: text,
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
  };

  const v2Res = await fetchWithTimeout(v2Endpoint, {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(v2Payload),
  });

  if (v2Res.ok) {
    return { ok: true, status: v2Res.status, data: await v2Res.json().catch(() => ({})) };
  }

  if (v2Res.status !== 404 && v2Res.status !== 405) {
    const errData = await v2Res.json().catch(() => ({}));
    return { ok: false, status: v2Res.status, errorData: errData };
  }

  // Fallback to v1
  const v1Endpoint = `${baseUrl}/api/v1/emails`;
  const v1Res = await fetchWithTimeout(v1Endpoint, {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      account_id: accountId,
      to: [{ email: toEmail, name: toName || toEmail }],
      subject,
      body: text,
      in_reply_to: replyToMessageId,
    }),
  });

  if (v1Res.ok) {
    return { ok: true, status: v1Res.status, data: await v1Res.json().catch(() => ({})) };
  }
  const errData = await v1Res.json().catch(() => ({}));
  return { ok: false, status: v1Res.status, errorData: errData };
}
