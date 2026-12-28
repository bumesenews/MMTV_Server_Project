'use strict';

const {
  PLAYER_ALIASES,
  TEAM_ALIASES,
  COMPETITION_ALIASES,
  ENTITY_STOPWORDS,
  textHasAlias,
  findMentioned,
} = require('./entityAliases');

const MYANMAR_DIGITS = '၀၁၂၃၄၅၆၇၈၉';
const WIN_MARKERS = /(အနိုင်ရ|နိုင်ပွဲ|အနိုင်ရရှိ|beat|beats|won|win)/i;
const LOSS_MARKERS = /(ရှုံး|အရေးနိမ့်|lost|lose|defeat)/i;
const QUESTION_MARKERS = /(\?|လား|မလား|သလား|လဲ)/;
const NEGATION_MARKERS = /(မဟုတ်|မရှိ|မနိုင်|မရ|ငြင်း|ပယ်|မ\S)/;
const TRANSFER_SOURCE = /\b(?:join|joins|joined|signs for|signed for|move to|moves to|moving to|transfer to)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)/g;

function toAsciiDigits(text) {
  return String(text || '').replace(/[၀-၉]/g, (digit) => String(MYANMAR_DIGITS.indexOf(digit)));
}

function extractFactNumbers(text) {
  const ascii = toAsciiDigits(text);
  const facts = new Set();
  for (const match of ascii.matchAll(/\b\d{1,2}\s*[-–:]\s*\d{1,2}\b/g)) {
    facts.add(match[0].replace(/\s+/g, '').replace(/[–:]/g, '-'));
  }
  for (const match of ascii.matchAll(/\b(\d{1,4})(?:st|nd|rd|th)?\b/gi)) {
    const raw = match[0];
    const value = String(Number(match[1]));
    const ordinal = /(?:st|nd|rd|th)$/i.test(raw);
    if (ordinal || value.length >= 2) facts.add(value);
  }
  return [...facts];
}

function sourceTitle(article) {
  return String(article?.originalTitle || article?.title || '').trim();
}

function sourceSummary(article) {
  return String(article?.originalSummary || article?.summary || '').trim();
}

function sourceBody(article) {
  return String(article?.sourceBody || '').trim();
}

function sourceCorpus(article) {
  return `${sourceTitle(article)}\n${sourceSummary(article)}\n${sourceBody(article)}`;
}

