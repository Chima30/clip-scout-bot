import type { AppConfig } from "./config.js";

export type SaturationLevel = "UNSATURATED" | "RISING" | "SATURATED";

export interface XRadarReport {
  query: string;
  saturation: SaturationLevel;
  recentPostCount: number;
  totalEngagement: number;
  topPostUrl: string | null;
  summary: string;
}

interface ApifyTweetItem {
  url?: string;
  twitterUrl?: string;
  text?: string;
  fullText?: string;
  likeCount?: number;
  retweetCount?: number;
  replyCount?: number;
  quoteCount?: number;
  createdAt?: string;
}

const APIFY_TIMEOUT_MS = 50_000;

/**
 * Builds a concise X search query from channel/video/clip metadata.
 * Keeps queries tight so Apify returns high-signal matches with minimal credit usage.
 */
export function buildXRadarQuery(
  channelName: string,
  videoTitle: string,
  momentTitle: string,
): string {
  const stopWords = new Set([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "about",
    "into",
    "over",
    "after",
    "before",
    "what",
    "when",
    "where",
    "which",
    "while",
    "your",
    "their",
    "they",
    "have",
    "just",
    "full",
    "episode",
    "podcast",
    "show",
    "official",
    "interview",
    "video",
  ]);

  const extractKeywords = (text: string, limit: number): string[] => {
    const tokens = text
      .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3 && !stopWords.has(t.toLowerCase()));

    const unique: string[] = [];
    const seen = new Set<string>();
    for (const token of tokens) {
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(token);
      }
      if (unique.length >= limit) break;
    }
    return unique;
  };

  const cleanChannel = channelName
    .replace(/\b(the|podcast|show|official|tv|live)\b/gi, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim();

  const titleTerms = extractKeywords(videoTitle, 3);
  const momentTerms = extractKeywords(momentTitle, 2);

  const combined = [...titleTerms, ...momentTerms];
  if (combined.length < 2 && cleanChannel) {
    combined.unshift(cleanChannel);
  }

  return combined.slice(0, 4).join(" ").trim();
}

/**
 * Optional modular X Radar using Apify's free tier ($5/mo credit, no credit card).
 * Automatically no-ops and returns null when APIFY_TOKEN is not configured.
 */
export async function checkTopicSaturationOnX(
  config: AppConfig,
  query: string,
): Promise<XRadarReport | null> {
  if (!config.apifyToken || !query.trim()) {
    return null;
  }

  // Apify REST API v2 expects "username~actor-name" in the path
  const actorPath = config.apifyXActorId.replace("/", "~");
  const endpoint =
    `https://api.apify.com/v2/acts/${encodeURIComponent(actorPath)}` +
    `/run-sync-get-dataset-items?token=${encodeURIComponent(config.apifyToken)}` +
    `&timeout=45&memory=256`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), APIFY_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        searchTerms: [query],
        maxItems: 20,
        sort: "Latest",
        tweetLanguage: "en",
      }),
    });

    if (!response.ok) {
      const bodyPreview = (await response.text()).slice(0, 200);
      console.warn(
        `[xRadar] Apify returned HTTP ${response.status} for query "${query}": ${bodyPreview}`,
      );
      return null;
    }

    const items = (await response.json()) as unknown;
    if (!Array.isArray(items)) {
      return null;
    }

    const tweets = items as ApifyTweetItem[];
    const last24hMs = Date.now() - 24 * 60 * 60 * 1000;

    let recentPostCount = 0;
    let totalEngagement = 0;
    let topPostUrl: string | null = null;
    let topEngagement = -1;

    for (const tweet of tweets) {
      const createdAtMs = tweet.createdAt ? Date.parse(tweet.createdAt) : Number.NaN;
      const isRecent = Number.isNaN(createdAtMs) || createdAtMs >= last24hMs;
      if (!isRecent) continue;

      recentPostCount++;
      const engagement =
        (Number(tweet.likeCount) || 0) +
        (Number(tweet.retweetCount) || 0) +
        (Number(tweet.replyCount) || 0) +
        (Number(tweet.quoteCount) || 0);

      totalEngagement += engagement;

      const candidateUrl = tweet.url ?? tweet.twitterUrl ?? null;
      if (engagement > topEngagement && candidateUrl) {
        topEngagement = engagement;
        topPostUrl = candidateUrl;
      }
    }

    let saturation: SaturationLevel;
    let summary: string;

    if (recentPostCount >= config.xRadarSaturationThreshold || totalEngagement >= 25_000) {
      saturation = "SATURATED";
      summary = `Already trending on X (${recentPostCount} recent posts, ${totalEngagement.toLocaleString("en-US")} engagements) — use a fresh angle or skip.`;
    } else if (recentPostCount >= 4 || totalEngagement >= 1_500) {
      saturation = "RISING";
      summary = `Early momentum on X (${recentPostCount} recent posts, ${totalEngagement.toLocaleString("en-US")} engagements) — good wave to ride now.`;
    } else {
      saturation = "UNSATURATED";
      summary = `Wide open on X (${recentPostCount} recent posts) — strong first-mover advantage.`;
    }

    return {
      query,
      saturation,
      recentPostCount,
      totalEngagement,
      topPostUrl,
      summary,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[xRadar] Skipping X check for "${query}" (${msg})`);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
