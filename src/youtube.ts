import { XMLParser } from "fast-xml-parser";
import { YoutubeTranscript } from "youtube-transcript";
import type { ResolvedChannel } from "./config.js";
import { fetchTranscriptViaMonid } from "./monid.js";

export interface VideoCandidate {
  videoId: string;
  channelId: string;
  channelHandle: string;
  channelName: string;
  title: string;
  publishedAt: Date;
  publishedAtExact: boolean;
  publishedLabel?: string;
  views: number;
  durationSeconds?: number;
  url: string;
  isShortUrl: boolean;
}

export type TranscriptFetchResult =
  | {
      status: "ok";
      formattedTranscript: string;
      estimatedDurationSeconds: number;
      segmentCount: number;
      description: string;
    }
  | {
      status: "too_short";
      estimatedDurationSeconds: number;
      reason: string;
    }
  | {
      status: "no_transcript";
      reason: string;
    }
  | {
      status: "rate_limited";
      reason: string;
    };

interface RawFeedLink {
  "@_rel"?: string;
  "@_href"?: string;
}

interface RawFeedEntry {
  "yt:videoId"?: string;
  "yt:channelId"?: string;
  title?: string;
  published?: string;
  link?: RawFeedLink | RawFeedLink[];
  author?: { name?: string };
  "media:group"?: {
    "media:community"?: {
      "media:statistics"?: {
        "@_views"?: string | number;
      };
    };
  };
}

interface RawAtomFeed {
  feed?: {
    title?: string;
    entry?: RawFeedEntry | RawFeedEntry[];
  };
}

const RSS_FETCH_TIMEOUT_MS = 12_000;
const INNERTUBE_TIMEOUT_MS = 12_000;
const MAX_TRANSCRIPT_CHARS = 220_000;

interface TranscriptSegment {
  startSeconds: number;
  durationSeconds: number;
  text: string;
}

interface InnertubeCaptionTrack {
  baseUrl?: string;
  languageCode?: string;
  kind?: string;
}

interface InnertubePlayerResponse {
  playabilityStatus?: {
    status?: string;
    reason?: string;
  };
  videoDetails?: {
    lengthSeconds?: string;
    shortDescription?: string;
  };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: InnertubeCaptionTrack[];
    };
  };
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  trimValues: true,
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCharCode(Number(dec)))
    .replace(/\s+/g, " ")
    .trim();
}

