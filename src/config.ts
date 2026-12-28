import "dotenv/config";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ResolvedChannel {
  handle: string;
  channelId: string;
}

export interface AppConfig {
  projectRoot: string;
  channelsFilePath: string;
  localDbFilePath: string;
  clipsDir: string;

  // API credentials (all $0 free tiers)
  geminiApiKey: string;
  geminiModel: string;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  supabaseUrl: string | null;
  supabaseKey: string | null;
  apifyToken: string | null;
  apifyXActorId: string;
  monidApiKey: string | null;

  // X (Twitter) Free-Tier Posting (OAuth 1.0a)
  xApiKey: string | null;
  xApiSecret: string | null;
  xAccessToken: string | null;
  xAccessSecret: string | null;

  // Crisp 1080p Clipper settings
  ytDlpCookiesBrowser: string | null;
  ytDlpCookiesFile: string | null;
  maxClipDurationSeconds: number;

  // Scout filtering & free-tier rate-limit controls
  minViews: number;
  maxVideoAgeHours: number;
  minVideoDurationSeconds: number;
  maxVideosPerRun: number;
  minViralScore: number;
  rssConcurrency: number;
  geminiDelayMs: number;

  // X Radar defaults
  xRadarKeywords: readonly string[];
  xRadarSaturationThreshold: number;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, "..");

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function optionalEnv(name: string): string | null {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : null;
}

export function loadConfig(): AppConfig {
  const geminiApiKey = optionalEnv("GEMINI_API_KEY") ?? "";
  const supabaseUrl = optionalEnv("SUPABASE_URL");
  const supabaseKey =
    optionalEnv("SUPABASE_KEY") ??
    optionalEnv("SUPABASE_SERVICE_ROLE_KEY") ??
    optionalEnv("SUPABASE_ANON_KEY");

  const customKeywords = optionalEnv("X_RADAR_KEYWORDS")
    ?.split(",")
    .map((k) => k.trim())
    .filter(Boolean);

  return {
    projectRoot: PROJECT_ROOT,
    channelsFilePath: path.join(PROJECT_ROOT, "channels.json"),
    localDbFilePath: path.join(PROJECT_ROOT, "processed.json"),
    clipsDir: path.join(PROJECT_ROOT, "clips"),

    geminiApiKey,
    geminiModel: optionalEnv("GEMINI_MODEL") ?? "gemini-3.5-flash-lite",
    telegramBotToken: optionalEnv("TELEGRAM_BOT_TOKEN"),
    telegramChatId: optionalEnv("TELEGRAM_CHAT_ID"),
    supabaseUrl,
    supabaseKey,
    apifyToken: optionalEnv("APIFY_TOKEN"),
    apifyXActorId: optionalEnv("APIFY_X_ACTOR_ID") ?? "apidojo/tweet-scraper",
    monidApiKey: optionalEnv("MONID_API_KEY"),

    xApiKey: optionalEnv("X_API_KEY"),
    xApiSecret: optionalEnv("X_API_SECRET"),
    xAccessToken: optionalEnv("X_ACCESS_TOKEN"),
    xAccessSecret: optionalEnv("X_ACCESS_SECRET"),

    ytDlpCookiesBrowser: optionalEnv("YT_DLP_COOKIES_BROWSER"),
    ytDlpCookiesFile: optionalEnv("YT_DLP_COOKIES_FILE"),
    maxClipDurationSeconds: parsePositiveInt(process.env["MAX_CLIP_DURATION_SECONDS"], 140),

    minViews: parseNonNegativeInt(process.env["MIN_VIEWS"], 35_000),
    maxVideoAgeHours: parsePositiveInt(process.env["MAX_VIDEO_AGE_HOURS"], 168),
    minVideoDurationSeconds: parsePositiveInt(process.env["MIN_VIDEO_DURATION_SECONDS"], 180),
    maxVideosPerRun: parsePositiveInt(process.env["MAX_VIDEOS_PER_RUN"], 10),
    minViralScore: parsePositiveInt(process.env["MIN_VIRAL_SCORE"], 8),
    rssConcurrency: parsePositiveInt(process.env["RSS_CONCURRENCY"], 3),
    geminiDelayMs: parseNonNegativeInt(process.env["GEMINI_DELAY_MS"], 4_500),

    xRadarKeywords: customKeywords?.length
      ? customKeywords
      : ["podcast", "interview", "debate", "confession", "clip"],
    xRadarSaturationThreshold: parsePositiveInt(process.env["X_RADAR_SATURATION_THRESHOLD"], 15),
  };
}

export async function loadChannels(channelsFilePath: string): Promise<ResolvedChannel[]> {
  if (!existsSync(channelsFilePath)) {
    throw new Error(
      `channels.json not found at ${channelsFilePath}.\n` +
        `Run "npm run resolve" once to resolve the 100 YouTube @handles into channel IDs.`,
    );
  }

  const raw = await readFile(channelsFilePath, "utf-8");
  const parsed = JSON.parse(raw) as unknown;

  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid channels.json format: expected an array of { handle, channelId }.`);
  }

  const valid = parsed.filter(
    (item): item is ResolvedChannel =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ResolvedChannel).handle === "string" &&
      typeof (item as ResolvedChannel).channelId === "string" &&
      (item as ResolvedChannel).channelId.startsWith("UC"),
  );

  if (valid.length === 0) {
    throw new Error(
      `channels.json contains 0 valid channel IDs. Re-run "npm run resolve" to populate it.`,
    );
  }

  return valid;
}
