import { eq, and, desc } from 'drizzle-orm';
import { ai_models } from '../models/aiModel.js';
import { api_keys } from '../models/apiKey.js';
import { executeAiModelInference } from './aiInferenceService.js';

/**
 * Classify an incoming email into a concise category tag using the company owner's
 * configured AI model / API key (non-blocking; returns null if unavailable).
 */
export async function classifyEmailTagWithOwnerAi({
  db,
  ownerUserId,
  subject = '',
  fromEmail = '',
  fromName = '',
  bodyPreview = '',
}) {
  if (!db || !ownerUserId) return null;

  try {
    let provider = null;
    let model = null;
    let encryptedApiKey = null;
    let baseUrl = null;

    const [activeModel] = await db
      .select()
      .from(ai_models)
      .where(and(eq(ai_models.user_id, ownerUserId), eq(ai_models.is_active, true)))
      .orderBy(desc(ai_models.created_at))
      .limit(1);

    if (activeModel?.api_key_encrypted) {
      provider = activeModel.provider;
      model = activeModel.model_name;
      encryptedApiKey = activeModel.api_key_encrypted;
      baseUrl = activeModel.base_url || null;
    } else {
      const [legacyKey] = await db
        .select()
        .from(api_keys)
        .where(eq(api_keys.user_id, ownerUserId))
        .orderBy(desc(api_keys.created_at))
        .limit(1);

      if (legacyKey?.encrypted_key) {
        provider = legacyKey.provider || 'gemini';
        model = provider === 'openai' ? 'gpt-4o-mini' : 'gemini-3.1-flash-lite';
        encryptedApiKey = legacyKey.encrypted_key;
      }
    }

    if (!encryptedApiKey) return null;

    const systemPrompt =
      'You are an email triage classifier. Classify the incoming email into ONE short tag such as: Inquiry, Support, Marketing Promotion, Spam, Bank, Insurance, Billing, Sales, Partnership, Order, or Notification. Respond with ONLY the tag name (1 to 3 words, no punctuation or explanation).';

    const prompt = `From: ${fromName ? `${fromName} <${fromEmail}>` : fromEmail}
Subject: ${subject}
Preview: ${String(bodyPreview || '').slice(0, 500)}`;

    const result = await executeAiModelInference({
      provider,
      model,
      apiKey: encryptedApiKey,
      baseUrl,
      systemPrompt,
      prompt,
      temperature: 0.1,
      maxTokens: 20,
    });

    const rawTag = String(result?.text || '')
      .replace(/["'`.*#\n\r]/g, ' ')
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .join(' ');

    return rawTag ? rawTag.slice(0, 60) : null;
  } catch (err) {
    console.warn('[Email Tagging] AI classification skipped:', err.message);
    return null;
  }
}
