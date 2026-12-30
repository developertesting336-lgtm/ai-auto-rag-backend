const companyClients = new Map(); // Map<companyId, Set<{ res, userId, name, email }>>
const companyPresence = new Map(); // Map<companyId, Map<mailId, Map<userId, { userId, name, email, action, updatedAt }>>>

const PRESENCE_TTL_MS = 45 * 1000;

function pruneExpiredPresence(companyId) {
  const mailMap = companyPresence.get(companyId);
  if (!mailMap) return;
  const now = Date.now();
  for (const [mailId, userMap] of mailMap.entries()) {
    for (const [uid, info] of userMap.entries()) {
      if (now - info.updatedAt > PRESENCE_TTL_MS) {
        userMap.delete(uid);
      }
    }
    if (userMap.size === 0) {
      mailMap.delete(mailId);
    }
  }
}

export function getOnlineCompanyUsers(companyId) {
  const clients = companyClients.get(companyId);
  if (!clients || clients.size === 0) return [];
  const seen = new Map();
  for (const c of clients) {
    if (c.userId && !seen.has(c.userId)) {
      seen.set(c.userId, { userId: c.userId, name: c.name, email: c.email });
    }
  }
  return Array.from(seen.values());
}

export function getCompanyPresenceSnapshot(companyId) {
  pruneExpiredPresence(companyId);
  const mailMap = companyPresence.get(companyId);
  if (!mailMap) return {};
  const snapshot = {};
  for (const [mailId, userMap] of mailMap.entries()) {
    snapshot[mailId] = Array.from(userMap.values());
  }
  return snapshot;
}

export function broadcastCompanyEvent(companyId, eventName, data) {
  if (!companyId) return;
  const clients = companyClients.get(companyId);
  if (!clients || clients.size === 0) return;

  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.res.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function setMailPresence(companyId, mailId, user, action = 'viewing') {
  if (!companyId || !mailId || !user?.id) return [];

  if (!companyPresence.has(companyId)) {
    companyPresence.set(companyId, new Map());
  }
  const mailMap = companyPresence.get(companyId);
  const changedMailIds = new Set([mailId]);

  // Remove this user from any other mail in the same company so they are only active on one at a time
  for (const [otherMailId, userMap] of mailMap.entries()) {
    if (otherMailId !== mailId && userMap.has(user.id)) {
      userMap.delete(user.id);
      changedMailIds.add(otherMailId);
      if (userMap.size === 0) mailMap.delete(otherMailId);
    }
  }

  if (action === 'leave') {
    const targetMap = mailMap.get(mailId);
    if (targetMap) {
      targetMap.delete(user.id);
      if (targetMap.size === 0) mailMap.delete(mailId);
    }
  } else {
    if (!mailMap.has(mailId)) {
      mailMap.set(mailId, new Map());
    }
    mailMap.get(mailId).set(user.id, {
      userId: user.id,
      name: user.name || user.email?.split('@')[0] || 'Teammate',
      email: user.email || '',
      action: action === 'replying' ? 'replying' : 'viewing',
      updatedAt: Date.now(),
    });
  }

  pruneExpiredPresence(companyId);

  for (const id of changedMailIds) {
    const viewers = mailMap.get(id) ? Array.from(mailMap.get(id).values()) : [];
    broadcastCompanyEvent(companyId, 'presence_update', {
      mailId: id,
      viewers,
    });
  }

  return mailMap.get(mailId) ? Array.from(mailMap.get(mailId).values()) : [];
}

export function clearUserPresenceInCompany(companyId, userId) {
  const mailMap = companyPresence.get(companyId);
  if (!mailMap) return;
  const changedMailIds = [];

  for (const [mailId, userMap] of mailMap.entries()) {
    if (userMap.has(userId)) {
      userMap.delete(userId);
      changedMailIds.push(mailId);
      if (userMap.size === 0) mailMap.delete(mailId);
    }
  }

  for (const mailId of changedMailIds) {
    const viewers = mailMap.get(mailId) ? Array.from(mailMap.get(mailId).values()) : [];
    broadcastCompanyEvent(companyId, 'presence_update', { mailId, viewers });
  }
}

export function registerSseClient(companyId, req, res, user) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  if (!companyClients.has(companyId)) {
    companyClients.set(companyId, new Set());
  }
  const client = {
    res,
    userId: user.id,
    name: user.name || user.email?.split('@')[0] || 'Teammate',
    email: user.email || '',
  };
  companyClients.get(companyId).add(client);

  // Send initial connected event + current presence snapshot
  res.write(
    `event: connected\ndata: ${JSON.stringify({
      companyId,
      userId: user.id,
      presence: getCompanyPresenceSnapshot(companyId),
    })}\n\n`
  );

  // Heartbeat every 25s to keep connection alive through proxies
  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    const set = companyClients.get(companyId);
    if (set) {
      set.delete(client);
      if (set.size === 0) companyClients.delete(companyId);
    }
    clearUserPresenceInCompany(companyId, user.id);
  });
}