export function formatTimestampMMSS(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function parseDurationTextToSeconds(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const parts = text
    .trim()
    .split(":")
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  if (parts.length === 2) {
    return parts[0]! * 60 + parts[1]!;
  }
  if (parts.length === 3) {
    return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  }
  return undefined;
}

function parseCompactViewCount(text: string): number {
  const cleaned = text.replace(/,/g, "").trim();
  const match = cleaned.match(/([\d.]+)\s*([KMB])?\b/i);
  if (!match?.[1]) return 0;

  const base = Number.parseFloat(match[1]);
  if (!Number.isFinite(base)) return 0;

  const suffix = match[2]?.toUpperCase();
  if (suffix === "K") return Math.round(base * 1_000);
  if (suffix === "M") return Math.round(base * 1_000_000);
  if (suffix === "B") return Math.round(base * 1_000_000_000);
  return Math.round(base);
}

function parseRelativePublishedDate(text: string, nowMs: number): Date | null {
  const lower = text.toLowerCase().trim();
  if (!lower) return null;
  if (lower.includes("just now") || lower.includes("second")) {
    return new Date(nowMs);
  }

  const match = lower.match(/(\d+)\s*(minute|hour|day|week|month|year)s?\s*ago/);
  if (!match?.[1] || !match[2]) return null;

  const amount = Number.parseInt(match[1], 10);
  if (!Number.isFinite(amount)) return null;

  const unit = match[2];
  const unitMs: Record<string, number> = {
    minute: 60 * 1_000,
    hour: 60 * 60 * 1_000,
    day: 24 * 60 * 60 * 1_000,
    week: 7 * 24 * 60 * 60 * 1_000,
    month: 30 * 24 * 60 * 60 * 1_000,
    year: 365 * 24 * 60 * 60 * 1_000,
  };

  const offsetMs = amount * (unitMs[unit] ?? 0);
  return new Date(nowMs - offsetMs);
}

interface InnertubeBrowseResponse {
  metadata?: {
    channelMetadataRenderer?: {
      title?: string;
    };
  };
  contents?: {
    twoColumnBrowseResultsRenderer?: {
      tabs?: Array<{
        tabRenderer?: {
          title?: string;
          selected?: boolean;
          content?: {
            richGridRenderer?: {
              contents?: Array<{
                richItemRenderer?: {
                  content?: {
                    videoRenderer?: {
                      videoId?: string;
                      title?: { runs?: Array<{ text?: string }>; simpleText?: string };
                      viewCountText?: { simpleText?: string; runs?: Array<{ text?: string }> };
                      publishedTimeText?: { simpleText?: string };
                      lengthText?: { simpleText?: string };
                    };
                    lockupViewModel?: {
                      contentId?: string;
                      contentImage?: {
                        thumbnailViewModel?: {
                          overlays?: Array<{
                            thumbnailBottomOverlayViewModel?: {
                              badges?: Array<{
                                thumbnailBadgeViewModel?: {
                                  text?: string;
                                };
                              }>;
                            };
                          }>;
                        };
                      };
                      metadata?: {
                        lockupMetadataViewModel?: {
                          title?: { content?: string };
                          metadata?: {
                            contentMetadataViewModel?: {
                              metadataRows?: Array<{
                                metadataParts?: Array<{
                                  text?: { content?: string };
                                }>;
                              }>;
                            };
                          };
                        };
                      };
                    };
                  };
                };
              }>;
            };
          };
        };
      }>;
    };
  };
}

/**
 * Fallback channel video discovery via YouTube's Innertube `browse` API (Videos tab).
 * Used automatically whenever YouTube's `/feeds/videos.xml` RSS endpoint returns HTTP 503.
 */
async function fetchChannelVideosViaInnertube(
  channel: ResolvedChannel,
  cutoffTimeMs: number,
): Promise<VideoCandidate[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RSS_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20250101.00.00",
            hl: "en",
            gl: "US",
          },
        },
        browseId: channel.channelId,
        // "Videos" tab param (already excludes Shorts)
        params: "EgZ2aWRlb3PyBgQKAjoA",
      }),
    });

    if (!response.ok) {
      throw new Error(`Innertube browse HTTP ${response.status}`);
    }

    const data = (await response.json()) as InnertubeBrowseResponse;
    const channelName =
      data.metadata?.channelMetadataRenderer?.title?.trim() || channel.handle;

    const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs ?? [];
    const videosTab =
      tabs.find((t) => t.tabRenderer?.selected) ??
      tabs.find((t) => t.tabRenderer?.title === "Videos");
    const items = videosTab?.tabRenderer?.content?.richGridRenderer?.contents ?? [];

    const nowMs = Date.now();
    const videos: VideoCandidate[] = [];

    for (const item of items) {
      const content = item.richItemRenderer?.content;
      if (!content) continue;

      let videoId: string | undefined;
      let title: string | undefined;
      let viewsText = "";
      let publishedText = "";
      let durationText: string | undefined;

      if (content.lockupViewModel) {
        const vm = content.lockupViewModel;
        videoId = vm.contentId?.trim();
        const meta = vm.metadata?.lockupMetadataViewModel;
        title = meta?.title?.content?.trim();

        const overlays = vm.contentImage?.thumbnailViewModel?.overlays ?? [];
        for (const overlay of overlays) {
          const badges = overlay.thumbnailBottomOverlayViewModel?.badges ?? [];
          for (const badge of badges) {
            const candidateDur = badge.thumbnailBadgeViewModel?.text?.trim();
            if (candidateDur && /^\d+:\d{2}(?::\d{2})?$/.test(candidateDur)) {
              durationText = candidateDur;
              break;
            }
          }
          if (durationText) break;
        }

        const parts =
          meta?.metadata?.contentMetadataViewModel?.metadataRows?.flatMap(
            (r) => r.metadataParts ?? [],
          ) ?? [];
        for (const part of parts) {
          const text = part.text?.content?.trim() ?? "";
          if (!text) continue;
          if (/views?\b/i.test(text) && !viewsText) {
            viewsText = text;
          } else if (/(ago|just now)/i.test(text) && !publishedText) {
            publishedText = text;
          }
        }
      } else if (content.videoRenderer) {
        const vr = content.videoRenderer;
        videoId = vr.videoId?.trim();
        title = (vr.title?.simpleText ?? vr.title?.runs?.map((r) => r.text ?? "").join(""))?.trim();
        viewsText =
          vr.viewCountText?.simpleText ??
          vr.viewCountText?.runs?.map((r) => r.text ?? "").join("") ??
          "";
        publishedText = vr.publishedTimeText?.simpleText ?? "";
        durationText = vr.lengthText?.simpleText?.trim();
      }

      if (!videoId || !title || !publishedText) continue;

      const publishedAt = parseRelativePublishedDate(publishedText, nowMs);
      // Allow a 60s margin so exact boundary dates aren't missed by a millisecond
      if (!publishedAt || publishedAt.getTime() < cutoffTimeMs - 60_000) {
        continue;
      }

      videos.push({
        videoId,
        channelId: channel.channelId,
        channelHandle: channel.handle,
        channelName,
        title: decodeHtmlEntities(title),
        publishedAt,
        publishedAtExact: false,
        publishedLabel: publishedText,
        views: parseCompactViewCount(viewsText),
        durationSeconds: parseDurationTextToSeconds(durationText),
        url: `https://www.youtube.com/watch?v=${videoId}`,
        isShortUrl: false,
      });
    }

    return videos;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchChannelRss(
  channel: ResolvedChannel,
  cutoffTimeMs: number,
  skipRss: boolean,
): Promise<{ videos: VideoCandidate[]; usedFallback: boolean; rssWas503: boolean }> {
  if (skipRss) {
    const videos = await fetchChannelVideosViaInnertube(channel, cutoffTimeMs);
    return { videos, usedFallback: true, rssWas503: false };
  }

  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channel.channelId)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RSS_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(rssUrl, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      },
    });

    if (response.status === 503 || response.status === 429) {
      clearTimeout(timeout);
      const videos = await fetchChannelVideosViaInnertube(channel, cutoffTimeMs);
      return { videos, usedFallback: true, rssWas503: true };
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const xml = await response.text();
    const parsed = xmlParser.parse(xml) as RawAtomFeed;
    const feed = parsed.feed;
    if (!feed?.entry) return { videos: [], usedFallback: false, rssWas503: false };

    const entries = Array.isArray(feed.entry) ? feed.entry : [feed.entry];
    const videos: VideoCandidate[] = [];

    for (const entry of entries) {
      const videoId = entry["yt:videoId"]?.trim();
      const title = entry.title?.trim();
      const publishedRaw = entry.published?.trim();
      if (!videoId || !title || !publishedRaw) continue;

      const publishedAt = new Date(publishedRaw);
      if (Number.isNaN(publishedAt.getTime()) || publishedAt.getTime() < cutoffTimeMs) {
        continue;
      }

      const rawViews = entry["media:group"]?.["media:community"]?.["media:statistics"]?.["@_views"];
      const views = Number.parseInt(String(rawViews ?? "0"), 10);

      const links = Array.isArray(entry.link)
        ? entry.link
        : entry.link
          ? [entry.link]
          : [];
      const alternateHref =
        links.find((l) => l["@_rel"] === "alternate")?.["@_href"] ??
        links[0]?.["@_href"] ??
        `https://www.youtube.com/watch?v=${videoId}`;

      const isShortUrl = /\/shorts\//i.test(alternateHref);
      const channelName =
        entry.author?.name?.trim() || feed.title?.trim() || channel.handle;

      videos.push({
        videoId,
        channelId: entry["yt:channelId"]?.trim() || channel.channelId,
        channelHandle: channel.handle,
        channelName,
        title: decodeHtmlEntities(title),
        publishedAt,
        publishedAtExact: true,
        views: Number.isFinite(views) ? views : 0,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        isShortUrl,
      });
    }

    return { videos, usedFallback: false, rssWas503: false };
  } catch (rssError) {
    // Fallback to Innertube browse if RSS fails unexpectedly
    try {
      const videos = await fetchChannelVideosViaInnertube(channel, cutoffTimeMs);
      return { videos, usedFallback: true, rssWas503: false };
    } catch {
      throw rssError;
    }
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchRecentChannelVideos(
  channels: readonly ResolvedChannel[],
  options: {
    maxVideoAgeHours: number;
    concurrency: number;
  },
): Promise<{ videos: VideoCandidate[]; failedChannels: number }> {
  const cutoffTimeMs = Date.now() - options.maxVideoAgeHours * 60 * 60 * 1000;
  const allVideos: VideoCandidate[] = [];
  let failedChannels = 0;
  let consecutiveRss503 = 0;
  let rssOutageFallbackActive = false;

  const batchSize = Math.max(1, options.concurrency);
  for (let i = 0; i < channels.length; i += batchSize) {
    const batch = channels.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map((ch) => fetchChannelRss(ch, cutoffTimeMs, rssOutageFallbackActive)),
    );

    results.forEach((result, idx) => {
      const ch = batch[idx]!;
      if (result.status === "fulfilled") {
        allVideos.push(...result.value.videos);
        if (result.value.rssWas503) {
          consecutiveRss503++;
          if (!rssOutageFallbackActive && consecutiveRss503 >= 3) {
            rssOutageFallbackActive = true;
            console.warn(
              "[youtube] YouTube RSS returning HTTP 503 — switching remaining channels to Innertube browse fallback.",
            );
          }
        } else if (!result.value.usedFallback) {
          consecutiveRss503 = 0;
        }
      } else {
        failedChannels++;
        const msg =
          result.reason instanceof Error ? result.reason.message : String(result.reason);
        console.warn(`[youtube] Feed failed for ${ch.handle} (${ch.channelId}): ${msg}`);
      }
    });

    if (i + batchSize < channels.length) {
      await sleep(350);
    }
  }

  // Deduplicate by videoId in case of overlapping handles
  const uniqueById = new Map<string, VideoCandidate>();
  for (const video of allVideos) {
    if (!uniqueById.has(video.videoId)) {
      uniqueById.set(video.videoId, video);
    }
  }

  return {
    videos: Array.from(uniqueById.values()),
    failedChannels,
  };
}