function latinProperNames(text) {
  return String(text || '').match(/\b[A-Z][a-zA-Z'-]{3,}\b/g) || [];
}

function sourceHasLatinName(source, name) {
  const escaped = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) return false;
  return new RegExp(`\\b${escaped}\\b`, 'i').test(String(source || ''));
}

function validateEntities(article, myanmarText) {
  const review = [];
  const title = sourceTitle(article);
  const source = sourceCorpus(article);
  const myanmar = String(myanmarText || '');

  const sourcePlayers = findMentioned(title, PLAYER_ALIASES);
  const sourceTeams = findMentioned(title, TEAM_ALIASES);
  const translatedPlayers = findMentioned(myanmar, PLAYER_ALIASES);
  const translatedTeams = findMentioned(myanmar, TEAM_ALIASES);

  for (const player of sourcePlayers) {
    if (!textHasAlias(myanmar, player)) {
      review.push('player_name_mismatch');
      break;
    }
  }
  for (const team of sourceTeams) {
    if (!textHasAlias(myanmar, team)) {
      review.push('team_name_mismatch');
      break;
    }
  }

  const sourcePlayerIds = new Set(sourcePlayers.map((entry) => entry.id));
  const sourceTeamIds = new Set([
    ...sourceTeams.map((entry) => entry.id),
    ...findMentioned(source, TEAM_ALIASES).map((entry) => entry.id),
  ]);
  if (translatedPlayers.some((entry) => sourcePlayerIds.size > 0 && !sourcePlayerIds.has(entry.id) && !findMentioned(source, PLAYER_ALIASES).some((item) => item.id === entry.id))) {
    review.push('player_name_substituted');
  }
  if (translatedTeams.some((entry) => sourceTeamIds.size > 0 && !sourceTeamIds.has(entry.id))) {
    review.push('team_name_substituted');
  }

  // Myanmar translations may transliterate names. Only flag Latin names that
  // the translation introduced and that are absent from the source article.
  for (const name of latinProperNames(myanmar)) {
    if (ENTITY_STOPWORDS.has(name.toLowerCase())) continue;
    if (sourceHasLatinName(source, name)) continue;
    const known = [...PLAYER_ALIASES, ...TEAM_ALIASES, ...COMPETITION_ALIASES];
    if (known.some((entry) => textHasAlias(name, entry) && textHasAlias(source, entry))) continue;
    review.push('unverified_entity_identity');
    break;
  }

  return [...new Set(review)];
}

function winnerLoserFromSource(article) {
  const text = `${sourceTitle(article)}. ${sourceSummary(article)}`;
  const teams = findMentioned(text, TEAM_ALIASES);
  if (teams.length === 0) return null;

  const beat = text.match(/\b([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)\s+(?:beat|beats|defeat|defeats|won against)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)\b/);
  if (beat) {
    const winner = TEAM_ALIASES.find((entry) => textHasAlias(beat[1], entry));
    const loser = TEAM_ALIASES.find((entry) => textHasAlias(beat[2], entry));
    if (winner && loser) return { winner, loser };
  }

  const win = text.match(/\b([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)\s+(?:win|wins|won)\b/);
  if (win) {
    const winner = TEAM_ALIASES.find((entry) => textHasAlias(win[1], entry));
    if (winner) return { winner, loser: null };
  }
  return null;
}

function aliasRole(myanmar, team) {
  if (!team) return null;
  const aliases = [...team.myanmar, ...team.english].sort((a, b) => b.length - a.length);
  for (const alias of aliases) {
    const idx = myanmar.indexOf(alias);
    if (idx < 0) continue;
    const after = myanmar.slice(idx + alias.length, idx + alias.length + 6).trim();
    if (after.startsWith('ကို')) return 'object';
    if (after.startsWith('က')) return 'subject';
  }
  return null;
}

function teamIsWinnerInMyanmar(myanmar, team) {
  return aliasRole(myanmar, team) === 'subject' && /အနိုင်ရ/.test(myanmar);
}

function validateHeadlineMeaning(article, myanmarTitle, myanmarSummary) {
  const review = [];
  const title = sourceTitle(article);
  const source = `${title}\n${sourceSummary(article)}`;
  const myanmar = `${myanmarTitle}\n${myanmarSummary}`;
  const result = winnerLoserFromSource(article);

  if (result?.winner && result?.loser) {
    const winnerRole = aliasRole(myanmar, result.winner);
    const loserRole = aliasRole(myanmar, result.loser);
    const reversed = loserRole === 'subject' && winnerRole === 'object' && /အနိုင်ရ/.test(myanmar);
    if (reversed) {
      review.push('reversed_match_result');
    } else if (
      winnerRole !== 'subject' &&
      loserRole !== 'object' &&
      !extractFactNumbers(myanmar).some((fact) => extractFactNumbers(source).includes(fact))
    ) {
      review.push('uncertain_match_meaning');
    }
  }

  const sourceQuestion = /\?/.test(title) || /^(will|can|is|are|did|does|do)\b/i.test(title);
  if (sourceQuestion && !QUESTION_MARKERS.test(myanmar)) {
    review.push('reversed_or_dropped_question');
  }
  if (sourceQuestion) {
    const questionResult = winnerLoserFromSource({
      originalTitle: title.replace(/\?+$/, ''),
      originalSummary: sourceSummary(article),
    });
    if (questionResult?.winner && questionResult?.loser) {
      const winnerRole = aliasRole(myanmar, questionResult.winner);
      const loserRole = aliasRole(myanmar, questionResult.loser);
      if (loserRole === 'subject' && winnerRole === 'object') {
        review.push('reversed_headline_question');
      }
    } else {
      const asked = title.match(/\b(?:will|can|did|does|do)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)\s+(?:beat|sign|join|win)/i);
      if (asked) {
        const subject = TEAM_ALIASES.find((entry) => textHasAlias(asked[1], entry))
          || PLAYER_ALIASES.find((entry) => textHasAlias(asked[1], entry));
        const others = [...TEAM_ALIASES, ...PLAYER_ALIASES].filter((entry) => subject && entry.id !== subject.id && textHasAlias(myanmar, entry));
        if (subject && aliasRole(myanmar, subject) === 'object' && others.some((entry) => aliasRole(myanmar, entry) === 'subject')) {
          review.push('reversed_headline_question');
        }
      }
    }
  }

  const sourceNegative = /\b(not|never|no longer|denied|deny|rejected|reject|failed to|fails to)\b/i.test(source);
  const myanmarNegative = NEGATION_MARKERS.test(myanmar);
  if (sourceNegative && !myanmarNegative) review.push('changed_negative_meaning');
  if (!sourceNegative && /(မဟုတ်|မနိုင်တော့|အနိုင်မရ)/.test(myanmar) && /\b(win|wins|won|beat|beats)\b/i.test(source)) {
    review.push('changed_positive_meaning');
  }

  const sourceAll = sourceCorpus(article);
  if (
    /\b(steps? down|stepped down|out[- ]of[- ]contract|will depart|depart(s|ed|ure)?)\b/i.test(sourceAll) &&
    /(အလုပ်ထုတ်|အလုပ်ဖြုတ်|ဖြုတ်ချ)/.test(myanmar)
  ) {
    review.push('changed_departure_meaning');
  }
  if (/\bboo(s|ed|ing)?\b/i.test(sourceAll) && /ဂုဏ်ပြု/.test(myanmar)) {
    review.push('changed_crowd_reaction');
  }

  const destinations = [];
  for (const match of source.matchAll(TRANSFER_SOURCE)) {
    destinations.push(match[1]);
  }
  for (const destination of destinations) {
    const team = TEAM_ALIASES.find((entry) => textHasAlias(destination, entry));
    if (team && !textHasAlias(myanmar, team)) review.push('changed_transfer_destination');
    const otherTeams = findMentioned(myanmar, TEAM_ALIASES).filter((entry) => !team || entry.id !== team.id);
    if (team && otherTeams.length > 0 && !textHasAlias(myanmar, team)) {
      review.push('changed_transfer_destination');
    }
  }

  const sourcePlayers = findMentioned(title, PLAYER_ALIASES);
  const sourceTeams = findMentioned(title, TEAM_ALIASES);
  if (sourcePlayers.length && sourceTeams.length) {
    const playerOk = sourcePlayers.every((entry) => textHasAlias(myanmar, entry));
    const teamOk = sourceTeams.every((entry) => textHasAlias(myanmar, entry));
    if (!playerOk || !teamOk) review.push('changed_player_team_relationship');
  }

  return [...new Set(review)];
}

function latinWords(text) {
  return String(text || '').match(/\b[A-Za-z][A-Za-z'-]*\b/g) || [];
}

function allowedEnglishToken(token, sourceText = '') {
  const value = String(token || '');
  if (value.length <= 3) return true;
  if (/^(FIFA|UEFA|VAR|AFC|CAF|CONMEBOL|ESPN|BBC)$/i.test(value)) return true;
  const known = [...PLAYER_ALIASES, ...TEAM_ALIASES, ...COMPETITION_ALIASES];
  if (known.some((entry) => entry.english.some((alias) => alias.toLowerCase().split(/\s+/).includes(value.toLowerCase())))) {
    return true;
  }
  if (ENTITY_STOPWORDS.has(value.toLowerCase())) return true;
  return sourceHasLatinName(sourceText, value);
}

function hasEnglishFiller(text, sourceText = '') {
  const chunks = String(text || '')
    .split(/[။.!?\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  for (const chunk of chunks) {
    const myanmarChars = (chunk.match(/[\u1000-\u109F]/g) || []).length;
    const words = latinWords(chunk);
    const unexpected = words.filter((word) => !allowedEnglishToken(word, sourceText));
    if (myanmarChars === 0 && unexpected.length >= 4) return true;
    if (myanmarChars > 0 && unexpected.length >= 5) return true;
    if (/\b(this is|developing story|more details|will follow|stay tuned|click here)\b/i.test(chunk)) return true;
  }
  return false;
}

function hasDuplicatedPhrase(text) {
  const tokens = String(text || '')
    .split(/\s+/)
    .map((token) => token.replace(/[။.,!?;:]+$/g, ''))
    .filter(Boolean);
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index].length >= 2 && tokens[index] === tokens[index + 1]) return true;
  }
  return false;
}

module.exports = {
  extractFactNumbers,
  validateEntities,
  validateHeadlineMeaning,
  hasEnglishFiller,
  hasDuplicatedPhrase,
  toAsciiDigits,
};
