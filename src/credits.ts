import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "./config.js";

const CREDIT_STATE_PATH = path.join(PROJECT_ROOT, ".credit-state.json");

/**
 * Confirmed X (Twitter) handles for channels in our watchlist.
 * Only include verified/confirmed handles here — never guess handles.
 * Keys are lowercase YouTube @handles (without leading "@").
 */
export const SAVED_SHOW_X_HANDLES: Readonly<Record<string, string>> = {
  // Late Night & TV Talk Shows
  fallontonight: "FallonTonight",
  jimmykimmellive: "JimmyKimmelLive",
  colbertlateshow: "colbertlateshow",
  latenightseth: "LateNightSeth",
  thegrahamnortonshow: "TheGNShow",
  kellyclarksonshow: "KellyClarksonTV",
  thedrewbarrymoreshow: "DrewBarrymoreTV",
  thedailyshow: "TheDailyShow",
  lastweektonight: "LastWeekTonight",
  teamcoco: "TeamCoco",
  theview: "TheView",

  // Celebrity Press Tours, Film & Pop Culture
  firstwefeast: "firstwefeast",
  colliderinterviews: "Collider",
  joshhorowitz: "joshuahorowitz",
  vanityfair: "VanityFair",
  gq: "GQMagazine",
  wired: "WIRED",
  buzzfeedceleb: "BuzzFeedCeleb",
  variety: "Variety",
  thr: "THR",
  entertainmenttonight: "etnow",
  accesshollywood: "accesshollywood",
  ladbibleentertainment: "ladbible",
  ladbible: "ladbible",
  joe_co_uk: "JOE_co_uk",
  fandango: "Fandango",
  rottentomatoes: "RottenTomatoes",
  officialgrahamnorton: "TheGNShow",
  complex: "Complex",
  vogue: "voguemagazine",
  elle: "ELLEmagazine",
  esquire: "esquire",
  architecturaldigest: "ArchDigest",
  imdb: "IMDb",
  mtv: "MTV",
  etonline: "etnow",

  // Mega Podcasts & Long-Form Interviews
  joerogan: "joerogan",
  thediaryofaceo: "StevenBartlett",
  lexfridman: "lexfridman",
  hubermanlab: "hubermanlab",
  shawnryanshow: "ShawnRyanShow",
  chriswillx: "ChrisWillx",
  jayshettypodcast: "JayShetty",
  lewishowes: "LewisHowes",
  oprah: "Oprah",
  smartless: "SmartLess",
  callherdaddy: "callherdaddy",
  themelrobbinspodcast: "melrobbins",
  richroll: "richroll",
  timferriss: "tferriss",
  startalk: "StarTalkRadio",
  alexoconnor: "CosmicSkeptic",

  // Comedy, Banter & Viral Culture
  theovon: "TheoVon",
  killtony: "KILLTONY",
  badfriends: "BadFriendsPod",
  flagrant: "Flagrant2",
  impaulsive: "impaulsive",
  fullsendpodcast: "fullsendpodcast",
  ymhstudios: "YMHStudios",
  goodmythicalmorning: "Mythical",
  trashtaste: "TrashTastePod",
  h3podcast: "theh3podcast",

  // Business, Money, Tech & Debate
  theramseyshow: "RamseyShow",
  pbdpodcast: "PBDsPodcast",
  allin: "theallinpod",
  myfirstmillionpod: "MyFirstMilPod",
  ycombinator: "ycombinator",
  a16z: "a16z",
  colinandsamir: "ColinandSamir",
  dwarkeshpatel: "dwarkesh_sp",
  acquiredfm: "AcquiredFM",
  piersmorganuncensored: "PiersUncensored",
  jubilee: "jubileemedia",
  tuckercarlson: "TuckerCarlson",
  theweeklyshowwithjonstewart: "WeeklyShowPod",

  // Sports & Athlete Interviews
  clubshayshay: "ClubShayShay",
  newheightshow: "newheightshow",
  pardonmytakepodcast: "PardonMyTake",
  theboardroom: "boardroom",
  thepivot: "thepivot",
  club520podcast: "Club520Podcast",
  podcastp: "PodcastPShow",
  gilsarena: "GilsArenaShow",
  allthesmokeproductions: "allthesmokeprod",
  patmcafeeshow: "PatMcAfeeShow",
  theoverlap: "WeAreTheOverlap",
  camnewton: "CameronNewton",

  // Music, Hip-Hop & Deep Stories
  breakfastclubpower1051fm: "breakfastclubam",
  drinkchamps: "DrinkChamps",
  thejoebuddentv: "JoeBuddenPod",
  milliondollazworthofgame: "mworthofgame",
  djvlad: "djvlad",
  nojumper: "nojumper",
  applemusic: "AppleMusic",
  genius: "Genius",
  juliandorey: "JulianDoreyPod",
  dannyjones: "dannyjones",
};

