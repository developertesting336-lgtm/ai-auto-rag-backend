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

export async function fetchUnipileAttachment({ dsn, apiKey, accountId, messageId, attachmentId }) {
  const baseUrl = normalizeUnipileBaseUrl(dsn);
  const encMsg = encodeURIComponent(messageId);
  const encAtt = encodeURIComponent(attachmentId);
  const endpoints = [
    ...(accountId ? [`${baseUrl}/v2/${encodeURIComponent(accountId)}/emails/${encMsg}/attachments/${encAtt}`] : []),
    `${baseUrl}/v2/emails/${encMsg}/attachments/${encAtt}`,
    `${baseUrl}/api/v1/emails/${encMsg}/attachments/${encAtt}`,
    `${baseUrl}/api/v1/attachments/${encAtt}`,
  ];

  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const res = await fetchWithTimeout(
        endpoint,
        {
          headers: {
            'X-API-KEY': apiKey,
          },
        },
        15000
      );
      if (res.ok) {
        const arrayBuf = await res.arrayBuffer();
        return {
          ok: true,
          buffer: Buffer.from(arrayBuf),
          contentType: res.headers.get('content-type') || 'application/octet-stream',
        };
      }
    } catch (err) {
      lastError = err.message;
    }
  }
  return { ok: false, error: lastError || 'Attachment not found on Unipile' };
}

export async function sendUnipileEmail({
  dsn,
  apiKey,
  accountId,
  toEmail,
  toName,
  cc,
  subject,
  text,
  replyToMessageId,
  attachments = [],
}) {
  const baseUrl = normalizeUnipileBaseUrl(dsn);
  const encAccount = encodeURIComponent(accountId);
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

  // Unipile API v2: POST /v2/{account_id}/emails/send
  const v2Endpoint = `${baseUrl}/v2/${encAccount}/emails/send`;
  let v2Options;

  if (hasAttachments) {
    const formData = new FormData();
    formData.append('to', JSON.stringify([{ email: toEmail, name: toName || toEmail }]));
    if (cc && cc.length > 0) {
      formData.append('cc', JSON.stringify(cc.map((email) => ({ email }))));
    }
    formData.append('subject', subject);
    formData.append('plain_text', text);
    if (replyToMessageId) {
      formData.append('reply_to_message_id', replyToMessageId);
    }
    for (const file of attachments) {
      const blob = new Blob([file.buffer], { type: file.contentType || 'application/octet-stream' });
      formData.append('attachments', blob, file.filename || 'attachment');
    }
    v2Options = {
      method: 'POST',
      headers: {
        'X-API-KEY': apiKey,
        Accept: 'application/json',
      },
      body: formData,
    };
  } else {
    const v2Payload = {
      to: [{ email: toEmail, name: toName || toEmail }],
      ...(cc && cc.length > 0 ? { cc: cc.map((email) => ({ email })) } : {}),
      subject,
      plain_text: text,
      ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
    };
    v2Options = {
      method: 'POST',
      headers: {
        'X-API-KEY': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(v2Payload),
    };
  }

  const v2Res = await fetchWithTimeout(v2Endpoint, v2Options, hasAttachments ? 20000 : 8000);

  if (v2Res.ok) {
    return { ok: true, status: v2Res.status, data: await v2Res.json().catch(() => ({})) };
  }

  if (v2Res.status !== 404 && v2Res.status !== 405) {
    const errData = await v2Res.json().catch(() => ({}));
    return { ok: false, status: v2Res.status, errorData: errData };
  }

  // Fallback to v1
  const v1Endpoint = `${baseUrl}/api/v1/emails`;
  let v1Options;
  if (hasAttachments) {
    const formData = new FormData();
    formData.append('account_id', accountId);
    formData.append('to', JSON.stringify([{ email: toEmail, name: toName || toEmail }]));
    if (cc && cc.length > 0) {
      formData.append('cc', JSON.stringify(cc.map((email) => ({ email }))));
    }
    formData.append('subject', subject);
    formData.append('body', text);
    if (replyToMessageId) {
      formData.append('in_reply_to', replyToMessageId);
    }
    for (const file of attachments) {
      const blob = new Blob([file.buffer], { type: file.contentType || 'application/octet-stream' });
      formData.append('attachments', blob, file.filename || 'attachment');
    }
    v1Options = {
      method: 'POST',
      headers: {
        'X-API-KEY': apiKey,
        Accept: 'application/json',
      },
      body: formData,
    };
  } else {
    v1Options = {
      method: 'POST',
      headers: {
        'X-API-KEY': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        account_id: accountId,
        to: [{ email: toEmail, name: toName || toEmail }],
        ...(cc && cc.length > 0 ? { cc: cc.map((email) => ({ email })) } : {}),
        subject,
        body: text,
        in_reply_to: replyToMessageId,
      }),
    };
  }

  const v1Res = await fetchWithTimeout(v1Endpoint, v1Options, hasAttachments ? 20000 : 8000);

  if (v1Res.ok) {
    return { ok: true, status: v1Res.status, data: await v1Res.json().catch(() => ({})) };
  }
  const errData = await v1Res.json().catch(() => ({}));
  return { ok: false, status: v1Res.status, errorData: errData };
}

/**
 * Send a WhatsApp or LinkedIn direct message reply via Unipile Messaging API.
 */
export async function sendUnipileChatMessage({ dsn, apiKey, accountId, chatId, text }) {
  const baseUrl = normalizeUnipileBaseUrl(dsn);
  if (!chatId) {
    return { ok: false, status: 400, errorData: { error: 'Missing external chat_id for messaging reply.' } };
  }
  const encChat = encodeURIComponent(chatId);
  const endpoints = [
    ...(accountId ? [`${baseUrl}/v2/${encodeURIComponent(accountId)}/chats/${encChat}/messages`] : []),
    `${baseUrl}/api/v1/chats/${encChat}/messages`,
  ];

  let lastStatus = 500;
  let lastErr = {};
  for (const url of endpoints) {
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: {
            'X-API-KEY': apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            text,
            ...(accountId ? { account_id: accountId } : {}),
          }),
        },
        10000
      );
      if (res.ok) {
        return { ok: true, status: res.status, data: await res.json().catch(() => ({})) };
      }
      lastStatus = res.status;
      lastErr = await res.json().catch(() => ({}));
      if (res.status !== 404 && res.status !== 405) break;
    } catch (err) {
      lastErr = { error: err.message };
    }
  }
  return { ok: false, status: lastStatus, errorData: lastErr };
}
