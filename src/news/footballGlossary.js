'use strict';

const FOOTBALL_GLOSSARY = [
  { english: ['manager', 'boss', 'head coach', 'coach'], myanmar: 'နည်းပြ', avoid: ['အုပ်ချုပ်ရေးမှူး'] },
  { english: ['equaliser', 'equalizer'], myanmar: 'ချေပဂိုး', avoid: ['အထွေထွေပြန်လည်ရရှိမှု'] },
  { english: ['goalkeeper', 'keeper'], myanmar: 'ဂိုးသမား', avoid: [] },
  { english: ['national team'], myanmar: 'လက်ရွေးစင်အသင်း', avoid: ['နိုင်ငံရေးအသင်း'] },
  { english: ['former club'], myanmar: 'အသင်းဟောင်း', avoid: ['အလုပ်ရုံ'] },
  { english: ['assist'], myanmar: 'ဂိုးဖန်တီးမှု', avoid: [] },
  { english: ['gold medal'], myanmar: 'ရွှေတံဆိပ်', avoid: ['ရွှေမုဒိန်း'] },
  { english: ['left-back', 'left back'], myanmar: 'ဘယ်နောက်ခံကစားသမား', avoid: [] },
  { english: ['midfielder'], myanmar: 'အလယ်တန်းကစားသမား', avoid: [] },
  { english: ['striker'], myanmar: 'တိုက်စစ်မှူး', avoid: [] },
  { english: ['red card'], myanmar: 'အနီကတ်', avoid: [] },
  { english: ['yellow card'], myanmar: 'အဝါကတ်', avoid: [] },
];

function glossaryEntries() {
  return FOOTBALL_GLOSSARY.map((entry) => ({
    english: [...entry.english],
    myanmar: entry.myanmar,
    avoid: [...entry.avoid],
  }));
}

function glossaryPromptText() {
  const lines = FOOTBALL_GLOSSARY.map(
    (entry) => `${entry.english.join(' / ')} = ${entry.myanmar}`
  );
  return (
    'Use these Myanmar football terms when the English meaning is present: ' +
    `${lines.join('; ')}. ` +
    'Keep player names, team names, stadium names, and competition names unchanged unless a safe established Myanmar spelling already exists.'
  );
}

function sourceHasTerm(sourceText, terms) {
  const haystack = String(sourceText || '').toLowerCase();
  return terms.some((term) => {
    const escaped = String(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(haystack);
  });
}

function findGlossaryMistranslations(sourceText, myanmarText) {
  const myanmar = String(myanmarText || '');
  const hits = [];
  for (const entry of FOOTBALL_GLOSSARY) {
    if (!sourceHasTerm(sourceText, entry.english)) continue;
    for (const bad of entry.avoid) {
      if (bad && myanmar.includes(bad)) {
        hits.push({
          english: entry.english[0],
          expected: entry.myanmar,
          found: bad,
        });
      }
    }
  }
  return hits;
}

module.exports = {
  FOOTBALL_GLOSSARY,
  glossaryEntries,
  glossaryPromptText,
  findGlossaryMistranslations,
  sourceHasTerm,
};