const RESERVED_X_PATHS = new Set([
  "home",
  "explore",
  "notifications",
  "messages",
  "i",
  "intent",
  "share",
  "search",
  "hashtag",
  "settings",
  "compose",
  "login",
  "signup",
  "tos",
  "privacy",
  "status",
]);

interface CreditState {
  lastFormatIndex: number;
}

const TWO_PARTY_TEMPLATES: readonly ((show: string, guest: string) => string)[] = [
  // Format A
  (show, guest) => `thr ${show}\n\nnd ${guest}`,
  // Format B
  (show, guest) => `via ${show} x ${guest}`,
  // Format C
  (show, guest) => `clip via ${show}\nw/ ${guest}`,
  // Format D
  (show, guest) => `from ${show}\nft ${guest}`,
  // Format E
  (show, guest) => `cr ${show} & ${guest}`,
];

const SINGLE_PARTY_TEMPLATES: readonly ((show: string) => string)[] = [
  (show) => `thr ${show}`,
  (show) => `via ${show}`,
  (show) => `clip via ${show}`,
  (show) => `from ${show}`,
  (show) => `cr ${show}`,
];

function stripEmojis(text: string): string {
  return text.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "");
}

function readLastFormatIndex(): number {
  try {
    if (!existsSync(CREDIT_STATE_PATH)) return -1;
    const parsed = JSON.parse(readFileSync(CREDIT_STATE_PATH, "utf-8")) as Partial<CreditState>;
    return typeof parsed.lastFormatIndex === "number" ? parsed.lastFormatIndex : -1;
  } catch {
    return -1;
  }
}

function writeLastFormatIndex(index: number): void {
  try {
    writeFileSync(CREDIT_STATE_PATH, `${JSON.stringify({ lastFormatIndex: index })}\n`, "utf-8");
  } catch {
    // Non-fatal in read-only environments
  }
}

/**
 * Picks a random template index [0..4] guaranteed not to equal the previous index.
 */
export function pickNextCreditFormatIndex(previousIndex?: number): number {
  const prev = previousIndex ?? readLastFormatIndex();
  const candidates = [0, 1, 2, 3, 4].filter((idx) => idx !== prev);
  const chosen = candidates[Math.floor(Math.random() * candidates.length)] ?? 0;
  writeLastFormatIndex(chosen);
  return chosen;
}

/**
 * Enforces Rule 1 on main post captions:
 * NEVER allow source credits, @mentions, YouTube links, URLs, or hashtags in the main post.
 */
