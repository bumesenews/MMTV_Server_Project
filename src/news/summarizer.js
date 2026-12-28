'use strict';

const axios = require('axios');
const { sourceTextForTranslation } = require('./articleBody');
const { glossaryPromptText } = require('./footballGlossary');

const ANALYSIS_TITLE =
  /\b(analysis|analyse|analyze|opinion|notebook|tactical|explained|reasons?|risky)\b/i;

function classifySummaryDepth(article) {
  const title = String(article?.originalTitle || article?.title || '');
  const source = sourceTextForTranslation(article);
  if (ANALYSIS_TITLE.test(title) || source.length >= 8000) return 'analysis';
  if (source.length >= 4000) return 'detailed';
  if (source.length > 0 && source.length < 1500) return 'short';
  return 'regular';
}

function formatMyanmarSummaryLines(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  const lines = raw.includes('\n')
    ? raw.split(/\n+/)
    : raw.split(/(?<=။)\s*/);
  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function clipMyanmarSummary(text, maxChars = 3800) {
  const formatted = formatMyanmarSummaryLines(text);
  if (formatted.length <= maxChars) return formatted;
  const kept = [];
  for (const line of formatted.split('\n')) {
    const next = kept.length ? `${kept.join('\n')}\n${line}` : line;
    if (next.length > maxChars) break;
    kept.push(line);
  }
  return kept.join('\n') || formatted.slice(0, maxChars).trim();
}

function buildTranslationPrompt(article) {
  const depth = classifySummaryDepth(article);
  return {
    depth,
    system:
      'Translate the football news into natural Myanmar. Preserve the original facts and meaning. ' +
      'Translate the provided text. Do not invent, speculate, or add background that is absent from the source. ' +
      'Never add facts, names, quotes, numbers, reasons, or future outcomes that are not in the provided text. ' +
      'Preserve player names, team names, scores, dates, statistics, fees, and competition names. ' +
      'A match minute is မိနစ်, never ရက် or ရက်နေ့. Stepping down or leaving a job is not being sacked. Crowd boos are not applause. ' +
      'Keep proper names unchanged unless a safe established Myanmar spelling already exists. ' +
      `${glossaryPromptText()} ` +
      'Use natural Myanmar football wording. Avoid duplicated sentences and generic filler. ' +
      'Write only as many sentences as the source supports. If the source is short, keep the translation short. ' +
      'Return valid JSON with keys myanmarTitle and myanmarSummary. myanmarSummary may use newline characters between sentences.',
  };
}

function skippedRewrite(article, policy) {
  return {
    title: article.originalTitle || article.title,
    summary: article.originalSummary || article.summary,
    myanmarTitle: null,
    myanmarSummary: null,
    language: 'en',
    translationStatus: 'skipped_source_terms',
    rewriteAllowed: false,
    rewriteReason: policy?.rewriteReason || 'Source terms do not allow rewriting feed content.',
    aiCalled: false,
  };
}

function statusOf(err) {
  return Number(err?.response?.status || err?.status || 0);
}

function isRetryableOpenAiError(err) {
  const status = statusOf(err);
  if (status === 400 || status === 401 || status === 403 || status === 404) return false;
  if (status === 429 || status === 408 || status >= 500) return true;
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return /ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|timeout|socket hang up|network/i.test(
    `${code} ${message}`
  );
}

function retryWaitMs(err, attempt, baseMs) {
  const retryAfter = Number(err?.response?.headers?.['retry-after']);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(8000, retryAfter * 1000);
  }
  const base = Math.max(50, Number(baseMs) || 400);
  return Math.min(8000, base * 2 ** Math.max(0, attempt - 1));
}

async function defaultSleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function callOpenAiRewrite({ article, config, httpPost, sleepFn, log }) {
  if (!config.openaiApiKey) {
    throw new Error('OPENAI_API_KEY is not set');
  }

  const poster = httpPost || axios.post;
  const sleeper = sleepFn || defaultSleep;
  const prompt = buildTranslationPrompt(article);
  const maxTries = Math.max(1, Number(config.aiMaxRetries) || 3);
  let lastErr;

  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    try {
      const response = await poster(
        `${config.openaiBaseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          model: config.openaiModel,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: prompt.system,
            },
            {
              role: 'user',
              content: JSON.stringify({
                title: article.originalTitle || article.title,
                summary: sourceTextForTranslation(article),
                source: article.sourceName,
                url: article.url,
                summaryDepth: prompt.depth,
              }),
            },
          ],
        },
        {
          timeout: config.aiTimeoutMs,
          headers: {
            Authorization: `Bearer ${config.openaiApiKey}`,
            'Content-Type': 'application/json',
          },
        }
      );

      const content = response?.data?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('OpenAI returned an empty summary');
      }
      const parsed = JSON.parse(content);
      if (!parsed.myanmarTitle || !parsed.myanmarSummary) {
        throw new Error('OpenAI summary missing myanmarTitle or myanmarSummary');
      }
      return parsed;
    } catch (err) {
      lastErr = err;
      if (!isRetryableOpenAiError(err) || attempt >= maxTries) throw err;
      const waitMs = retryWaitMs(err, attempt, config.aiRetryBaseMs);
      log?.warn?.('OpenAI translation retry', {
        articleId: article.id,
        attempt,
        status: statusOf(err) || null,
        error: err.message,
        waitMs,
      });
      await sleeper(waitMs);
    }
  }

  throw lastErr;
}

function translationEnabled(config) {
  return Boolean(config?.aiRewriteEnabled) && Boolean(config?.openaiApiKey);
}

function sourceAllowsTranslationOverlay(policy) {
  if (!policy) return false;
  if (policy.rewriteAllowed === true) return true;
  return policy.translationOverlayAllowed === true;
}

async function summarizeArticle(article, { config, policy, httpPost, sleepFn, log } = {}) {
  const sourcePolicy = policy || config?.sourcePolicies?.[article.source];
  const rewriteAllowed = sourcePolicy?.rewriteAllowed === true;
  const overlayAllowed = sourceAllowsTranslationOverlay(sourcePolicy);

  if (!translationEnabled(config) || !overlayAllowed) {
    return skippedRewrite(article, sourcePolicy);
  }

  try {
    const rewritten = await callOpenAiRewrite({ article, config, httpPost, sleepFn, log });
    return {
      title: article.originalTitle || article.title,
      summary: article.originalSummary || article.summary,
      myanmarTitle: String(rewritten.myanmarTitle).trim(),
      myanmarSummary: clipMyanmarSummary(rewritten.myanmarSummary),
      language: 'my',
      translationStatus: 'ok',
      rewriteAllowed,
      rewriteReason: rewriteAllowed ? null : sourcePolicy?.rewriteReason || null,
      aiCalled: true,
    };
  } catch (err) {
    log?.warn?.('AI rewrite failed; keeping original source text', {
      articleId: article.id,
      error: err.message,
    });
    return {
      ...skippedRewrite(article, sourcePolicy),
      translationStatus: 'ai_failed_kept_original',
      rewriteAllowed,
      rewriteReason: err.message,
      aiCalled: true,
    };
  }
}

module.exports = {
  summarizeArticle,
  skippedRewrite,
  callOpenAiRewrite,
  translationEnabled,
  sourceAllowsTranslationOverlay,
  classifySummaryDepth,
  formatMyanmarSummaryLines,
  buildTranslationPrompt,
  isRetryableOpenAiError,
};