function classifyTranscriptError(error: unknown): "no_transcript" | "rate_limited" {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const name = (error instanceof Error ? error.name : "").toLowerCase();

  if (
    name.includes("abort") ||
    name.includes("timeout") ||
    message.includes("abort") ||
    message.includes("timeout") ||
    message.includes("too many requests") ||
    message.includes("429") ||
    message.includes("captcha") ||
    message.includes("econnreset") ||
    message.includes("etimedout") ||
    message.includes("fetch failed") ||
    message.includes("network")
  ) {
    return "rate_limited";
  }

  return "no_transcript";
}

function pickBestCaptionTrack(
  tracks: readonly InnertubeCaptionTrack[],
): InnertubeCaptionTrack | undefined {
  return (
    tracks.find((t) => t.languageCode === "en" && t.kind !== "asr" && t.baseUrl) ??
    tracks.find((t) => t.languageCode === "en" && t.baseUrl) ??
    tracks.find((t) => t.languageCode?.startsWith("en") && t.kind !== "asr" && t.baseUrl) ??
    tracks.find((t) => t.languageCode?.startsWith("en") && t.baseUrl) ??
    tracks.find((t) => Boolean(t.baseUrl))
  );
}

function parseTimedTextXml(xml: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];

  // Format 3 (srv3): <p t="159" d="2721"><s>...</s></p>
  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let match: RegExpExecArray | null;
  while ((match = pRegex.exec(xml)) !== null) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const tMatch = attrs.match(/\bt="(\d+)"/);
    if (!tMatch?.[1]) continue;

    const dMatch = attrs.match(/\bd="(\d+)"/);
    const plainText = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""));
    if (!plainText) continue;

    segments.push({
      startSeconds: Number(tMatch[1]) / 1000,
      durationSeconds: dMatch?.[1] ? Number(dMatch[1]) / 1000 : 0,
      text: plainText,
    });
  }

  if (segments.length > 0) {
    return segments;
  }

  // Legacy format: <text start="1.5" dur="3.2">...</text>
  const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  while ((match = textRegex.exec(xml)) !== null) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const startMatch = attrs.match(/\bstart="([\d.]+)"/);
    if (!startMatch?.[1]) continue;

    const durMatch = attrs.match(/\bdur="([\d.]+)"/);
    const plainText = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""));
    if (!plainText) continue;

    segments.push({
      startSeconds: Number(startMatch[1]),
      durationSeconds: durMatch?.[1] ? Number(durMatch[1]) : 0,
      text: plainText,
    });
  }

  return segments;
}