export function sanitizeMainPostCaption(caption: string): string {
  return caption
    // Remove URLs (YouTube or any other links)
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\b(?:www\.)?(?:youtube\.com|youtu\.be)\/\S+/gi, "")
    // Remove @mentions
    .replace(/(^|[\s([{"'])@[A-Za-z0-9_]{1,30}\b/g, "$1")
    // Remove hashtags
    .replace(/(^|\s)#[A-Za-z0-9_]+/g, "")
    // Remove standalone credit lines if AI added one
    .replace(
      /^\s*(?:credit|credits|source|via|clip via|ft\.?|feat\.?|cr)\s*[:\-].*$/gim,
      "",
    )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Extracts ONLY confirmed X/Twitter handles explicitly linked in a YouTube description.
 */
export function extractConfirmedXHandlesFromDescription(description: string): string[] {
  if (!description) return [];

  const handles: string[] = [];
  const seen = new Set<string>();

  const addHandle = (raw: string): void => {
    const clean = raw.replace(/^@/, "").trim();
    if (!/^[A-Za-z0-9_]{1,15}$/.test(clean)) return;
    const lower = clean.toLowerCase();
    if (RESERVED_X_PATHS.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    handles.push(clean);
  };

  // 1. Explicit X / Twitter profile URLs in description
  const urlRegex = /https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})(?:[/?#\s]|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(description)) !== null) {
    if (match[1]) addHandle(match[1]);
  }

  // 2. Lines explicitly mentioning X / Twitter followed by @handle
  const lineRegex = /(?:^|\n)[^\n]*(?:\btwitter\b|\bx\s*:|\bon x\b)[^\n]*?@([A-Za-z0-9_]{1,15})\b/gi;
  while ((match = lineRegex.exec(description)) !== null) {
    if (match[1]) addHandle(match[1]);
  }

  return handles;
}

export function getSavedShowXHandle(channelHandle: string): string | null {
  const key = channelHandle.replace(/^@/, "").trim().toLowerCase();
  return SAVED_SHOW_X_HANDLES[key] ?? null;
}

/**
 * Matches a guest's plain name against confirmed handles extracted from the video description.
 * Never invents or guesses a handle — returns null if no confirmed match is found.
 */
export function matchConfirmedGuestHandle(
  guestName: string | null | undefined,
  confirmedDescriptionHandles: readonly string[],
  showHandle: string | null,
): string | null {
  if (!guestName || confirmedDescriptionHandles.length === 0) return null;

  const showLower = showHandle?.replace(/^@/, "").toLowerCase() ?? "";
  const nameTokens = guestName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3);

  if (nameTokens.length === 0) return null;

  for (const rawHandle of confirmedDescriptionHandles) {
    const lower = rawHandle.toLowerCase();
    if (lower === showLower) continue;

    // Require a clear token match (full name substring or last name / first+last fragment)
    const compactName = nameTokens.join("");
    const matchesCompact = lower.includes(compactName) || compactName.includes(lower);
    const matchingTokens = nameTokens.filter((token) => lower.includes(token));

    if (matchesCompact || matchingTokens.length >= Math.min(2, nameTokens.length)) {
      return rawHandle;
    }
  }

  return null;
}

/**
 * Enforces Rule 5: strictly all lowercase, no hashtags, no URLs, no emojis, no extra commentary.
 */
export function normalizeReplyCredit(raw: string): string {
  return stripEmojis(raw)
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/(^|\s)#[A-Za-z0-9_]+/g, "")
    .toLowerCase()
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface CreditBuildInput {
  channelHandle: string;
  channelName: string;
  videoDescription?: string;
  guestName?: string | null;
  confirmedGuestHandle?: string | null;
  isSingleSpeaker?: boolean;
  previousFormatIndex?: number;
}

export interface CreditBuildResult {
  replyText: string;
  formatIndex: number;
}

/**
 * Builds a casual, rotated, strictly lowercase first-reply credit following Rules 3, 4, and 5.
 * Never guesses @handles: uses only confirmed handles from SAVED_SHOW_X_HANDLES or the video description,
 * falling back cleanly to plain guest names or a single-line show credit.
 */
export function buildRotatedReplyCredit(input: CreditBuildInput): CreditBuildResult {
  const descriptionHandles = extractConfirmedXHandlesFromDescription(input.videoDescription ?? "");
  const savedShow = getSavedShowXHandle(input.channelHandle);

  // Confirm show handle from saved list (or fallback to plain channel name — never guess!)
  const showHandle = savedShow ? `@${savedShow}` : null;
  const showCredit = showHandle ?? input.channelName.trim();

  const cleanGuestName = input.guestName?.trim() ?? "";
  let guestCredit: string | null = null;

  if (!input.isSingleSpeaker) {
    if (input.confirmedGuestHandle?.trim()) {
      const h = input.confirmedGuestHandle.trim().replace(/^@/, "");
      guestCredit = /^[A-Za-z0-9_]{1,15}$/.test(h) ? `@${h}` : null;
    } else if (cleanGuestName) {
      const matched = matchConfirmedGuestHandle(cleanGuestName, descriptionHandles, savedShow);
      guestCredit = matched ? `@${matched}` : cleanGuestName;
    }
  }

  // Avoid duplicate credit if guest matches the show itself (e.g. solo host podcast)
  if (
    guestCredit &&
    guestCredit.replace(/^@/, "").toLowerCase() === showCredit.replace(/^@/, "").toLowerCase()
  ) {
    guestCredit = null;
  }

  const formatIndex = pickNextCreditFormatIndex(input.previousFormatIndex);

  const rawText = guestCredit
    ? TWO_PARTY_TEMPLATES[formatIndex]!(showCredit, guestCredit)
    : SINGLE_PARTY_TEMPLATES[formatIndex]!(showCredit);

  return {
    replyText: normalizeReplyCredit(rawText),
    formatIndex,
  };
}
