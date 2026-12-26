'use strict';

const axios = require('axios');
const { sourceTextForTranslation } = require('./articleBody');

const ANALYSIS_TITLE =
  /\b(analysis|analyse|analyze|opinion|notebook|tactical|explained|reasons?|risky)\b/i;

const DEPTH_TARGETS = {
  short: { minLines: 10, maxLines: 15, label: 'short news' },
  regular: { minLines: 15, maxLines: 20, label: 'regular news' },
  detailed: { minLines: 20, maxLines: 30, label: 'detailed news' },
  analysis: { minLines: 15, maxLines: 30, label: 'analysis or long report' },
};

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
  const target = DEPTH_TARGETS[depth];
  return {
    depth,
    target,
    system:
      'Translate the football news into natural Myanmar. Write the summary as separate lines, with one complete sentence on each line. ' +
      (depth === 'analysis'
        ? `This article is ${target.label}. Write up to ${target.maxLines} lines, using only as many lines as the original text supports. `
        : `This article is ${target.label}. Aim for ${target.minLines} to ${target.maxLines} lines when the original text supports that length. `) +
      'These line counts are targets, not quotas. Write only from facts in the provided text. If the source does not contain enough information, write fewer lines. Never invent facts, names, quotes, numbers, reasons, background, or future outcomes. ' +
      'Include each of these points only when it is present in the provided text: 1) what happened; 2) who is involved; 3) why it happened; 4) background context; 5) important numbers, records, and quotes; 6) what may happen next. ' +
      'Preserve team names, player names, scores, competitions, fees, dates and statistics. Return JSON with keys myanmarTitle and myanmarSummary. myanmarSummary must use newline characters between lines.',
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

async function callOpenAiRewrite({ article, config, httpPost }) {
  if (!config.openaiApiKey) {
    throw new Error('OPENAI_API_KEY is not set');
  }

  const poster = httpPost || axios.post;
  const prompt = buildTranslationPrompt(article);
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
            targetLines: `${prompt.target.minLines}-${prompt.target.maxLines}`,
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
}

function translationEnabled(config) {
  return Boolean(config?.aiRewriteEnabled) && Boolean(config?.openaiApiKey);
}

async function summarizeArticle(article, { config, policy, httpPost, log } = {}) {
  const sourcePolicy = policy || config?.sourcePolicies?.[article.source];
  // NEWS_AI_REWRITE_ENABLED is the operator switch. Original English stays in
  // title/summary; Myanmar is stored as an overlay for the app.
  const rewriteAllowed = translationEnabled(config);

  if (!rewriteAllowed) {
    return skippedRewrite(article, sourcePolicy);
  }

  try {
    const rewritten = await callOpenAiRewrite({ article, config, httpPost });
    return {
      title: article.originalTitle || article.title,
      summary: article.originalSummary || article.summary,
      myanmarTitle: String(rewritten.myanmarTitle).trim(),
      myanmarSummary: clipMyanmarSummary(rewritten.myanmarSummary),
      language: 'my',
      translationStatus: 'ok',
      rewriteAllowed: true,
      rewriteReason: null,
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
      rewriteAllowed: true,
      rewriteReason: err.message,
    };
  }
}

module.exports = {
  summarizeArticle,
  skippedRewrite,
  callOpenAiRewrite,
  translationEnabled,
  classifySummaryDepth,
  formatMyanmarSummaryLines,
  buildTranslationPrompt,
  DEPTH_TARGETS,
};
