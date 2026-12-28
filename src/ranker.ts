import type { VideoCandidate } from "./youtube.js";

export type ClipTheme =
  | "movie_hype"
  | "money"
  | "conflict"
  | "fanbase"
  | "personal_reveal";

export interface RankedVideoCandidate {
  video: VideoCandidate;
  score: number;
  ageHours: number;
  viewsPerHour: number;
  matchedThemes: ClipTheme[];
  hasNamedPerson: boolean;
  isPrioritySource: boolean;
  isShortClipUpload: boolean;
}

export interface PreFilterReport {
  qualified: RankedVideoCandidate[];
  skippedTooOld: number;
  skippedRecapOrNews: number;
  skippedGenericOrLong: number;
}

/**
 * Top-tier movie press tour, A-list celebrity, and massive X-fanbase interview shows.
 */
const PRIORITY_CHANNELS = new Set([
  // Blockbuster Movie & A-List Celebrity Press Tours
  "firstwefeast",
  "colliderinterviews",
  "joshhorowitz",
  "vanityfair",
  "gq",
  "wired",
  "buzzfeedceleb",
  "variety",
  "thr",
  "entertainmenttonight",
  "accesshollywood",
  "ladbibleentertainment",
  "ladbible",
  "joe_co_uk",
  "fandango",
  "rottentomatoes",
  "imdb",
  "complex",
  "fallontonight",
  "jimmykimmellive",
  "officialgrahamnorton",
  "latenightseth",
  "colbertlateshow",
  "teamcoco",
  // Mega Fanbase Celebrity, Athlete & Pop-Culture Podcasts
  "clubshayshay",
  "newheightshow",
  "pardonmytakepodcast",
  "impaulsive",
  "theboardroom",
  "joerogan",
  "callherdaddy",
  "theovon",
  "smartless",
  "applemusic",
  "breakfastclubpower1051fm",
  "drinkchamps",
  "milliondollazworthofgame",
  "thepivot",
  "club520podcast",
  "allthesmokeproductions",
  "camnewton",
]);

const SKIP_RECAP_OR_NEWS_PATTERNS: readonly RegExp[] = [
  /\b(game recap|full highlights|extended highlights|highlight reel|match highlights|game highlights)\b/i,
  /\b(injury report|injury update|injury news|ruled out|out for season|torn acl|concussion protocol)\b/i,
  /\b(insider update|breaking trade|trade deadline tracker|box score|play-by-play|starting lineup)\b/i,
  /\b(week \d+ (picks|predictions|preview|recap)|fantasy football|waiver wire|mock draft)\b/i,
  /\b(official trailer|teaser trailer|trailer breakdown|ending explained|easter eggs|movie review)\b/i,
];

const GENERIC_LONG_EPISODE_PATTERNS: readonly RegExp[] = [
  /\b(full episode|marathon|livestream|live stream|watch along|watchalong|q&a stream|compilation|best of 20\d\d|holiday special|throwback)\b/i,
  /^(?:ep\.?|episode)\s*#?\d+\b/i,
];

