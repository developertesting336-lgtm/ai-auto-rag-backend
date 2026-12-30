import { getDb } from '../db/drizzle.js';
import { team_chat_channels, team_chat_messages } from '../models/teamChat.js';
import { teams, company_users } from '../models/team.js';
import { users } from '../models/user.js';
import { eq, and, or, asc, desc, sql } from 'drizzle-orm';
import {
  broadcastCompanyEvent,
  getOnlineCompanyUsers,
} from '../services/realtimeInboxService.js';

function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'channel';
}

function getActorInfo(req) {
  const user = req.user || {};
  return {
    id: user.id || user.userId || null,
    name: user.name || (user.email ? user.email.split('@')[0] : 'Teammate'),
    email: user.email || '',
    role: req.companyRole || user.role || 'employee',
  };
}

/**
 * Ensures #general and one channel per existing company team exist.
 */
async function ensureDefaultChannels(db, company) {
  const existing = await db
    .select()
    .from(team_chat_channels)
    .where(eq(team_chat_channels.company_id, company.id));

  const hasGeneral = existing.some((c) => c.type === 'general');
  if (!hasGeneral) {
    await db.insert(team_chat_channels).values({
      company_id: company.id,
      name: 'general',
      slug: 'general',
      type: 'general',
      created_by: company.user_id || null,
    });
  }

  const companyTeams = await db
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .where(eq(teams.company_id, company.id));

  const existingTeamIds = new Set(
    existing.filter((c) => c.type === 'team' && c.team_id).map((c) => c.team_id)
  );

  for (const t of companyTeams) {
    if (!existingTeamIds.has(t.id)) {
      await db.insert(team_chat_channels).values({
        company_id: company.id,
        name: t.name,
        slug: slugify(t.name),
        type: 'team',
        team_id: t.id,
        created_by: company.user_id || null,
      });
    }
  }
}

/**
 * GET /api/companies/:companyId/chat/channels
 */
