import crypto from 'crypto';
import { getDb } from '../db/drizzle.js';
import { companies, company_policies } from '../models/company.js';
import { company_users } from '../models/team.js';
import { users } from '../models/user.js';
import { api_keys } from '../models/apiKey.js';
import { ai_models } from '../models/aiModel.js';
import { decryptKey } from '../utils/crypto.js';
import { eq, and, desc, or, sql } from 'drizzle-orm';
import { uploadFileToR2, deleteFileFromR2, downloadFileFromR2 } from '../services/r2Service.js';
import { extractTextFromPdf, chunkText, generateEmbeddings } from '../services/embeddingService.js';
import { upsertPolicyVectors, deletePolicyVectors, deleteCompanyVectors, fetchPolicyChunksFromPinecone } from '../services/pineconeService.js';
import { getCachedJson, setCachedJson, deleteCachedByPattern } from '../services/redisCache.js';

/**
 * Company & Policy Document Controller
 */
export const getMyCompany = async (req, res, next) => {
  try {
    const cacheKey = `dash:companies:${req.user.accountType || 'user'}:${req.user.id}`;
    const cached = await getCachedJson(cacheKey);
    if (cached && Array.isArray(cached.companies)) {
      return res.status(200).json({
        ...cached,
        cached: true,
      });
    }

    const db = getDb();
    let userCompanies = [];

    if (req.user.accountType === 'company_user') {
      const [memberCompany] = await db
        .select()
        .from(companies)
        .where(eq(companies.id, req.user.company_id))
        .limit(1);

      if (memberCompany) {
        userCompanies = [{ ...memberCompany, myRole: req.user.role }];
      }
    } else {
      // Fetch all companies owned by this user
      const owned = await db
        .select()
        .from(companies)
        .where(eq(companies.user_id, req.user.id))
        .orderBy(desc(companies.created_at));

      userCompanies = owned.map((c) => ({ ...c, myRole: 'owner' }));

      // Also include any companies where the user is an active member in company_users
      const memberships = await db
        .select({
          company: companies,
          role: company_users.role,
        })
        .from(company_users)
        .innerJoin(companies, eq(company_users.company_id, companies.id))
        .where(
          and(
            or(
              eq(company_users.user_id, req.user.id),
              sql`LOWER(${company_users.email}) = LOWER(${req.user.email})`
            ),
            eq(company_users.status, 'active')
          )
        );

      const seenIds = new Set(userCompanies.map((c) => c.id));
      for (const m of memberships) {
        if (!seenIds.has(m.company.id)) {
          seenIds.add(m.company.id);
          userCompanies.push({ ...m.company, myRole: m.role });
        }
      }
    }

    // Ensure all have API keys
    for (let i = 0; i < userCompanies.length; i++) {
      if (!userCompanies[i].api_key) {
        const apiKey = `af_live_${crypto.randomBytes(16).toString('hex')}`;
        const [updated] = await db
          .update(companies)
          .set({ api_key: apiKey })
          .where(eq(companies.id, userCompanies[i].id))
          .returning();
        userCompanies[i] = { ...updated, myRole: userCompanies[i].myRole };
      }
    }

    const payload = {
      success: true,
      company: userCompanies[0] || null,
      companies: userCompanies,
      pineconeConfigured: Boolean(process.env.PINECONE_API_KEY),
      r2Configured: Boolean(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY),
    };

    await setCachedJson(cacheKey, payload, 3600);

    return res.status(200).json(payload);
  } catch (err) {
    next(err);
  }
};

