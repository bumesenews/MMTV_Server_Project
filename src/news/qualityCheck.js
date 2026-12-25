'use strict';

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

  if (summary?.translationStatus === 'ok' || summary?.translationStatus === 'manual') {
    if (!summary.myanmarTitle || !summary.myanmarSummary) {
      errors.push('missing_myanmar_summary');
    }
  }

  if (article?.category === 'standard' && article?.notifyPush) {
    errors.push('standard_news_must_not_notify');
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

module.exports = { qualityCheck };
