'use strict';

const axios = require('axios');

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
  const response = await poster(
    `${config.openaiBaseUrl.replace(/\/+$/, '')}/chat/completions`,
    {
      model: config.openaiModel,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'Translate and summarize football news into natural Myanmar. Preserve team names, player names, scores, competitions, fees, dates and statistics. Do not invent facts. Return JSON with keys myanmarTitle and myanmarSummary.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            title: article.originalTitle || article.title,
            summary: article.originalSummary || article.summary,
            source: article.sourceName,
            url: article.url,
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

async function summarizeArticle(article, { config, policy, httpPost, log } = {}) {
  const sourcePolicy = policy || config?.sourcePolicies?.[article.source];
  const rewriteAllowed = Boolean(sourcePolicy?.rewriteAllowed) && Boolean(config?.aiRewriteEnabled);

  if (!rewriteAllowed) {
    return skippedRewrite(article, sourcePolicy);
  }

  try {
    const rewritten = await callOpenAiRewrite({ article, config, httpPost });
    return {
      title: article.originalTitle || article.title,
      summary: article.originalSummary || article.summary,
      myanmarTitle: String(rewritten.myanmarTitle).trim(),
      myanmarSummary: String(rewritten.myanmarSummary).trim(),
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
};
