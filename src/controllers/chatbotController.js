import crypto from 'crypto';
import { getDb } from '../db/drizzle.js';
import { companies, company_policies } from '../models/company.js';
import { chatbot_api_keys } from '../models/chatbotApiKey.js';
import { api_keys } from '../models/apiKey.js';
import { ai_models } from '../models/aiModel.js';
import { decryptKey } from '../utils/crypto.js';
import { eq, and, desc, asc } from 'drizzle-orm';
import { generateEmbeddings } from '../services/embeddingService.js';
import { querySimilarPolicyChunks } from '../services/pineconeService.js';
import { getUserSubscriptionStatus } from '../middleware/subscriptionMiddleware.js';
import { inbound_emails } from '../models/emailIntegration.js';
import { teams } from '../models/team.js';
import { broadcastCompanyEvent } from '../services/realtimeInboxService.js';
import { logActivityAudit } from '../services/auditLogService.js';

async function resolveCompanyByChatbotApiKey(db, apiKey) {
  if (!apiKey || typeof apiKey !== 'string') return null;
  const trimmed = apiKey.trim();
  const [foundCompany] = await db
    .select()
    .from(companies)
    .where(eq(companies.api_key, trimmed))
    .limit(1);

  if (foundCompany) return foundCompany;

  const [foundKey] = await db
    .select()
    .from(chatbot_api_keys)
    .where(and(eq(chatbot_api_keys.api_key, trimmed), eq(chatbot_api_keys.is_active, true)))
    .limit(1);

  if (!foundKey) return null;

  const [comp] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, foundKey.company_id))
    .limit(1);

  db.update(chatbot_api_keys)
    .set({ last_used_at: new Date() })
    .where(eq(chatbot_api_keys.id, foundKey.id))
    .catch(() => {});

  return comp || null;
}

/**
 * Public Chatbot Query Endpoint
 * Called by client websites or embeddable widget via x-api-key
 */