export const createCompany = async (req, res, next) => {
  try {
    if (req.user.accountType === 'company_user') {
      return res.status(403).json({
        success: false,
        error: 'Company member accounts cannot create new companies.',
      });
    }

    const { name, description = '', industry = '', website = '' } = req.body;
    const db = getDb();

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Company name is required.' });
    }

    const apiKey = `af_live_${crypto.randomBytes(16).toString('hex')}`;

    const [newCompany] = await db
      .insert(companies)
      .values({
        user_id: req.user.id,
        name: name.trim(),
        description: description.trim(),
        industry: industry.trim(),
        website: website.trim(),
        api_key: apiKey,
      })
      .returning();

    // Register the creator as 'owner' in company_users
    try {
      const [ownerUser] = await db
        .select({ password_hash: users.password_hash })
        .from(users)
        .where(eq(users.id, req.user.id))
        .limit(1);

      await db.insert(company_users).values({
        company_id: newCompany.id,
        user_id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        password_hash: ownerUser?.password_hash || 'OWNER_MANAGED',
        role: 'owner',
        status: 'active',
      });
    } catch (syncErr) {
      console.warn('[createCompany] Could not sync owner into company_users:', syncErr.message);
    }

    await deleteCachedByPattern('dash:companies:*');

    return res.status(201).json({
      success: true,
      message: 'Company created successfully.',
      company: { ...newCompany, myRole: 'owner' },
    });
  } catch (err) {
    next(err);
  }
};

export const updateCompany = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, description, industry, website } = req.body;
    const db = getDb();

    const updateData = { updated_at: new Date() };
    if (name) updateData.name = name.trim();
    if (description !== undefined) updateData.description = description.trim();
    if (industry !== undefined) updateData.industry = industry.trim();
    if (website !== undefined) updateData.website = website.trim();

    const [updated] = await db
      .update(companies)
      .set(updateData)
      .where(and(eq(companies.id, id), eq(companies.user_id, req.user.id)))
      .returning();

    if (!updated) {
      return res.status(404).json({ success: false, error: 'Company not found or unauthorized.' });
    }

    await deleteCachedByPattern('dash:companies:*');

    return res.status(200).json({
      success: true,
      message: 'Company updated successfully.',
      company: updated,
    });
  } catch (err) {
    next(err);
  }
};