async function fetchViaYoutubeTranscriptLib(
  videoId: string,
): Promise<TranscriptSegment[]> {
  const rawItems = await YoutubeTranscript.fetchTranscript(videoId, { lang: "en" });
  if (!rawItems || rawItems.length === 0) return [];

  const sampleDurations = rawItems
    .slice(0, 20)
    .map((item) => Number(item.duration) || 0)
    .filter((d) => d > 0);
  const avgDuration =
    sampleDurations.length > 0
      ? sampleDurations.reduce((a, b) => a + b, 0) / sampleDurations.length
      : 0;
  const scale = avgDuration > 100 ? 1 / 1000 : 1;

  const segments: TranscriptSegment[] = [];
  for (const item of rawItems) {
    const text = decodeHtmlEntities(item.text ?? "");
    if (!text) continue;
    segments.push({
      startSeconds: Number(item.offset) * scale,
      durationSeconds: Number(item.duration || 0) * scale,
      text,
    });
  }
  return segments;
}

async function fetchViaInnertubeAndroid(
  videoId: string,
  minDurationSeconds: number,
): Promise<
  | { kind: "ok"; segments: TranscriptSegment[]; durationSeconds: number; description: string }
  | { kind: "too_short"; durationSeconds: number; reason: string }
  | { kind: "no_transcript"; reason: string }
  | { kind: "rate_limited"; reason: string }
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), INNERTUBE_TIMEOUT_MS);

  try {
    const playerRes = await fetch(
      "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: "ANDROID",
              clientVersion: "20.10.38",
              hl: "en",
              gl: "US",
            },
          },
          videoId,
        }),
      },
    );

    if (playerRes.status === 429) {
      return { kind: "rate_limited", reason: "YouTube Innertube HTTP 429 Too Many Requests" };
    }
    if (!playerRes.ok) {
      return { kind: "no_transcript", reason: `Innertube player HTTP ${playerRes.status}` };
    }

    const player = (await playerRes.json()) as InnertubePlayerResponse;
    const status = player.playabilityStatus?.status;
    if (status && status !== "OK") {
      const reason = player.playabilityStatus?.reason ?? status;
      const lowerReason = reason.toLowerCase();
      if (
        status === "LOGIN_REQUIRED" ||
        lowerReason.includes("sign in") ||
        lowerReason.includes("bot") ||
        lowerReason.includes("confirm")
      ) {
        return { kind: "rate_limited", reason: `YouTube bot/auth gate (${status}): ${reason}` };
      }
      return { kind: "no_transcript", reason: `Video not playable (${status}: ${reason})` };
    }

    const exactLength = Number.parseInt(player.videoDetails?.lengthSeconds ?? "", 10);
    if (Number.isFinite(exactLength) && exactLength > 0 && exactLength < minDurationSeconds) {
      return {
        kind: "too_short",
        durationSeconds: exactLength,
        reason: `Video duration ${exactLength}s is shorter than minimum ${minDurationSeconds}s`,
      };
    }

    const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const selectedTrack = pickBestCaptionTrack(tracks);
    if (!selectedTrack?.baseUrl) {
      return { kind: "no_transcript", reason: "No caption tracks available on this video" };
    }

    const captionRes = await fetch(selectedTrack.baseUrl, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
      },
    });

    if (captionRes.status === 429) {
      return { kind: "rate_limited", reason: "YouTube timedtext HTTP 429 Too Many Requests" };
    }
    if (!captionRes.ok) {
      return { kind: "no_transcript", reason: `Timedtext HTTP ${captionRes.status}` };
    }

    const xml = await captionRes.text();
    const segments = parseTimedTextXml(xml);
    if (segments.length === 0) {
      return { kind: "no_transcript", reason: "Caption XML returned zero readable segments" };
    }

    const last = segments[segments.length - 1]!;
    const estimatedDuration =
      Number.isFinite(exactLength) && exactLength > 0
        ? exactLength
        : Math.round(last.startSeconds + last.durationSeconds);

    return {
      kind: "ok",
      segments,
      durationSeconds: estimatedDuration,
      description: player.videoDetails?.shortDescription ?? "",
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: classifyTranscriptError(error), reason };
  } finally {
    clearTimeout(timeout);
  }
}