const THEME_PATTERNS: Record<ClipTheme, readonly RegExp[]> = {
  movie_hype: [
    /\b(marvel|mcu|avengers|doomsday|secret wars|spider[- ]man|batman|superman|dc|star wars|dune|jumanji|avatar|deadpool|wolverine|thor|iron man|doctor doom|x[- ]men|stranger things|euphoria|gta|gta 6|oscar|oscars|grammy|grammys|emmy|netflix|hbo|disney|pixar|sequel|casting|cast|co[- ]star|on set|filming|director|blockbuster|box office|premiere|superhero|villain|cameo|franchise|trilogy|reunion|stunt|stunts)\b/i,
  ],
  money: [
    /\$\d/i,
    /\b(million|billion|salary|taxes|tax|spending|spent|broke|bankrupt|paycheck|loan|borrow|contract|paid|payday|net worth|money|rich|wealth|cheap|expensive|bought|luxury|rolls[- ]royce|ferrari|private jet|fine|fined|bet|gambl)\b/i,
  ],
  conflict: [
    /\b(calls? out|called out|roasts?|roasted|clashes?|fiery|beef|feud|fight|fighting|argues?|argument|heated|confront|sideline|blasts?|slams?|destroys?|fires? back|goes? off|rage|rages|hates?|hated|drama|scandal|exposed|exposes|diss|shuts? down|walks? out|banned|sued|lawsuit|crashes?|prank|ambush|awkward)\b/i,
  ],
  fanbase: [
    /\b(cowboys|lakers|celtics|yankees|eagles|chiefs|knicks|warriors|lebron|jordan|kobe|mahomes|brady|messi|ronaldo|taylor swift|drake|kendrick|beyonce|kanye|rihanna|swifties|fans|fanbase|overrated|underrated|goat|fraud|choke|choking|rigged|scripted|mvp|ring|championship|dynasty|rivalry|rival)\b/i,
  ],
  personal_reveal: [
    /\b(admits?|confess|confession|reveals?|opens? up|secret|regret|regrets|divorce|marriage|dating|wife|husband|kids|family|parents|baby mama|dms?|fame|almost died|near death|scared|cried|crying|truth about|real reason|why i left|why i quit|fired|arrested|cheated|tribute|emotional|fangirl)\b/i,
  ],
};

const TITLE_STOP_WORDS = new Set([
  "the",
  "why",
  "how",
  "what",
  "when",
  "where",
  "who",
  "this",
  "that",
  "these",
  "those",
  "with",
  "from",
  "about",
  "into",
  "over",
  "after",
  "before",
  "best",
  "full",
  "episode",
  "official",
  "show",
  "podcast",
  "interview",
  "live",
  "new",
  "top",
  "watch",
  "part",
  "season",
  "breaking",
  "news",
  "today",
  "tonight",
  "week",
  "year",
  "nfl",
  "nba",
  "mlb",
  "nhl",
  "ufc",
  "wwe",
  "mcu",
  "inside",
  "reacts",
  "talks",
  "explains",
  "reveals",
  "admits",
  "shares",
  "addresses",
  "happy",
  "holidays",
  "christmas",
]);

/**
 * Heuristic check for whether a title names a specific celebrity/guest (e.g. "Tom Cruise", "Florence Pugh", "Kevin Hart").
 */