export const queryChatbot = async (req, res, next) => {
  try {
    const apiKey =
      req.headers['x-api-key'] ||
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
      req.query.api_key ||
      req.body.api_key;

    const { message, history = [], policy_id } = req.body;
    const requestedPolicyId = policy_id || req.query.policy_id || req.headers['x-policy-id'];

    if (!apiKey) {
      return res.status(401).json({
        success: false,
        error: 'Missing API key. Provide "x-api-key" header with your company API key.',
      });
    }

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Message string is required.',
      });
    }

    const db = getDb();

    // 1. Authenticate API Key and find Company (Checks company primary key OR generated chatbot_api_keys)
    const company = await resolveCompanyByChatbotApiKey(db, apiKey);

    if (!company) {
      return res.status(401).json({
        success: false,
        error: 'This company or chatbot no longer exists, or the API key is invalid or revoked.',
      });
    }

    // 1.5 Subscription & 7-Day Trial Check: After 1 week, chatbot should NOT work unless paid
    const subStatus = await getUserSubscriptionStatus(company.user_id);
    if (!subStatus.hasActiveSubscription) {
      return res.status(402).json({
        success: false,
        error: subStatus.isTrialExpired
          ? 'Chatbot Offline: The 7-day free trial for this organization has expired. The owner must upgrade to a paid plan in Billing & Plans to resume chatbot operations.'
          : 'Payment Required: An active subscription is required to use this AI chatbot.',
        code: 'SUBSCRIPTION_REQUIRED',
        trialExpired: subStatus.isTrialExpired,
      });
    }

    // 2. Check if company has any policy documents in database
    const existingPolicies = await db
      .select({ id: company_policies.id, title: company_policies.title, file_name: company_policies.file_name })
      .from(company_policies)
      .where(eq(company_policies.company_id, company.id));

    const policyCount = existingPolicies.length;

    let targetPolicy = null;
    if (requestedPolicyId) {
      targetPolicy = existingPolicies.find(
        (p) => p.id === requestedPolicyId || p.title.toLowerCase() === String(requestedPolicyId).toLowerCase()
      );
    }

    // 3. Resolve LLM API Key (Checks active AI Models hub first, then legacy api_keys)
    let activeKey = null;
    let activeProvider = 'gemini';
    let activeModelName = 'gemini-3.1-flash-lite';

    // First, check ai_models table
    const [configuredModel] = await db
      .select()
      .from(ai_models)
      .where(and(eq(ai_models.user_id, company.user_id), eq(ai_models.is_active, true)))
      .orderBy(desc(ai_models.created_at))
      .limit(1);

    if (configuredModel) {
      activeKey = decryptKey(configuredModel.api_key_encrypted);
      activeProvider = configuredModel.provider?.toLowerCase() || 'gemini';
      activeModelName = configuredModel.model_name || 'gemini-3.1-flash-lite';
    }

    if (!activeKey) {
      // Fallback to legacy api_keys table
      const [userGemini] = await db
        .select()
        .from(api_keys)
        .where(and(eq(api_keys.user_id, company.user_id), eq(api_keys.provider, 'gemini')))
        .orderBy(desc(api_keys.created_at))
        .limit(1);

      const [userOpenAI] = await db
        .select()
        .from(api_keys)
        .where(and(eq(api_keys.user_id, company.user_id), eq(api_keys.provider, 'openai')))
        .orderBy(desc(api_keys.created_at))
        .limit(1);

      const geminiKey = decryptKey(userGemini?.encrypted_key);
      const openaiKey = decryptKey(userOpenAI?.encrypted_key);

      activeKey = geminiKey || openaiKey;
      activeProvider = geminiKey ? 'gemini' : openaiKey ? 'openai' : 'gemini';
    }

    if (!activeKey) {
      return res.status(403).json({
        success: false,
        requiresApiKey: true,
        error: 'AI Model key required: Please add an AI Model with an API key in the dashboard under "AI Models" to power this company chatbot.',
      });
    }

    const geminiKey = activeProvider === 'gemini' ? activeKey : null;
    const openaiKey = activeProvider === 'openai' ? activeKey : null;

    // 4. Generate Vector Embedding & Query Pinecone (only if policies exist)
    let matches = [];
    if (policyCount > 0) {
      try {
        const [queryVector] = await generateEmbeddings([message.trim()], activeKey, activeProvider);
        if (queryVector) {
          matches = await querySimilarPolicyChunks({
            companyId: company.id,
            queryVector,
            topK: targetPolicy ? 5 : 6,
            policyId: targetPolicy ? targetPolicy.id : null,
          });
        }
      } catch (embErr) {
        console.warn('[Chatbot] Embedding lookup note:', embErr.message);
      }
    }

    // 5. Construct Context-Aware Prompt Handling All Scenarios
    let contextText = '';
    let policyStatusNotice = '';

    if (targetPolicy) {
      if (matches.length === 0) {
        contextText = `No relevant sections found in "${company.name}"'s "${targetPolicy.title}" (${targetPolicy.file_name}) policy document for this question.`;
        policyStatusNotice = `IMPORTANT: The user is specifically asking about "${company.name}"'s "${targetPolicy.title}" policy document. No matching clauses or answers were found in this document. Politely inform them that this specific information is not contained in the "${targetPolicy.title}" document.`;
      } else {
        contextText = matches
          .map((m, idx) => `[Source ${idx + 1}: ${m.title || targetPolicy.title}]\n${m.text}`)
          .join('\n\n---\n\n');
        policyStatusNotice = `You are strictly answering based on "${company.name}"'s "${targetPolicy.title}" policy document. Base your response authoritatively and concisely on the provided policy documentation above.`;
      }
    } else if (policyCount === 0) {
      contextText = `No policy documents or handbooks have been uploaded for "${company.name}" yet.`;
      policyStatusNotice = `IMPORTANT: "${company.name}" currently has 0 policy documents in its knowledge base.
- If the user asks about any internal policy (leaves, hours, refunds, rules, security, etc.), politely inform them that no policy documents have been uploaded to the knowledge base yet and advise them to upload policy documents in the dashboard or contact support.
- If the user simply says hello or general greeting, respond politely and mention that the company's policy documents are awaiting upload.`;
    } else if (matches.length === 0) {
      contextText = `The knowledge base contains ${policyCount} document(s), but no relevant sections matched the user's question.`;
      policyStatusNotice = `IMPORTANT: The knowledge base does not contain information answering this specific question.
- Politely explain that this specific detail is not found in "${company.name}"'s published policies.
- Do NOT make up or hallucinate policies.
- Offer to direct them to human customer support.`;
    } else {
      contextText = matches
        .map((m, idx) => `[Source ${idx + 1}: ${m.title || m.file_name}]\n${m.text}`)
        .join('\n\n---\n\n');
      policyStatusNotice = `Base your response authoritatively and concisely on the provided policy documentation above.`;
    }

    const systemPrompt = targetPolicy
      ? `You are the official AI representative and support assistant for "${company.name}", specializing specifically in the "${targetPolicy.title}" policy document.
Your job is to assist users accurately, politely, and authoritatively based exclusively on the verified "${targetPolicy.title}" documentation.

Guidelines:
1. Maintain a professional, helpful, and courteous tone.
2. ${policyStatusNotice}
3. Never invent internal facts, numbers, or rules not present in the context.

--- OFFICIAL POLICY CONTEXT (${targetPolicy.title}) ---
${contextText}
--- END CONTEXT ---`
      : `You are the official AI representative and customer support assistant for "${company.name}".
Your job is to assist users accurately, politely, and authoritatively based on the company's verified policy documents.

Guidelines:
1. Maintain a professional, helpful, and courteous tone.
2. ${policyStatusNotice}
3. Never invent internal facts, numbers, or rules not present in the context.

--- OFFICIAL COMPANY CONTEXT ---
${contextText}
--- END CONTEXT ---`;

    // 5. Call LLM (Gemini 2.0 Flash or OpenAI GPT-4o-mini)
    let answer = '';
    const startTime = Date.now();

    if (activeProvider === 'gemini') {
      const contents = [
        {
          role: 'user',
          parts: [{ text: `${systemPrompt}\n\nCustomer Question: ${message.trim()}` }],
        },
      ];

      const headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': geminiKey,
      };

      const candidateModels = [
        'gemini-3.1-flash-lite',
        'gemini-flash-lite-latest',
        'gemini-3.8-flash',
      ];

      let lastError = null;

      for (const modelName of candidateModels) {
        try {
          const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${geminiKey}`;
          const geminiRes = await fetch(geminiUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({ contents }),
          });

          const geminiData = await geminiRes.json();

          if (geminiRes.ok && geminiData.candidates?.[0]?.content?.parts?.[0]?.text) {
            answer = geminiData.candidates[0].content.parts[0].text;
            console.log(`[Chatbot] Successfully generated answer using Gemini model: ${modelName}`);
            break;
          } else {
            lastError = geminiData.error?.message || `Model ${modelName} returned no candidate text.`;
            console.warn(`[Chatbot] Model ${modelName} note:`, lastError);
          }
        } catch (modelErr) {
          lastError = modelErr.message;
          console.warn(`[Chatbot] Model ${modelName} network error:`, modelErr.message);
        }
      }

      if (!answer) {
        return res.status(502).json({
          success: false,
          error: lastError || 'Failed to generate response from available Gemini models.',
        });
      }
    } else {
      const openaiUrl = 'https://api.openai.com/v1/chat/completions';
      const openaiRes = await fetch(openaiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: message.trim() },
          ],
          temperature: 0.3,
        }),
      });

      const openaiData = await openaiRes.json();
      if (!openaiRes.ok) {
        return res.status(502).json({
          success: false,
          error: openaiData.error?.message || 'Failed to generate response from OpenAI model.',
        });
      }
      answer = openaiData.choices?.[0]?.message?.content || '';
    }

    if (!answer) {
      answer = 'I apologize, but I could not formulate an answer at this moment.';
    }

    const durationMs = Date.now() - startTime;
    const lowerAnswer = String(answer || '').toLowerCase();
    const needsHandoff =
      policyCount === 0 ||
      matches.length === 0 ||
      /not found in|do not have|don't have|cannot answer|can't answer|human support|contact support|speak with a human|unable to/.test(
        lowerAnswer
      );

    return res.status(200).json({
      success: true,
      company: company.name,
      policy: targetPolicy?.title || null,
      policy_id: targetPolicy?.id || null,
      response: answer,
      needsHandoff,
      sources: matches.map((m) => ({ title: m.title, file_name: m.file_name, score: m.score })),
      durationMs,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Public Chatbot-to-Inbox Human Handoff Endpoint
 * Converts a website chatbot conversation into an open ticket in the assigned team's inbox.
 * POST /api/chatbot/handoff
 */
export const createChatbotHandoff = async (req, res, next) => {
  try {
    const apiKey =
      req.headers['x-api-key'] ||
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
      req.query.api_key ||
      req.body?.api_key;

    if (!apiKey) {
      return res.status(401).json({
        success: false,
        error: 'Missing API key. Provide "x-api-key" header.',
      });
    }

    const db = getDb();
    const company = await resolveCompanyByChatbotApiKey(db, apiKey);
    if (!company) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or revoked chatbot API key.',
      });
    }

    const {
      visitor_name = 'Website Visitor',
      visitor_email = '',
      subject = '',
      transcript = [],
      reason = 'visitor_requested',
      team_id = null,
      policy_title = null,
    } = req.body || {};

    // Resolve target team (provided team_id, else Support/first team in company)
    let resolvedTeamId = null;
    let resolvedTeamName = null;
    const companyTeamsList = await db
      .select({ id: teams.id, name: teams.name })
      .from(teams)
      .where(eq(teams.company_id, company.id))
      .orderBy(asc(teams.created_at));

    if (team_id) {
      const matched = companyTeamsList.find((t) => t.id === team_id);
      if (matched) {
        resolvedTeamId = matched.id;
        resolvedTeamName = matched.name;
      }
    }
    if (!resolvedTeamId && companyTeamsList.length > 0) {
      const supportTeam =
        companyTeamsList.find((t) => /support|help|service|sales/i.test(t.name)) || companyTeamsList[0];
      resolvedTeamId = supportTeam.id;
      resolvedTeamName = supportTeam.name;
    }

    const formattedTranscript = Array.isArray(transcript)
      ? transcript
          .filter((m) => m && m.text)
          .map((m) => `[${m.role === 'user' ? 'Visitor' : 'AI Bot'}]: ${String(m.text).trim()}`)
          .join('\n\n')
      : String(transcript || '').trim();

    if (!formattedTranscript) {
      return res.status(400).json({
        success: false,
        error: 'Chat transcript is required to escalate to a human agent.',
      });
    }

    const lastUserMessage = Array.isArray(transcript)
      ? [...transcript].reverse().find((m) => m && m.role === 'user' && m.text)?.text || ''
      : '';

    const cleanVisitorName = String(visitor_name || 'Website Visitor').trim();
    const cleanVisitorEmail = String(visitor_email || '').trim() || 'visitor@website-chat.local';
    const ticketSubject =
      (subject && String(subject).trim()) ||
      `[Chat Handoff] ${
        lastUserMessage
          ? String(lastUserMessage).replace(/\s+/g, ' ').trim().slice(0, 72)
          : 'Visitor Requested Human Support'
      }`;

    const fullBody = [
      `Website Chatbot Escalation (${reason === 'ai_unanswered' ? 'AI could not answer' : 'Visitor requested human support'})`,
      `Visitor Name: ${cleanVisitorName}`,
      `Visitor Email: ${cleanVisitorEmail}`,
      policy_title ? `Policy Context: ${policy_title}` : null,
      resolvedTeamName ? `Assigned Team: ${resolvedTeamName}` : null,
      `\n--- FULL CHAT TRANSCRIPT ---\n${formattedTranscript}`,
    ]
      .filter(Boolean)
      .join('\n');

    const snippet = (lastUserMessage || formattedTranscript).replace(/\s+/g, ' ').trim().slice(0, 180);

    const [savedTicket] = await db
      .insert(inbound_emails)
      .values({
        user_id: company.user_id,
        company_id: company.id,
        team_id: resolvedTeamId,
        account_id: null,
        message_id: `chat_handoff_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
        from_email: cleanVisitorEmail,
        from_name: `${cleanVisitorName} (Website Chat)`,
        to_email: company.name,
        subject: ticketSubject,
        snippet,
        body: fullBody,
        tag: 'Human Handoff',
        inbox_state: 'open',
        reply_status: 'received',
        raw_payload: {
          source: 'website_chatbot',
          reason,
          visitor_name: cleanVisitorName,
          visitor_email: cleanVisitorEmail,
          policy_title,
          transcript,
        },
      })
      .returning();

    broadcastCompanyEvent(company.id, 'new_email', {
      email: {
        id: savedTicket.id,
        source: 'inbound',
        campaign_id: null,
        campaign_name: 'Website Chatbot Handoff',
        team_id: savedTicket.team_id || null,
        team_name: resolvedTeamName || null,
        message_id: savedTicket.message_id,
        account_id: null,
        from_email: savedTicket.from_email,
        from_name: savedTicket.from_name,
        to_email: savedTicket.to_email,
        subject: savedTicket.subject,
        snippet: savedTicket.snippet,
        body: savedTicket.body,
        tag: savedTicket.tag,
        assigned_to: null,
        inbox_state: 'open',
        reply_status: 'received',
        is_read: false,
        notes_count: 0,
        created_at: savedTicket.created_at,
      },
    });

    await logActivityAudit({
      companyId: company.id,
      userId: company.user_id,
      category: 'team_action',
      action: 'chatbot_handoff',
      status: 'success',
      actorName: cleanVisitorName,
      actorEmail: cleanVisitorEmail,
      targetId: savedTicket.id,
      summary: `Chatbot conversation escalated to ${resolvedTeamName || 'Inbox'} by ${cleanVisitorName}: "${ticketSubject}"`,
      payload: { ticketId: savedTicket.id, reason, teamId: resolvedTeamId, teamName: resolvedTeamName },
    });

    return res.status(201).json({
      success: true,
      ticketId: savedTicket.id,
      teamId: resolvedTeamId,
      teamName: resolvedTeamName,
      message: `Your conversation has been transferred to ${resolvedTeamName ? `the ${resolvedTeamName} team` : 'our support team'}.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get all Chatbot API Keys for user's company
 */
export const getChatbotKeys = async (req, res, next) => {
  try {
    const db = getDb();
    const companyId = req.query.company_id;

    let company = null;
    if (companyId) {
      const [found] = await db
        .select()
        .from(companies)
        .where(and(eq(companies.id, companyId), eq(companies.user_id, req.user.id)))
        .limit(1);
      company = found;
    } else {
      const [found] = await db
        .select()
        .from(companies)
        .where(eq(companies.user_id, req.user.id))
        .orderBy(desc(companies.created_at))
        .limit(1);
      company = found;
    }

    if (!company) {
      return res.status(200).json({
        success: true,
        keys: [],
        primaryKey: null,
      });
    }

    // Fetch all generated keys from chatbot_api_keys
    const generatedKeys = await db
      .select()
      .from(chatbot_api_keys)
      .where(eq(chatbot_api_keys.company_id, company.id))
      .orderBy(desc(chatbot_api_keys.created_at));

    return res.status(200).json({
      success: true,
      companyId: company.id,
      companyName: company.name,
      primaryKey: company.api_key,
      keys: generatedKeys,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Generate a new Chatbot API Key for client websites
 */
export const createChatbotKey = async (req, res, next) => {
  try {
    const { name = 'Website Chatbot Key', company_id } = req.body;
    const db = getDb();

    let company = null;
    if (company_id) {
      const [found] = await db
        .select()
        .from(companies)
        .where(and(eq(companies.id, company_id), eq(companies.user_id, req.user.id)))
        .limit(1);
      company = found;
    } else {
      const [found] = await db
        .select()
        .from(companies)
        .where(eq(companies.user_id, req.user.id))
        .orderBy(desc(companies.created_at))
        .limit(1);
      company = found;
    }

    if (!company) {
      return res.status(400).json({
        success: false,
        error: 'You must set up a company profile before generating chatbot API keys.',
      });
    }

    const randomBytes = crypto.randomBytes(16).toString('hex');
    const apiKey = `af_live_${randomBytes}`;
    const keyHint = `af_live_...${apiKey.slice(-6)}`;

    const [newKey] = await db
      .insert(chatbot_api_keys)
      .values({
        company_id: company.id,
        user_id: req.user.id,
        name: name.trim() || 'Website Chatbot Key',
        api_key: apiKey,
        key_hint: keyHint,
        is_active: true,
      })
      .returning();

    return res.status(201).json({
      success: true,
      message: 'New Chatbot API key generated successfully.',
      key: newKey,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Revoke/Delete a Chatbot API Key
 */
export const deleteChatbotKey = async (req, res, next) => {
  try {
    const { id } = req.params;
    const db = getDb();

    await db
      .delete(chatbot_api_keys)
      .where(and(eq(chatbot_api_keys.id, id), eq(chatbot_api_keys.user_id, req.user.id)));

    return res.status(200).json({
      success: true,
      message: 'Chatbot API key revoked successfully.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Regenerate Company API Key for Website Chatbot Integration
 */
export const regenerateCompanyKey = async (req, res, next) => {
  try {
    const { company_id } = req.body || {};
    const db = getDb();
    const crypto = await import('crypto');
    const newKey = `af_live_${crypto.randomBytes(16).toString('hex')}`;

    let condition = eq(companies.user_id, req.user.id);
    if (company_id) {
      condition = and(eq(companies.id, company_id), eq(companies.user_id, req.user.id));
    }

    const [updated] = await db
      .update(companies)
      .set({ api_key: newKey, updated_at: new Date() })
      .where(condition)
      .returning();

    if (!updated) {
      return res.status(404).json({ success: false, error: 'Company not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'New company API key generated.',
      api_key: newKey,
    });
  } catch (err) {
    next(err);
  }
};

