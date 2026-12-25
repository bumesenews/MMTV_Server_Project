'use strict';

const BREAKING_TITLE = /\bbreaking(?:\s+news)?\b/i;

function classifyArticle(article) {
  const title = String(article?.originalTitle || article?.title || '');
  const isBreaking = BREAKING_TITLE.test(title);
  return {
    category: isBreaking ? 'breaking' : 'standard',
    notifyPush: isBreaking,
    reason: isBreaking ? 'source_title_marked_breaking' : 'default_standard',
  };
}

module.exports = { classifyArticle, BREAKING_TITLE };