export const getChatChannels = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const actor = getActorInfo(req);

    await ensureDefaultChannels(db, company);

    const allChannels = await db
      .select()
      .from(team_chat_channels)
      .where(eq(team_chat_channels.company_id, company.id))
      .orderBy(asc(team_chat_channels.created_at));

    // Filter DMs so users only see their own DMs
    const visibleChannels = allChannels.filter((c) => {
      if (c.type !== 'dm') return true;
      return c.dm_user_a === actor.id || c.dm_user_b === actor.id;
    });

    // Fetch latest message preview per channel
    const lastMsgsRes = await db.execute(sql`
      SELECT DISTINCT ON (channel_id)
        channel_id, content, sender_name, created_at
      FROM team_chat_messages
      WHERE company_id = ${company.id}
      ORDER BY channel_id, created_at DESC
    `);
    const lastMsgMap = new Map();
    for (const row of lastMsgsRes.rows || []) {
      lastMsgMap.set(row.channel_id, {
        content: row.content,
        sender_name: row.sender_name,
        created_at: row.created_at,
      });
    }

    // Fetch company members + owner for DM picker
    const [ownerRows, memberRows] = await Promise.all([
      db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, company.user_id))
        .limit(1),
      db
        .select({
          id: company_users.id,
          user_id: company_users.user_id,
          name: company_users.name,
          email: company_users.email,
          role: company_users.role,
        })
        .from(company_users)
        .where(eq(company_users.company_id, company.id)),
    ]);

    const onlineUsers = getOnlineCompanyUsers(company.id);
    const onlineIds = new Set(onlineUsers.map((u) => u.userId));

    const directory = [];
    const seenIds = new Set();

    if (ownerRows[0]) {
      const o = ownerRows[0];
      seenIds.add(o.id);
      directory.push({
        id: o.id,
        name: o.name || o.email.split('@')[0],
        email: o.email,
        role: 'owner',
        online: onlineIds.has(o.id),
      });
    }
    for (const m of memberRows) {
      const uid = m.user_id || m.id;
      if (seenIds.has(uid)) continue;
      seenIds.add(uid);
      directory.push({
        id: uid,
        name: m.name || m.email.split('@')[0],
        email: m.email,
        role: m.role || 'employee',
        online: onlineIds.has(uid),
      });
    }

    const memberMap = new Map(directory.map((m) => [m.id, m]));

    const channels = visibleChannels.map((c) => {
      let displayName = c.name;
      let peer = null;
      if (c.type === 'dm') {
        const peerId = c.dm_user_a === actor.id ? c.dm_user_b : c.dm_user_a;
        peer = memberMap.get(peerId) || { id: peerId, name: c.name, email: '', online: onlineIds.has(peerId) };
        displayName = peer.name || c.name;
      }
      return {
        ...c,
        display_name: displayName,
        peer,
        last_message: lastMsgMap.get(c.id) || null,
      };
    });

    return res.status(200).json({
      success: true,
      channels,
      members: directory,
      onlineUserIds: Array.from(onlineIds),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/chat/channels
 * Body: { name } for custom channel OR { type: 'dm', targetUserId, targetName } for DM
 */
export const createChatChannel = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const actor = getActorInfo(req);
    const { type = 'custom', name, targetUserId, targetName } = req.body || {};

    if (type === 'dm') {
      if (!targetUserId) {
        return res.status(400).json({ success: false, error: 'targetUserId is required for a direct message.' });
      }
      const [a, b] = [actor.id, targetUserId].sort();
      const existing = await db
        .select()
        .from(team_chat_channels)
        .where(
          and(
            eq(team_chat_channels.company_id, company.id),
            eq(team_chat_channels.type, 'dm'),
            eq(team_chat_channels.dm_user_a, a),
            eq(team_chat_channels.dm_user_b, b)
          )
        )
        .limit(1);

      if (existing[0]) {
        return res.status(200).json({ success: true, channel: existing[0], existing: true });
      }

      const [created] = await db
        .insert(team_chat_channels)
        .values({
          company_id: company.id,
          name: targetName || 'Direct Message',
          slug: `dm-${a.slice(0, 8)}-${b.slice(0, 8)}`,
          type: 'dm',
          dm_user_a: a,
          dm_user_b: b,
          created_by: actor.id,
        })
        .returning();

      broadcastCompanyEvent(company.id, 'team_chat_channel_created', { channel: created });
      return res.status(201).json({ success: true, channel: created });
    }

    const cleanName = String(name || '').trim().slice(0, 80);
    if (!cleanName) {
      return res.status(400).json({ success: false, error: 'Channel name is required.' });
    }

    const [created] = await db
      .insert(team_chat_channels)
      .values({
        company_id: company.id,
        name: cleanName,
        slug: slugify(cleanName),
        type: 'custom',
        created_by: actor.id,
      })
      .returning();

    broadcastCompanyEvent(company.id, 'team_chat_channel_created', { channel: created });
    return res.status(201).json({ success: true, channel: created });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/chat/channels/:channelId/messages
 */
export const getChatMessages = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { channelId } = req.params;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);

    const channelRows = await db
      .select()
      .from(team_chat_channels)
      .where(and(eq(team_chat_channels.id, channelId), eq(team_chat_channels.company_id, company.id)))
      .limit(1);

    if (!channelRows[0]) {
      return res.status(404).json({ success: false, error: 'Channel not found.' });
    }

    const rows = await db
      .select()
      .from(team_chat_messages)
      .where(
        and(
          eq(team_chat_messages.channel_id, channelId),
          eq(team_chat_messages.company_id, company.id)
        )
      )
      .orderBy(desc(team_chat_messages.created_at))
      .limit(limit);

    return res.status(200).json({
      success: true,
      channel: channelRows[0],
      messages: rows.reverse(),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/chat/channels/:channelId/messages
 */
export const sendChatMessage = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const actor = getActorInfo(req);
    const { channelId } = req.params;
    const content = String(req.body?.content || '').trim();

    if (!content) {
      return res.status(400).json({ success: false, error: 'Message content cannot be empty.' });
    }
    if (content.length > 4000) {
      return res.status(400).json({ success: false, error: 'Message is too long (max 4000 characters).' });
    }

    const channelRows = await db
      .select()
      .from(team_chat_channels)
      .where(and(eq(team_chat_channels.id, channelId), eq(team_chat_channels.company_id, company.id)))
      .limit(1);

    if (!channelRows[0]) {
      return res.status(404).json({ success: false, error: 'Channel not found.' });
    }

    const [message] = await db
      .insert(team_chat_messages)
      .values({
        company_id: company.id,
        channel_id: channelId,
        sender_id: actor.id,
        sender_name: actor.name,
        sender_email: actor.email,
        sender_role: actor.role,
        content,
      })
      .returning();

    broadcastCompanyEvent(company.id, 'team_chat_message', {
      channelId,
      channelType: channelRows[0].type,
      message,
    });

    return res.status(201).json({ success: true, message });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/chat/channels/:channelId/typing
 */
export const sendChatTyping = async (req, res, next) => {
  try {
    const company = req.company;
    const actor = getActorInfo(req);
    const { channelId } = req.params;

    broadcastCompanyEvent(company.id, 'team_chat_typing', {
      channelId,
      userId: actor.id,
      name: actor.name,
    });

    return res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/chat/channels/:channelId
 */
export const deleteChatChannel = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { channelId } = req.params;

    const existing = await db
      .select()
      .from(team_chat_channels)
      .where(and(eq(team_chat_channels.id, channelId), eq(team_chat_channels.company_id, company.id)))
      .limit(1);

    if (!existing[0]) {
      return res.status(404).json({ success: false, error: 'Channel not found.' });
    }
    if (existing[0].type === 'general') {
      return res.status(400).json({ success: false, error: 'Cannot delete the #general channel.' });
    }

    await db.delete(team_chat_channels).where(eq(team_chat_channels.id, channelId));
    broadcastCompanyEvent(company.id, 'team_chat_channel_deleted', { channelId });

    return res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
};
