export interface MonidTranscriptSegment {
  startSeconds: number;
  durationSeconds: number;
  text: string;
}

export type MonidTranscriptResponse =
  | {
      kind: "ok";
      segments: MonidTranscriptSegment[];
      estimatedDurationSeconds: number;
      language: string;
    }
  | { kind: "no_transcript"; reason: string }
  | { kind: "rate_limited"; reason: string };

export interface MonidVideoDetails {
  id: string;
  url: string;
  title: string;
  description: string;
  views: number;
  durationSeconds: number | null;
  postedAt: string | null;
  channelName: string | null;
  channelHandle: string | null;
}

interface MonidRunEnvelope<T> {
  status?: string;
  outcome?: string;
  providerResponse?: { httpStatus?: number };
  output?: T;
  message?: string;
  errorCode?: string;
}

const MONID_RUN_URL = "https://api.monid.ai/v1/run";
const MONID_TIMEOUT_MS = 25_000;

async function callMonidSft<T>(
  apiKey: string,
  endpoint: string,
  input: Record<string, unknown>,
): Promise<{ status: number; data: MonidRunEnvelope<T> }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MONID_TIMEOUT_MS);

  try {
    const response = await fetch(MONID_RUN_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        provider: "sft",
        endpoint,
        input,
      }),
    });

    const data = (await response.json().catch(() => ({}))) as MonidRunEnvelope<T>;
    return { status: response.status, data };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetches exact millisecond-timed YouTube captions via Monid's $0.00 `sft /free/youtube/transcript`
 * endpoint. Works reliably from GitHub Actions / cloud IPs where YouTube blocks direct scraping.
 */
export async function fetchTranscriptViaMonid(
  apiKey: string,
  videoId: string,
  language = "en",
): Promise<MonidTranscriptResponse> {
  try {
    const { status, data } = await callMonidSft<{
      videoId?: string;
      language?: string;
      text?: string;
      segments?: Array<{ startMs?: number; durationMs?: number; text?: string }>;
    }>(apiKey, "/free/youtube/transcript", { video: videoId, language });

    const providerStatus = data.providerResponse?.httpStatus;

    if (status === 429 || providerStatus === 429) {
      return { kind: "rate_limited", reason: "Monid free tier hourly/daily limit reached (HTTP 429)" };
    }
    if (status === 404 || providerStatus === 404) {
      return { kind: "no_transcript", reason: "Monid reported no captions on this video (404)" };
    }
    if (status >= 400 || data.outcome === "FAILED") {
      return {
        kind: "rate_limited",
        reason: `Monid transcript error (HTTP ${status}): ${data.message ?? data.errorCode ?? "unknown"}`,
      };
    }

    const rawSegments = data.output?.segments ?? [];
    const segments: MonidTranscriptSegment[] = [];
    for (const seg of rawSegments) {
      const text = (seg.text ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      segments.push({
        startSeconds: (Number(seg.startMs) || 0) / 1000,
        durationSeconds: (Number(seg.durationMs) || 0) / 1000,
        text,
      });
    }

    if (segments.length === 0) {
      return { kind: "no_transcript", reason: "Monid returned empty transcript segments" };
    }

    const last = segments[segments.length - 1]!;
    const estimatedDurationSeconds = Math.round(last.startSeconds + last.durationSeconds);

    return {
      kind: "ok",
      segments,
      estimatedDurationSeconds,
      language: data.output?.language ?? language,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: "rate_limited", reason: `Monid fetch error: ${msg}` };
  }
}

/**
 * Fetches full YouTube video metadata (description, exact duration, exact postedAt, views)
 * via Monid's $0.00 `sft /free/youtube/video` endpoint.
 */
export async function fetchVideoDetailsViaMonid(
  apiKey: string,
  videoId: string,
): Promise<MonidVideoDetails | null> {
  try {
    const { status, data } = await callMonidSft<{
      id?: string;
      url?: string;
      title?: string;
      text?: string;
      views?: number;
      durationSeconds?: number | null;
      postedAt?: string | null;
      channel?: { name?: string; handle?: string };
    }>(apiKey, "/free/youtube/video", { video: videoId });

    if (status >= 400 || !data.output?.id) {
      return null;
    }

    return {
      id: data.output.id,
      url: data.output.url ?? `https://www.youtube.com/watch?v=${videoId}`,
      title: data.output.title ?? "",
      description: data.output.text ?? "",
      views: Number(data.output.views) || 0,
      durationSeconds:
        typeof data.output.durationSeconds === "number" ? data.output.durationSeconds : null,
      postedAt: typeof data.output.postedAt === "string" ? data.output.postedAt : null,
      channelName: data.output.channel?.name ?? null,
      channelHandle: data.output.channel?.handle ?? null,
    };
  } catch {
    return null;
  }
}
