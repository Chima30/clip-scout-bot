import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WATCHLIST_HANDLES } from "./watchlist.js";

export interface ResolvedChannel {
  handle: string;
  channelId: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CHANNELS_OUTPUT_PATH = path.join(PROJECT_ROOT, "channels.json");

const REQUEST_DELAY_MS = 300;
const FETCH_TIMEOUT_MS = 15_000;

const CHANNEL_ID_PATTERNS: readonly RegExp[] = [
  /"externalId":"(UC[\w-]+)"/,
  /<meta\s+itemprop="identifier"\s+content="(UC[\w-]+)"/i,
  /<link\s+rel="canonical"\s+href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]+)"/i,
  /"channelId":"(UC[\w-]+)"/,
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHandle(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function extractChannelId(html: string): string | null {
  for (const pattern of CHANNEL_ID_PATTERNS) {
    const match = html.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

async function resolveHandle(handle: string): Promise<string | null> {
  const normalized = normalizeHandle(handle);
  const url = `https://www.youtube.com/${normalized}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
        // Bypass EU consent wall on cloud/regional IPs
        Cookie: "CONSENT=YES+cb.20210328-17-p0.en+FX+478",
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const html = await response.text();
    return extractChannelId(html);
  } finally {
    clearTimeout(timeout);
  }
}

async function loadExistingChannels(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!existsSync(CHANNELS_OUTPUT_PATH)) {
    return map;
  }

  try {
    const raw = await readFile(CHANNELS_OUTPUT_PATH, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as ResolvedChannel).handle === "string" &&
          typeof (entry as ResolvedChannel).channelId === "string" &&
          (entry as ResolvedChannel).channelId.startsWith("UC")
        ) {
          map.set(
            normalizeHandle((entry as ResolvedChannel).handle).toLowerCase(),
            (entry as ResolvedChannel).channelId,
          );
        }
      }
    }
  } catch {
    // Ignore malformed existing file and re-resolve cleanly
  }

  return map;
}

async function main(): Promise<void> {
  const forceRefresh = process.argv.includes("--fresh");
  const existing = forceRefresh ? new Map<string, string>() : await loadExistingChannels();

  const resolved: ResolvedChannel[] = [];
  const failed: { handle: string; reason: string }[] = [];

  console.log(
    `[resolve] Resolving ${WATCHLIST_HANDLES.length} YouTube handles -> channels.json` +
      (forceRefresh ? " (fresh mode)" : ` (${existing.size} cached)`),
  );

  for (let i = 0; i < WATCHLIST_HANDLES.length; i++) {
    const handle = normalizeHandle(WATCHLIST_HANDLES[i]!);
    const cacheKey = handle.toLowerCase();
    const cachedId = existing.get(cacheKey);

    if (cachedId) {
      resolved.push({ handle, channelId: cachedId });
      console.log(
        `[${String(i + 1).padStart(3, " ")}/${WATCHLIST_HANDLES.length}] CACHED  ${handle} -> ${cachedId}`,
      );
      continue;
    }

    try {
      const channelId = await resolveHandle(handle);
      if (channelId) {
        resolved.push({ handle, channelId });
        console.log(
          `[${String(i + 1).padStart(3, " ")}/${WATCHLIST_HANDLES.length}] OK      ${handle} -> ${channelId}`,
        );
      } else {
        failed.push({ handle, reason: 'No "externalId":"UC..." found in HTML' });
        console.warn(
          `[${String(i + 1).padStart(3, " ")}/${WATCHLIST_HANDLES.length}] MISS    ${handle} -> channel ID not found`,
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failed.push({ handle, reason });
      console.warn(
        `[${String(i + 1).padStart(3, " ")}/${WATCHLIST_HANDLES.length}] ERROR   ${handle} -> ${reason}`,
      );
    }

    if (i < WATCHLIST_HANDLES.length - 1) {
      await sleep(REQUEST_DELAY_MS);
    }
  }

  // Deduplicate by channelId while preserving watchlist order
  const seenIds = new Set<string>();
  const uniqueResolved = resolved.filter((ch) => {
    if (seenIds.has(ch.channelId)) return false;
    seenIds.add(ch.channelId);
    return true;
  });

  await writeFile(CHANNELS_OUTPUT_PATH, `${JSON.stringify(uniqueResolved, null, 2)}\n`, "utf-8");

  console.log("\n--- Resolution Summary ---");
  console.log(`Resolved: ${uniqueResolved.length}/${WATCHLIST_HANDLES.length}`);
  console.log(`Saved to: ${CHANNELS_OUTPUT_PATH}`);

  if (failed.length > 0) {
    console.warn(`Failed (${failed.length}):`);
    for (const item of failed) {
      console.warn(`  - ${item.handle}: ${item.reason}`);
    }
    console.warn("Tip: Re-run `npm run resolve` to retry only the missing handles.");
  }
}

main().catch((error) => {
  console.error("[resolve] Fatal error:", error);
  process.exit(1);
});