export const uploadPolicy = async (req, res, next) => {
  try {
    const db = getDb();

    const company_id = req.body.company_id;
    const title = req.body.title || req.file?.originalname || 'Company Policy';
    const file_name = req.file ? req.file.originalname : (req.body.file_name || 'policy.pdf');
    const file_size = req.file ? `${(req.file.size / 1024).toFixed(1)} KB` : (req.body.file_size || '');

    let fileBuffer = null;
    if (req.file && req.file.buffer) {
      fileBuffer = req.file.buffer;
    } else if (req.body.file_base64) {
      fileBuffer = Buffer.from(req.body.file_base64, 'base64');
    }

    if (!company_id || !title) {
      return res.status(400).json({
        success: false,
        error: 'company_id and title are required.',
      });
    }

    // Verify company belongs to user
    const [company] = await db
      .select()
      .from(companies)
      .where(and(eq(companies.id, company_id), eq(companies.user_id, req.user.id)))
      .limit(1);

    if (!company) {
      return res.status(404).json({ success: false, error: 'Company not found.' });
    }

    // 1. Upload to Cloudflare R2
    let r2_url = null;
    let r2_key = null;
    if (fileBuffer) {
      try {
        const r2Result = await uploadFileToR2({
          fileBuffer,
          fileName: file_name,
          mimeType: req.file?.mimetype || 'application/pdf',
          folder: `policies/${company_id}`,
        });
        r2_url = r2Result.url;
        r2_key = r2Result.key;
      } catch (r2Err) {
        console.error('[R2 Upload Error]', r2Err.message);
      }
    }

    // 2. Extract text & Generate Pinecone Vector Embeddings
    let chunks = [];
    let status = 'uploaded';
    let chunkCount = 0;
    let embErrorMessage = null;
    let rawText = '';
    const policyId = crypto.randomUUID();

    if (fileBuffer) {
      try {
        rawText = await extractTextFromPdf(fileBuffer);
        chunks = chunkText(rawText);
        chunkCount = chunks.length;

        if (chunks.length > 0) {
          // 1. Resolve active AI model from ai_models hub first
          let activeKey = null;
          let activeProvider = 'gemini';

          const [configuredModel] = await db
            .select()
            .from(ai_models)
            .where(and(eq(ai_models.user_id, req.user.id), eq(ai_models.is_active, true)))
            .orderBy(desc(ai_models.created_at))
            .limit(1);

          if (configuredModel) {
            activeKey = decryptKey(configuredModel.api_key_encrypted);
            activeProvider = configuredModel.provider?.toLowerCase() || 'gemini';
          }

          // 2. Fall back to legacy api_keys table if ai_models has no key
          if (!activeKey) {
            const [userGemini] = await db
              .select()
              .from(api_keys)
              .where(and(eq(api_keys.user_id, req.user.id), eq(api_keys.provider, 'gemini')))
              .orderBy(desc(api_keys.created_at))
              .limit(1);

            const [userOpenAI] = await db
              .select()
              .from(api_keys)
              .where(and(eq(api_keys.user_id, req.user.id), eq(api_keys.provider, 'openai')))
              .orderBy(desc(api_keys.created_at))
              .limit(1);

            const geminiKey = decryptKey(userGemini?.encrypted_key);
            const openaiKey = decryptKey(userOpenAI?.encrypted_key);
            activeKey = geminiKey || openaiKey;
            activeProvider = geminiKey ? 'gemini' : 'openai';
          }

          if (!activeKey) {
            embErrorMessage = 'AI Model required: Please add an active AI Model (Google Gemini, OpenAI, etc.) in the "AI Models" tab to vectorize policy documents into Pinecone.';
          } else if (!process.env.PINECONE_API_KEY) {
            embErrorMessage = 'PINECONE_API_KEY is not set in backend/.env.';
          } else {
            const vectors = await generateEmbeddings(chunks, activeKey, activeProvider);
            const pineconeRes = await upsertPolicyVectors({
              companyId: company_id,
              policyId,
              title: title.trim(),
              fileName: file_name.trim(),
              chunks,
              vectors,
            });
            if (pineconeRes.success) {
              status = 'indexed';
            } else {
              embErrorMessage = pineconeRes.reason || 'Pinecone upsert failed.';
            }
          }
        }
      } catch (embErr) {
        console.warn('[Embedding/Pinecone Error]', embErr.message);
        embErrorMessage = embErr.message;
      }
    }

    // 3. Store in Aiven PostgreSQL
    const [policy] = await db
      .insert(company_policies)
      .values({
        id: policyId,
        company_id,
        user_id: req.user.id,
        title: title.trim(),
        file_name: file_name.trim(),
        file_size,
        r2_url,
        r2_key,
        chunk_count: chunkCount,
        pinecone_file_id: status === 'indexed' ? `pinecone_${policyId}` : null,
        status,
        content: rawText || null,
      })
      .returning();

    const notice = status === 'indexed'
      ? `Document stored in Cloudflare R2 and ${chunkCount} chunks vectorized into Pinecone DB.`
      : embErrorMessage
        ? `Document stored in Cloudflare R2. (Pinecone vector note: ${embErrorMessage})`
        : `Document stored in Cloudflare R2. (Pinecone vector indexing ready on standby).`;

    return res.status(201).json({
      success: true,
      message: notice,
      policy,
      r2_url,
      chunk_count: chunkCount,
      pineconeConfigured: Boolean(process.env.PINECONE_API_KEY),
    });
  } catch (err) {
    next(err);
  }
};

export const getPolicies = async (req, res, next) => {
  try {
    const { company_id } = req.params;
    const db = getDb();

    const policies = await db
      .select()
      .from(company_policies)
      .where(and(eq(company_policies.company_id, company_id), eq(company_policies.user_id, req.user.id)))
      .orderBy(desc(company_policies.created_at));

    return res.status(200).json({
      success: true,
      policies,
      pineconeConfigured: Boolean(process.env.PINECONE_API_KEY),
      r2Configured: Boolean(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY),
    });
  } catch (err) {
    next(err);
  }
};

