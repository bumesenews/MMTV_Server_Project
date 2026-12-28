'use strict';

const { sourceTextForTranslation } = require('./articleBody');
const { findGlossaryMistranslations } = require('./footballGlossary');
const {
  extractFactNumbers,
  validateEntities,
  validateHeadlineMeaning,
  hasEnglishFiller,
  hasDuplicatedPhrase,
} = require('./translationValidators');

const FOREIGN_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/;

function myanmarSentences(text) {
  return String(text || '')
    .split(/[။\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 8);
}

function hasRepeatedSentences(text) {
  const seen = new Set();
  for (const sentence of myanmarSentences(text)) {
    const key = sentence.replace(/\s+/g, ' ');
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function hasUnclosedQuotes(text) {
  const value = String(text || '')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
  const straight = (value.match(/"/g) || []).length;
  if (straight % 2 === 1) return true;
  return false;
}

function myanmarTokens(text) {
  return String(text || '')
    .split(/[^\u1000-\u109F0-9၀-၉A-Za-z]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3);
}

function titleSummaryMismatch(myanmarTitle, myanmarSummary) {
  const titleTokens = myanmarTokens(myanmarTitle).filter((token) => token.length >= 4);
  const summary = String(myanmarSummary || '');
  if (titleTokens.length === 0 || !summary) return false;
  return !titleTokens.some((token) => {
    if (summary.includes(token)) return true;
    const stem = token.replace(/(ကို|က|၏|နှင့်|တွင်|၌)$/u, '');
    return stem.length >= 4 && summary.includes(stem);
  });
}

function translationQuality(article, summary) {
  const errors = [];
  const review = [];
  const status = summary?.translationStatus || article?.translationStatus;
  const myanmarTitle = String(summary?.myanmarTitle || article?.myanmarTitle || '').trim();
  const myanmarSummary = String(summary?.myanmarSummary || article?.myanmarSummary || '').trim();
  const myanmarText = `${myanmarTitle}\n${myanmarSummary}`.trim();
  const sourceText = [
    article?.originalTitle || article?.title || '',
    sourceTextForTranslation(article),
  ].join('\n');

  if (status !== 'ok' && status !== 'manual') {
    return { errors, review };
  }

  if (!myanmarTitle || !myanmarSummary) errors.push('missing_myanmar_summary');
  if (myanmarTitle && myanmarTitle.length < 2) errors.push('malformed_myanmar_title');
  if (myanmarSummary && myanmarSummary.length < 4) errors.push('malformed_myanmar_summary');
  if (myanmarText && hasRepeatedSentences(myanmarSummary)) errors.push('repeated_sentences');
  if (myanmarText && hasDuplicatedPhrase(myanmarText)) errors.push('duplicated_phrases');
  if (myanmarText && hasUnclosedQuotes(myanmarText)) errors.push('unclosed_quotation_marks');
  if (myanmarText && FOREIGN_SCRIPT.test(myanmarText)) errors.push('unexpected_foreign_fragment');
  if (myanmarText && hasEnglishFiller(myanmarText, sourceText)) review.push('english_filler');

  if (status === 'ok' && myanmarText) {
    const headlineText = [
      article?.originalTitle || article?.title || '',
      article?.originalSummary || article?.summary || '',
    ].join('\n');
    const sourceFacts = extractFactNumbers(headlineText);
    const myanmarFacts = new Set(extractFactNumbers(myanmarText));
    const missingFacts = sourceFacts.filter((fact) => !myanmarFacts.has(fact));
    if (missingFacts.length > 0) errors.push('suspicious_numeric_fact');

    const glossaryHits = findGlossaryMistranslations(sourceText, myanmarText);
    if (glossaryHits.length > 0) errors.push('glossary_mistranslation');

    if (titleSummaryMismatch(myanmarTitle, myanmarSummary)) {
      review.push('title_summary_topic_mismatch');
    }

    review.push(...validateEntities(article, myanmarText));
    review.push(...validateHeadlineMeaning(article, myanmarTitle, myanmarSummary));
  }

  return { errors, review };
}

function qualityCheck(article, summary) {
  const errors = [];
  const title = String(summary?.title || article?.title || '').trim();
  const originalTitle = String(article?.originalTitle || article?.title || '').trim();
  const url = String(article?.url || '').trim();
  const attribution = String(article?.attribution || '').trim();

  if (!title) errors.push('missing_title');
  if (!url || !/^https?:\/\//i.test(url)) errors.push('missing_or_invalid_url');
  if (!attribution) errors.push('missing_attribution');
  if (!article?.sourceName) errors.push('missing_source_name');

  if (summary?.translationStatus === 'skipped_source_terms') {
    if (title !== originalTitle) errors.push('rewrote_title_without_permission');
    if (String(summary.summary || '') !== String(article.originalSummary || article.summary || '')) {
      errors.push('rewrote_summary_without_permission');
    }
    if (summary.myanmarTitle || summary.myanmarSummary) {
      errors.push('myanmar_rewrite_present_without_permission');
    }
  }

  const translation = translationQuality(article, summary);
  errors.push(...translation.errors);

  if (article?.category === 'standard' && article?.notifyPush) {
    errors.push('standard_news_must_not_notify');
  }

  return {
    ok: errors.length === 0 && translation.review.length === 0,
    errors,
    review: [...new Set(translation.review)],
    needsReview: translation.review.length > 0,
  };
}

module.exports = {
  qualityCheck,
  extractFactNumbers,
  hasRepeatedSentences,
  hasDuplicatedPhrase,
  hasUnclosedQuotes,
};
