import { GoogleGenAI, Type, type Schema } from "@google/genai";
import type { AppConfig } from "./config.js";
import { sanitizeMainPostCaption } from "./credits.js";
import type { VideoCandidate } from "./youtube.js";

export interface ViralMoment {
  title: string;
  start_seconds: number;
  end_seconds: number;
  viral_score: number;
  why_it_works: string;
  key_quote: string;
  x_caption_draft: string;
  guest_name: string;
  is_single_speaker: boolean;
}

const VIRAL_MOMENTS_SCHEMA: Schema = {
  type: Type.ARRAY,
  description:
    "Top 1 to 3 viral, clip-worthy moments from the transcript, or an empty array if the video is boring/mid.",
  items: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description: "Short punchy hook (max 10 words).",
      },
      start_seconds: {
        type: Type.INTEGER,
        description: "Exact integer start timestamp in seconds.",
      },
      end_seconds: {
        type: Type.INTEGER,
        description:
          "Exact integer end timestamp in seconds. Ideal clip duration is 45 to 120 seconds.",
      },
      viral_score: {
        type: Type.INTEGER,
        description: "Virality score from 1 (weak) to 10 (guaranteed X breakout).",
      },
      why_it_works: {
        type: Type.STRING,
        description: "1 to 2 sentences explaining why X users will quote-tweet, argue, or share this.",
      },
      key_quote: {
        type: Type.STRING,
        description: "A verbatim standout quote lifted directly from the transcript.",
      },
      x_caption_draft: {
        type: Type.STRING,
        description:
          "A punchy, verbatim quote-driven long-form editorial X caption for the main video post. Human-sounding, zero generic AI fluff, NO source credits, NO @mentions, NO YouTube links/URLs, NO hashtags.",
      },
      guest_name: {
        type: Type.STRING,
        description:
          "Plain full name of the featured guest in this clip (e.g. 'DeSean Jackson'), or empty string '' if this is a solo host/monologue with no guest. Never guess @handles.",
      },
      is_single_speaker: {
        type: Type.BOOLEAN,
        description:
          "True if this clip is a solo monologue or single host speaking with no separate guest.",
      },
    },
    required: [
      "title",
      "start_seconds",
      "end_seconds",
      "viral_score",
      "why_it_works",
      "key_quote",
      "x_caption_draft",
      "guest_name",
      "is_single_speaker",
    ],
  },
};

