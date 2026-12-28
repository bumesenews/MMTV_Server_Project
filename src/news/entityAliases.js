'use strict';

const PLAYER_ALIASES = [
  {
    id: 'ronaldo',
    english: ['Cristiano Ronaldo', 'Ronaldo'],
    myanmar: ['ခရစ္စတီယာနို ရော်နယ်ဒို', 'ရော်နယ်ဒို'],
  },
  {
    id: 'messi',
    english: ['Lionel Messi', 'Messi'],
    myanmar: ['လီယွန်နယ် မက်ဆီ', 'မက်ဆီ'],
  },
  {
    id: 'mbappe',
    english: ['Kylian Mbappe', 'Kylian Mbappé', 'Mbappe', 'Mbappé'],
    myanmar: ['အမ်ဘာပေ', 'ကီလီယန် အမ်ဘာပေ'],
  },
  {
    id: 'salah',
    english: ['Mohamed Salah', 'Salah'],
    myanmar: ['မိုဟာမက် ဆာလာ', 'ဆာလာ'],
  },
];

const TEAM_ALIASES = [
  { id: 'al-nassr', english: ['Al Nassr', 'Al-Nassr'], myanmar: ['အယ်လ် နာဆာ', 'အယ်နာဆာ', 'အယ်လ်နာဆာ'] },
  { id: 'al-hilal', english: ['Al Hilal', 'Al-Hilal'], myanmar: ['အယ်လ် ဟီလာ', 'အယ်လ်ဟီလာ', 'အယ်ဟီလာ'] },
  { id: 'al-ahli', english: ['Al Ahli', 'Al-Ahli'], myanmar: ['အယ်လ် အာလီ', 'အယ်လ်အာလီ', 'အယ်အာလီ'] },
  { id: 'arsenal', english: ['Arsenal'], myanmar: ['အာဆင်နယ်'] },
  { id: 'chelsea', english: ['Chelsea'], myanmar: ['ချယ်လ်ဆီး', 'ချဲလ်ဆီး'] },
  { id: 'liverpool', english: ['Liverpool'], myanmar: ['လီဗာပူး', 'လီဗာပူ'] },
  { id: 'real-madrid', english: ['Real Madrid'], myanmar: ['ရီးရဲလ် မက်ဒရစ်', 'ရီးရဲမက်ဒရစ်'] },
  { id: 'barcelona', english: ['Barcelona', 'Barca'], myanmar: ['ဘာစီလိုနာ', 'ဘာဆယ်လိုနာ', 'ဘာဆယ်လိုင်း', 'ဘာဆယ်'] },
  { id: 'manchester-united', english: ['Manchester United', 'Man United', 'Man Utd'], myanmar: ['မန်ချက်စတာ ယူနိုက်တက်', 'မန်ချက်စတာယူနိုက်တက်', 'မန်ယူ'] },
  { id: 'manchester-city', english: ['Manchester City', 'Man City'], myanmar: ['မန်ချက်စတာ စီးတီး', 'မန်ချက်စတာစီးတီး', 'မန်စီးတီး'] },
  { id: 'nottingham-forest', english: ['Nottingham Forest'], myanmar: ['နော်တင်ဟမ် ဖောရက်စ်', 'နော်တင်ဟမ်ဖောရက်စ်', 'နိုတင်ဂျမ် ဖောရက်စ်'] },
  { id: 'crystal-palace', english: ['Crystal Palace'], myanmar: ['ခရစ္စတယ် ပဲလေ့စ်', 'ခရစ္စတယ်ပဲလေ့စ်'] },
  { id: 'aston-villa', english: ['Aston Villa'], myanmar: ['အက်စတွန် ဗီလာ', 'အာစတန် ဗီလာ'] },
  { id: 'bayern-munich', english: ['Bayern Munich', 'Bayern'], myanmar: ['ဘိုင်ယန်မြူးနစ်', 'ဘိုင်ယန်'] },
  { id: 'tottenham', english: ['Tottenham', 'Spurs'], myanmar: ['စပါးစ်', 'တော့တင်ဟမ်'] },
];

const COMPETITION_ALIASES = [
  { id: 'saudi-super-cup', english: ['Saudi Super Cup'], myanmar: ['ဆော်ဒီ ဆူပါဖလား', 'ဆော်ဒီဆူပါဖလား'] },
  { id: 'premier-league', english: ['Premier League'], myanmar: ['ပရီးမီးယားလိဂ်'] },
  { id: 'champions-league', english: ['Champions League'], myanmar: ['ချန်ပီယံလိဂ်'] },
];

const ENTITY_STOPWORDS = new Set([
  'saudi', 'super', 'cup', 'career', 'goal', 'goals', 'win', 'wins', 'won', 'beat', 'beats',
  'after', 'before', 'from', 'with', 'over', 'into', 'news', 'football', 'soccer', 'live',
  'breaking', 'club', 'confirms', 'emergency', 'coaching', 'change', 'will', 'says', 'said',
  'premier', 'league', 'champions', 'united', 'city', 'real', 'madrid',
  'once', 'relegation', 'greatest', 'honor', 'honour', 'first', 'best', 'world', 'table',
  'leave', 'left', 'draw', 'look', 'mirror', 'needs', 'need', 'steps', 'step', 'boss',
  'interest', 'advantage', 'survival', 'fears', 'remain', 'helps', 'help', 'drop', 'zone',
  'return', 'sink', 'nets', 'sublime', 'trick', 'hat', 'away', 'home', 'season', 'years',
  'year', 'this', 'that', 'their', 'them', 'they', 'have', 'been', 'were', 'what', 'when',
  'than', 'then', 'into', 'onto', 'upon', 'about', 'amid', 'against', 'during', 'while',
]);

function allAliases(entry) {
  return [...(entry.english || []), ...(entry.myanmar || [])];
}

function textHasAlias(text, entry) {
  const haystack = String(text || '');
  const lower = haystack.toLowerCase();
  return allAliases(entry).some((alias) => {
    if (/[\u1000-\u109F]/.test(alias)) return haystack.includes(alias);
    const escaped = String(alias).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(lower);
  });
}

function findMentioned(text, entries) {
  return entries.filter((entry) => textHasAlias(text, entry));
}

function entityCatalog() {
  return {
    players: PLAYER_ALIASES.map((entry) => ({ ...entry, english: [...entry.english], myanmar: [...entry.myanmar] })),
    teams: TEAM_ALIASES.map((entry) => ({ ...entry, english: [...entry.english], myanmar: [...entry.myanmar] })),
    competitions: COMPETITION_ALIASES.map((entry) => ({ ...entry, english: [...entry.english], myanmar: [...entry.myanmar] })),
  };
}

module.exports = {
  PLAYER_ALIASES,
  TEAM_ALIASES,
  COMPETITION_ALIASES,
  ENTITY_STOPWORDS,
  entityCatalog,
  textHasAlias,
  findMentioned,
  allAliases,
};
