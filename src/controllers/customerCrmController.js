import { getDb } from '../db/drizzle.js';
import { inbound_emails, email_notes } from '../models/emailIntegration.js';
import { campaign_email_logs, email_campaigns } from '../models/campaign.js';
import { eq, and, or, desc, inArray, isNull, sql } from 'drizzle-orm';

/**
 * GET /api/companies/:companyId/customers/profile?email=...&name=...
 * Consolidates customer contact info, past email/WhatsApp/LinkedIn/chatbot interactions,
 * unique tags, and internal team notes into a single Customer CRM Profile & Timeline.
 */
export const getCustomerCrmProfile = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const rawEmail = String(req.query.email || '').trim().toLowerCase();
    const rawName = String(req.query.name || '').trim();

    if (!rawEmail && !rawName) {
      return res.status(400).json({
        success: false,
        error: 'Customer email or name query parameter is required.',
      });
    }

    // 1. Fetch matching inbound conversations (Email, WhatsApp, LinkedIn, Chatbot Handoff)
    const inboundRows = await db
      .select({
        id: inbound_emails.id,
        channel: inbound_emails.channel,
        from_email: inbound_emails.from_email,
        from_name: inbound_emails.from_name,
        subject: inbound_emails.subject,
        snippet: inbound_emails.snippet,
        body: inbound_emails.body,
        tag: inbound_emails.tag,
        inbox_state: inbound_emails.inbox_state,
        reply_status: inbound_emails.reply_status,
        created_at: inbound_emails.created_at,
      })
      .from(inbound_emails)
      .where(
        and(
          or(
            eq(inbound_emails.company_id, company.id),
            and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
          ),
          rawEmail
            ? sql`LOWER(COALESCE(${inbound_emails.from_email}, '')) = ${rawEmail}`
            : sql`LOWER(COALESCE(${inbound_emails.from_name}, '')) = ${rawName.toLowerCase()}`
        )
      )
      .orderBy(desc(inbound_emails.created_at))
      .limit(50);

    // 2. Fetch matching campaign email logs
    const campaignRows = rawEmail
      ? await db
          .select({
            id: campaign_email_logs.id,
            from_email: campaign_email_logs.from_email,
            from_name: campaign_email_logs.from_name,
            subject: campaign_email_logs.subject,
            snippet: campaign_email_logs.snippet,
            body: campaign_email_logs.body,
            tag: campaign_email_logs.tag,
            inbox_state: campaign_email_logs.inbox_state,
            reply_status: campaign_email_logs.reply_status,
            created_at: campaign_email_logs.created_at,
          })
          .from(campaign_email_logs)
          .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
          .where(
            and(
              or(
                eq(email_campaigns.company_id, company.id),
                eq(email_campaigns.user_id, company.user_id)
              ),
              sql`LOWER(COALESCE(${campaign_email_logs.from_email}, '')) = ${rawEmail}`
            )
          )
          .orderBy(desc(campaign_email_logs.created_at))
          .limit(50)
      : [];

    const interactions = [
      ...inboundRows.map((r) => {
        const isChatHandoff =
          String(r.tag || '').toLowerCase() === 'human handoff' ||
          String(r.subject || '').startsWith('[Chat Handoff]');
        return {
          id: r.id,
          source: isChatHandoff ? 'chatbot' : (r.channel || 'email'),
          channel: r.channel || 'email',
          subject: r.subject || 'Message',
          preview: r.snippet || String(r.body || '').slice(0, 140),
          tag: r.tag || null,
          status: r.inbox_state || (r.reply_status === 'replied' ? 'resolved' : 'open'),
          created_at: r.created_at,
        };
      }),
      ...campaignRows.map((r) => ({
        id: r.id,
        source: 'email',
        channel: 'email',
        subject: r.subject || 'Email',
        preview: r.snippet || String(r.body || '').slice(0, 140),
        tag: r.tag || null,
        status: r.inbox_state || (r.reply_status === 'replied' ? 'resolved' : 'open'),
        created_at: r.created_at,
      })),
    ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    // 3. Collect all internal team notes across every interaction for this customer
    const mailIds = interactions.map((i) => i.id);
    let notes = [];
    if (mailIds.length > 0) {
      notes = await db
        .select()
        .from(email_notes)
        .where(and(eq(email_notes.company_id, company.id), inArray(email_notes.mail_id, mailIds)))
        .orderBy(desc(email_notes.created_at))
        .limit(100);
    }

    const tags = [
      ...new Set(interactions.map((i) => i.tag).filter((t) => Boolean(t && String(t).trim()))),
    ];

    const channels = [
      ...new Set(interactions.map((i) => i.source).filter(Boolean)),
    ];

    const displayName =
      inboundRows.find((r) => r.from_name)?.from_name ||
      campaignRows.find((r) => r.from_name)?.from_name ||
      rawName ||
      (rawEmail ? rawEmail.split('@')[0] : 'Customer');

    const firstSeen =
      interactions.length > 0
        ? interactions[interactions.length - 1].created_at
        : null;
    const lastSeen = interactions.length > 0 ? interactions[0].created_at : null;

    // 4. Unified chronological timeline combining interactions + internal notes
    const timeline = [
      ...interactions.map((i) => ({
        type: 'interaction',
        id: i.id,
        channel: i.source,
        title: i.subject,
        preview: i.preview,
        tag: i.tag,
        status: i.status,
        created_at: i.created_at,
      })),
      ...notes.map((n) => ({
        type: 'note',
        id: n.id,
        channel: n.note_type || 'note',
        title: `${n.author_name || n.author_email || 'Team Member'} (${n.note_type || 'note'})`,
        preview: n.content,
        tag: null,
        status: null,
        created_at: n.created_at,
      })),
    ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    return res.status(200).json({
      success: true,
      profile: {
        name: displayName,
        email: rawEmail || inboundRows[0]?.from_email || '',
        totalInteractions: interactions.length,
        totalNotes: notes.length,
        channels,
        tags,
        firstSeen,
        lastSeen,
        interactions,
        notes,
        timeline,
      },
    });
  } catch (err) {
    next(err);
  }
};