export const deletePolicy = async (req, res, next) => {
  try {
    const { id } = req.params;
    const db = getDb();

    const [policy] = await db
      .select()
      .from(company_policies)
      .where(and(eq(company_policies.id, id), eq(company_policies.user_id, req.user.id)))
      .limit(1);

    if (!policy) {
      return res.status(404).json({ success: false, error: 'Policy not found.' });
    }

    // 1. Delete from Cloudflare R2
    if (policy.r2_key) {
      await deleteFileFromR2(policy.r2_key);
    }

    // 2. Delete vectors from Pinecone
    await deletePolicyVectors(policy.id, policy.chunk_count || 50);

    // 3. Delete from PostgreSQL
    await db
      .delete(company_policies)
      .where(eq(company_policies.id, id));

    return res.status(200).json({
      success: true,
      message: 'Policy document removed from PostgreSQL, Cloudflare R2, and Pinecone.',
    });
  } catch (err) {
    next(err);
  }
};

export const deleteCompany = async (req, res, next) => {
  try {
    const { id } = req.params;
    const db = getDb();

    const [company] = await db
      .select()
      .from(companies)
      .where(and(eq(companies.id, id), eq(companies.user_id, req.user.id)))
      .limit(1);

    if (!company) {
      return res.status(404).json({ success: false, error: 'Company not found or unauthorized.' });
    }

    // Get all policies to delete R2 files and Pinecone vectors
    const policies = await db
      .select()
      .from(company_policies)
      .where(eq(company_policies.company_id, id));

    for (const p of policies) {
      if (p.r2_key) {
        await deleteFileFromR2(p.r2_key).catch(() => {});
      }
      await deletePolicyVectors(p.id, p.chunk_count || 50).catch(() => {});
    }

    // Purge any remaining vectors scoped to this company
    await deleteCompanyVectors(id).catch(() => {});
    await deleteCachedByPattern('dash:companies:*');

    // Delete company (cascades policies and chatbot keys)
    await db.delete(companies).where(eq(companies.id, id));

    return res.status(200).json({
      success: true,
      message: `Company "${company.name}" and all associated vectors deleted successfully.`,
    });
  } catch (err) {
    next(err);
  }
};

export const getPolicyContent = async (req, res, next) => {
  try {
    const { id } = req.params;
    const db = getDb();

    const [policy] = await db
      .select()
      .from(company_policies)
      .where(and(eq(company_policies.id, id), eq(company_policies.user_id, req.user.id)))
      .limit(1);

    if (!policy) {
      return res.status(404).json({ success: false, error: 'Policy not found.' });
    }

    let content = policy.content;

    // If content is not yet cached in DB but R2 file exists, attempt to extract and persist
    if (!content && policy.r2_key) {
      try {
        const fileBuf = await downloadFileFromR2(policy.r2_key);
        if (fileBuf) {
          content = await extractTextFromPdf(fileBuf);
          if (content) {
            await db
              .update(company_policies)
              .set({ content, updated_at: new Date() })
              .where(eq(company_policies.id, id));
          }
        }
      } catch (extractErr) {
        console.warn(`[getPolicyContent] Failed to extract from R2: ${extractErr.message}`);
      }
    }

    // Fallback: If content still null, reconstruct from Pinecone vector chunk metadata
    if (!content && policy.chunk_count > 0) {
      try {
        const chunkTexts = await fetchPolicyChunksFromPinecone(policy.id, policy.chunk_count);
        if (chunkTexts && chunkTexts.length > 0) {
          content = chunkTexts.join('\n\n---\n\n');
          await db
            .update(company_policies)
            .set({ content, updated_at: new Date() })
            .where(eq(company_policies.id, id));
        }
      } catch (pineErr) {
        console.warn(`[getPolicyContent] Failed to reconstruct from Pinecone: ${pineErr.message}`);
      }
    }

    return res.status(200).json({
      success: true,
      policy: {
        ...policy,
        content: content || null,
      },
      content: content || null,
    });
  } catch (err) {
    next(err);
  }
};

export default {
  getMyCompany,
  createCompany,
  updateCompany,
  deleteCompany,
  uploadPolicy,
  getPolicies,
  getPolicyContent,
  deletePolicy,
};