const SYSTEM_INSTRUCTION = `You are an elite viral video clipper and editorial producer for X (Twitter).
Your job is to scan timestamped YouTube interview, podcast, and talk-show transcripts and pinpoint ONLY genuinely clip-worthy moments that can spark massive organic engagement on X.

WHAT MAKES A 7-10/10 X CLIP:
- Rare, raw, or vulnerable confessions
- Razor-sharp humor, comedic timing, or instant-classic banter
- Contrarian takes or bold predictions that divide the timeline
- Heated debates, pushback, or tense confrontations
- Shocking behind-the-scenes industry stories or name-drops
- Unusually crisp, quotable life or career advice

STRICT RULES:
1. Return the top 1 to 3 strongest moments. If the episode is boring, overly promotional, generic, or mid, return an empty JSON array: []. Do NOT force weak clips.
2. Timestamps in the transcript are formatted as [MM:SS] where MM is total minutes. Convert accurately to exact integer seconds (MM * 60 + SS).
3. Ideal clip length is 45 to 120 seconds (never under 25s or over 180s). Start right on the question or setup, end cleanly right after the punchline or payoff.
4. "title" must be a tight, punchy hook (10 words max).
5. "key_quote" must be verbatim from the transcript (only fix obvious auto-caption punctuation/capitalization).
6. "x_caption_draft" is ONLY for the clean main native-video post and must read like a top human X editorial/clipping account:
   - Open with sharp context (who is speaking and the stakes) in 1-2 crisp lines.
   - Anchor the caption around verbatim quotes from the moment.
   - Use clean line breaks for readability.
   - NEVER include source credits (no "via ...", "ft:", "credit:"), NO @mentions, NO YouTube links or URLs, NO hashtags (#).
   - NO generic AI fluff ("In this eye-opening clip...", "Wait until the end...", "Here is why this matters...", "A masterclass in...").
   - NO emoji spam.
7. "guest_name": plain full name of the main guest featured in the clip (empty string "" if solo monologue/host-only). NEVER invent or guess social media @handles.
8. "is_single_speaker": true if it is a solo monologue or single-speaker segment with no guest, otherwise false.`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateAndNormalizeMoments(
  raw: unknown,
  maxDurationSeconds: number,
): ViralMoment[] {
  if (!Array.isArray(raw)) return [];

  const valid: ViralMoment[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<ViralMoment>;

    const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
    const whyItWorks =
      typeof candidate.why_it_works === "string" ? candidate.why_it_works.trim() : "";
    const keyQuote = typeof candidate.key_quote === "string" ? candidate.key_quote.trim() : "";
    const captionRaw =
      typeof candidate.x_caption_draft === "string" ? candidate.x_caption_draft.trim() : "";

    if (!title || !keyQuote || !captionRaw) continue;

    const startRaw = Number(candidate.start_seconds);
    const endRaw = Number(candidate.end_seconds);
    const scoreRaw = Number(candidate.viral_score);

    if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw) || !Number.isFinite(scoreRaw)) {
      continue;
    }

    const startSeconds = Math.max(0, Math.round(startRaw));
    const upperBound = maxDurationSeconds > 0 ? maxDurationSeconds + 15 : startSeconds + 180;
    let endSeconds = Math.min(upperBound, Math.round(endRaw));

    if (endSeconds <= startSeconds) {
      endSeconds = startSeconds + 60;
    }

    const viralScore = Math.min(10, Math.max(1, Math.round(scoreRaw)));

    const guestName = typeof candidate.guest_name === "string" ? candidate.guest_name.trim() : "";
    const isSingleSpeaker = Boolean(candidate.is_single_speaker);

    valid.push({
      title,
      start_seconds: startSeconds,
      end_seconds: endSeconds,
      viral_score: viralScore,
      why_it_works: whyItWorks || "High-engagement clip potential on X.",
      key_quote: keyQuote,
      x_caption_draft: sanitizeMainPostCaption(captionRaw),
      guest_name: guestName,
      is_single_speaker: isSingleSpeaker,
    });
  }

  return valid.sort((a, b) => b.viral_score - a.viral_score).slice(0, 3);
}

function parseJsonResponse(text: string): unknown {
  const trimmed = text.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(unfenced);
}

export class ViralMomentAnalyzer {
  private readonly ai: GoogleGenAI;
  private readonly model: string;

  constructor(config: AppConfig) {
    if (!config.geminiApiKey) {
      throw new Error(
        "GEMINI_API_KEY is missing. Get a free API key at https://aistudio.google.com/apikey and add it to .env.",
      );
    }

    this.ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
    this.model = config.geminiModel;
  }

  async analyzeVideo(
    video: VideoCandidate,
    formattedTranscript: string,
    estimatedDurationSeconds: number,
  ): Promise<ViralMoment[]> {
    const userPrompt = [
      `Channel: ${video.channelName} (${video.channelHandle})`,
      `Video Title: ${video.title}`,
      `Views: ${video.views.toLocaleString("en-US")}`,
      `Published: ${video.publishedAt.toISOString()}`,
      `Estimated Length: ${Math.floor(estimatedDurationSeconds / 60)}m ${estimatedDurationSeconds % 60}s`,
      "",
      "TIMESTAMPED TRANSCRIPT:",
      formattedTranscript,
    ].join("\n");

    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents: userPrompt,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0.35,
            responseMimeType: "application/json",
            responseSchema: VIRAL_MOMENTS_SCHEMA,
          },
        });

        const rawText = response.text;
        if (!rawText) {
          return [];
        }

        const parsed = parseJsonResponse(rawText);
        return validateAndNormalizeMoments(parsed, estimatedDurationSeconds);
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        const isRetryable =
          message.includes("429") ||
          message.includes("503") ||
          message.includes("RESOURCE_EXHAUSTED") ||
          message.includes("overloaded") ||
          message.includes("fetch failed");

        if (!isRetryable || attempt === maxAttempts) {
          break;
        }

        const backoffMs = attempt * 6_000;
        console.warn(
          `[analyzer] Gemini transient error on attempt ${attempt}/${maxAttempts} (${message}). Retrying in ${backoffMs / 1000}s...`,
        );
        await sleep(backoffMs);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}