function formatTranscriptResult(
  segments: readonly TranscriptSegment[],
  estimatedDurationSeconds: number,
  minDurationSeconds: number,
  description = "",
): TranscriptFetchResult {
  if (estimatedDurationSeconds < minDurationSeconds) {
    return {
      status: "too_short",
      estimatedDurationSeconds,
      reason: `Estimated duration ${estimatedDurationSeconds}s is shorter than minimum ${minDurationSeconds}s`,
    };
  }

  const lines: string[] = [];
  let totalChars = 0;

  for (const seg of segments) {
    const line = `[${formatTimestampMMSS(seg.startSeconds)}] ${seg.text}`;
    if (totalChars + line.length + 1 > MAX_TRANSCRIPT_CHARS) {
      lines.push("[TRANSCRIPT TRUNCATED DUE TO LENGTH]");
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  if (lines.length === 0) {
    return {
      status: "no_transcript",
      reason: "Transcript contained no readable text segments",
    };
  }

  return {
    status: "ok",
    formattedTranscript: lines.join("\n"),
    estimatedDurationSeconds,
    segmentCount: lines.length,
    description,
  };
}

/**
 * Fetches YouTube captions and formats them as `[MM:SS] text`.
 * 1. Tries YouTube's Innertube ANDROID player endpoint first (fast & free on residential IPs).
 * 2. If blocked/rate-limited or missing captions (common on cloud/GitHub Actions IPs) and
 *    MONID_API_KEY is configured, uses Monid's $0.00 `sft /free/youtube/transcript` endpoint
 *    for exact millisecond timestamps.
 * 3. Falls back to the `youtube-transcript` library if needed.
 */
export async function fetchTimestampedTranscript(
  videoId: string,
  minDurationSeconds: number,
  monidApiKey?: string | null,
): Promise<TranscriptFetchResult> {
  // 1. Primary: YouTube Innertube ANDROID player captions (with 1 transient 429 retry)
  let innertube = await fetchViaInnertubeAndroid(videoId, minDurationSeconds);
  if (innertube.kind === "rate_limited") {
    await sleep(3_000);
    innertube = await fetchViaInnertubeAndroid(videoId, minDurationSeconds);
  }

  if (innertube.kind === "ok") {
    return formatTranscriptResult(
      innertube.segments,
      innertube.durationSeconds,
      minDurationSeconds,
      innertube.description,
    );
  }
  if (innertube.kind === "too_short") {
    return {
      status: "too_short",
      estimatedDurationSeconds: innertube.durationSeconds,
      reason: innertube.reason,
    };
  }

  // 2. Cloud-proof $0 fallback: Monid Simple Free Tools (/free/youtube/transcript)
  if (monidApiKey) {
    const monid = await fetchTranscriptViaMonid(monidApiKey, videoId, "en");
    if (monid.kind === "ok") {
      return formatTranscriptResult(
        monid.segments,
        monid.estimatedDurationSeconds,
        minDurationSeconds,
        "",
      );
    }
    if (monid.kind === "no_transcript" && innertube.kind !== "rate_limited") {
      return { status: "no_transcript", reason: monid.reason };
    }
  }

  if (innertube.kind === "rate_limited") {
    return { status: "rate_limited", reason: innertube.reason };
  }

  // 3. Secondary fallback: youtube-transcript library
  try {
    const libSegments = await fetchViaYoutubeTranscriptLib(videoId);
    if (libSegments.length > 0) {
      const last = libSegments[libSegments.length - 1]!;
      const duration = Math.round(last.startSeconds + last.durationSeconds);
      return formatTranscriptResult(libSegments, duration, minDurationSeconds);
    }
  } catch {
    // Keep the clearer Innertube no_transcript reason below
  }

  return { status: "no_transcript", reason: innertube.reason };
}