export function titleHasNamedPerson(title: string): boolean {
  const matches = title.match(/\b[A-Z][a-z'’-]{2,}\s+[A-Z][a-z'’-]{2,}\b/g);
  if (!matches) return false;

  for (const pair of matches) {
    const [first, second] = pair.split(/\s+/);
    if (!first || !second) continue;
    if (!TITLE_STOP_WORDS.has(first.toLowerCase()) && !TITLE_STOP_WORDS.has(second.toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function detectClipThemes(title: string): ClipTheme[] {
  const matched: ClipTheme[] = [];
  for (const [theme, patterns] of Object.entries(THEME_PATTERNS) as Array<
    [ClipTheme, readonly RegExp[]]
  >) {
    if (patterns.some((rx) => rx.test(title))) {
      matched.push(theme);
    }
  }
  return matched;
}

export function isRecapOrInsiderUpdate(title: string): boolean {
  return SKIP_RECAP_OR_NEWS_PATTERNS.some((rx) => rx.test(title));
}

export function isGenericLongEpisode(
  title: string,
  durationSeconds: number | undefined,
  matchedThemes: readonly ClipTheme[],
  hasNamedPerson: boolean,
): boolean {
  const isOver20Min = durationSeconds !== undefined && durationSeconds > 20 * 60;
  const looksGenericTitle = GENERIC_LONG_EPISODE_PATTERNS.some((rx) => rx.test(title));

  // Skip generic compilations/throwbacks/marathons even if short
  if (looksGenericTitle && matchedThemes.length === 0) {
    return true;
  }

  // Skip generic titles with no named celebrity and no hype/money/conflict/reveal hook
  if (!hasNamedPerson && matchedThemes.length === 0) {
    return true;
  }

  // Skip full episodes > 20 min unless a specific moment hook is clearly present in the title
  if (isOver20Min && matchedThemes.length === 0) {
    return true;
  }

  return false;
}

/**
 * Applies the 7-day recency window, skip rules, and 5-factor hype + velocity ranking score:
 * 1. Recency (prefer <= 72h, hard cutoff 7 days)
 * 2. Named celebrity/guest + priority movie/celebrity press-tour channel
 * 3. Movie hype / money / conflict / fanbase / personal reveal hook
 * 4. Early traction (views per hour since publish) — strongly favors fast-climbing hyped videos
 * 5. Clip-ready upload length (strongly prefer 4-13 minute clip uploads)
 */
export function filterAndRankCandidates(
  videos: readonly VideoCandidate[],
  options: {
    maxVideoAgeHours: number;
    minDurationSeconds: number;
  },
): PreFilterReport {
  const nowMs = Date.now();
  const maxAgeHours = Math.min(options.maxVideoAgeHours, 168); // Hard 7-day cap

  let skippedTooOld = 0;
  let skippedRecapOrNews = 0;
  let skippedGenericOrLong = 0;
  const qualified: RankedVideoCandidate[] = [];

  for (const video of videos) {
    const ageHours = Math.max(0.25, (nowMs - video.publishedAt.getTime()) / (60 * 60 * 1000));
    if (ageHours > maxAgeHours + 0.1) {
      skippedTooOld++;
      continue;
    }

    if (
      video.durationSeconds !== undefined &&
      video.durationSeconds > 0 &&
      video.durationSeconds < options.minDurationSeconds
    ) {
      skippedGenericOrLong++;
      continue;
    }

    if (isRecapOrInsiderUpdate(video.title)) {
      skippedRecapOrNews++;
      continue;
    }

    const matchedThemes = detectClipThemes(video.title);
    const hasNamedPerson = titleHasNamedPerson(video.title);

    if (isGenericLongEpisode(video.title, video.durationSeconds, matchedThemes, hasNamedPerson)) {
      skippedGenericOrLong++;
      continue;
    }

    const handleKey = video.channelHandle.replace(/^@/, "").toLowerCase();
    const isPrioritySource = PRIORITY_CHANNELS.has(handleKey);

    // 1. Recency score (strongly prefer last 72h, especially last 24h)
    let recencyScore = 8;
    if (ageHours <= 24) {
      recencyScore = 30;
    } else if (ageHours <= 72) {
      recencyScore = 22;
    }

    // 2. Named celebrity + priority movie/celebrity source score
    const guestScore = (hasNamedPerson ? 18 : 0) + (isPrioritySource ? 12 : 0);

    // 3. High-hype theme hook score (movie hype gets extra lift alongside money/conflict/fanbase/reveal)
    const movieBonus = matchedThemes.includes("movie_hype") ? 8 : 0;
    const themeScore =
      (matchedThemes.length === 0 ? 0 : 18 + Math.min(2, matchedThemes.length - 1) * 6) +
      movieBonus;

    // 4. Early traction / velocity score (views per hour beats raw age-inflated totals)
    const viewsPerHour = video.views / Math.max(1, ageHours);
    const tractionScore = Math.min(36, Math.log10(viewsPerHour + 1) * 11);

    // 5. Clip-friendly length score (4 to 13 min clip uploads perform best)
    let lengthScore = 0;
    let isShortClipUpload = false;
    if (video.durationSeconds !== undefined && video.durationSeconds > 0) {
      if (video.durationSeconds >= 240 && video.durationSeconds <= 780) {
        lengthScore = 18;
        isShortClipUpload = true;
      } else if (video.durationSeconds > 780 && video.durationSeconds <= 1200) {
        lengthScore = 7;
      } else if (video.durationSeconds > 1200) {
        lengthScore = -10;
      }
    }

    const score = Number(
      (recencyScore + guestScore + themeScore + tractionScore + lengthScore).toFixed(2),
    );

    qualified.push({
      video,
      score,
      ageHours,
      viewsPerHour,
      matchedThemes,
      hasNamedPerson,
      isPrioritySource,
      isShortClipUpload,
    });
  }

  qualified.sort((a, b) => b.score - a.score);

  return {
    qualified,
    skippedTooOld,
    skippedRecapOrNews,
    skippedGenericOrLong,
  };
}
