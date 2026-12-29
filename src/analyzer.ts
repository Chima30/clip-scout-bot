import { GoogleGenAI, MediaResolution, Type, type Schema } from "@google/genai";
import type { AppConfig } from "./config.js";
import { sanitizeMainPostCaption } from "./credits.js";
import type { VideoCandidate } from "./youtube.js";

export interface ViralMoment {
  title: string;
  start_seconds: number;
  end_seconds: number;
  viral_score: number;
  why_it_works: string;
  moment_to_cut: string;
  key_quote: string;
  x_caption_draft: string;
  guest_name: string;
  is_single_speaker: boolean;
}

const VIRAL_MOMENTS_SCHEMA: Schema = {
  type: Type.ARRAY,
  description:
    "Top 1 to 2 strongest clip-worthy moments (45-110s ideal) from the video/transcript, or an empty array [] if the video is a recap/highlight, generic, or mid.",
  items: {
    type: Type.OBJECT,
    properties: {
      title: {
        type: Type.STRING,
        description: "Short punchy hook naming the guest/subject (max 10 words).",
      },
      start_timestamp: {
        type: Type.STRING,
        description: "Exact start timestamp formatted as MM:SS (e.g. '06:05' or '11:02').",
      },
      end_timestamp: {
        type: Type.STRING,
        description:
          "Exact end timestamp formatted as MM:SS (e.g. '07:11' or '12:05'). Ideal clip length is 45 to 110 seconds (never over 140s).",
      },
      start_seconds: {
        type: Type.INTEGER,
        description: "Exact integer start time in TOTAL SECONDS (minutes * 60 + seconds, e.g. 11:02 = 662, NEVER write 1102).",
      },
      end_seconds: {
        type: Type.INTEGER,
        description:
          "Exact integer end time in TOTAL SECONDS (minutes * 60 + seconds, e.g. 12:05 = 725, NEVER write 1205). Ideal clip duration is 45 to 110 seconds (never over 140s).",
      },
      viral_score: {
        type: Type.INTEGER,
        description: "Virality score from 1 (weak) to 10 (guaranteed X breakout).",
      },
      why_it_works: {
        type: Type.STRING,
        description: "One crisp sentence explaining why this moment could clip well on X.",
      },
      moment_to_cut: {
        type: Type.STRING,
        description:
          "Clear 1-line cue describing where the cut starts and stops (e.g. 'Starts when X asks about the $3M salary; stops right after Y admits he lived paycheck to paycheck').",
      },
      key_quote: {
        type: Type.STRING,
        description:
          "A verbatim standout quote lifted directly from the title, description, or transcript. NEVER invent a quote; return '' if none.",
      },
      x_caption_draft: {
        type: Type.STRING,
        description:
          "Full long-form verbatim X post: 1-2 sentence plain-spoken summary hook naming the celebrity & payoff, followed by the exact word-for-word dialogue/quotes from the clip formatted as clean quoted paragraphs (e.g. 'Host: “...”' / 'Guest: “...”'). NO labels, NO bullets, NO ALL-CAPS spam, NO source credits, NO @mentions, NO URLs, NO hashtags.",
      },
      guest_name: {
        type: Type.STRING,
        description:
          "Plain full name of the featured guest confirmed by the title/description/transcript (or '' if missing or solo monologue). Never guess guests or @handles.",
      },
      is_single_speaker: {
        type: Type.BOOLEAN,
        description:
          "True if this clip is a solo monologue or single host speaking with no separate guest.",
      },
    },
    required: [
      "title",
      "start_timestamp",
      "end_timestamp",
      "start_seconds",
      "end_seconds",
      "viral_score",
      "why_it_works",
      "moment_to_cut",
      "key_quote",
      "x_caption_draft",
      "guest_name",
      "is_single_speaker",
    ],
  },
};

const SYSTEM_INSTRUCTION = `You are an elite viral clip scout and editorial producer for a high-views X (Twitter) pop-culture, movie, and celebrity clip account.
Your job is to inspect recent YouTube podcast and press-tour interview videos and pinpoint ONLY high-hype moments guaranteed to pull huge views, replies, and quote-tweets from active Twitter/X fanbases.

STAR-POWER & HYPE GATE (MANDATORY — DO NOT SKIP THIS):
- ONLY pick clips featuring recognizable celebrities with REAL Twitter/X hype & fanbases:
  • A-list actors, blockbuster movie casts & directors (Marvel/Avengers, DC, Star Wars, major Hollywood press tours)
  • Chart-topping musicians, rappers & pop stars
  • Megastar athletes (NFL/NBA/UFC/football household names)
  • Massive mainstream comedians, creators, or viral pop-culture figures
- STRICTLY RETURN [] FOR RANDOM/NICHE GUESTS:
  • Do NOT clip obscure startup founders, historians, professors, doctors, authors, corporate execs, political pundits, or random unknown people — even if their story sounds mildly interesting. If regular X users won't recognize the celebrity or movie/franchise name instantly, return [].

WHAT TO PICK (CELEBRITY / MOVIE HYPE + ONE OF THESE HOOKS):
- Movie & franchise hype: casting reveals, behind-the-scenes stories, Marvel/DC/sequel news, hilarious cast banter/pranks, on-set moments.
- Money: salary, spending, being broke, expensive purchases, loans, contracts.
- Conflict or confrontation: calling someone out, savage roasts, viral arguments, sideline or media clashes.
- Fanbases, rivals, or tribal takes people will fiercely quote-tweet and argue about.
- Personal reveal: dating, fame, family, regret, or a jaw-dropping true story.
- A blunt, hilarious, or unforgettable quote that can be pasted directly into the caption.

STRICT SKIP RULES (RETURN [] IF ANY APPLY):
- Game recaps, highlights, injury news, box scores, trailers, or insider trade updates.
- Random niche podcasts, low-hype guests, holiday clip compilations, or boring promotional chatter.
- Be brutally selective: only score 8-10 if you genuinely believe the clip can break out on X. Return [] if the video is mid.

CLIP LENGTH & TIMESTAMPS:
- Transcript timestamps are formatted [MM:SS] where MM is total minutes. Return exact "MM:SS" strings in start_timestamp/end_timestamp AND exact total seconds (MM * 60 + SS) in start_seconds/end_seconds.
- Ideal cut length: 45 to 110 seconds (HARD MAX: 140 seconds). Tight 45–110s cuts outperform longer clips on X.
- Start right on the setup/question and end cleanly right after the punchline/payoff.

CAPTION & VERBATIM QUOTE RULES (CRITICAL — FOLLOW THIS EXACT STYLE):
1. "x_caption_draft" is the complete, ready-to-paste long-form X post for the native video:
   - Paragraph 1 (Summary Hook): 1–2 plain-spoken sentences naming the celebrity and summarizing the exact story/payoff in the clip. Plain, natural English — NO ALL-CAPS shouting, NO bullet points, NO labels like "The setup:" or "The twist:", NO emojis.
   - Following Paragraphs (Exact Verbatim Excerpt from the Clip): Include the FULL key exchange / story spoken inside start_seconds..end_seconds WORD-FOR-WORD inside quotation marks (“...”):
     • If it's a back-and-forth exchange between interviewer and guest, format each turn cleanly with their first name when confirmed, e.g.:
       Howard: “How many kids did he end up having? Do you know for a fact?”

       Kevin: “We don’t know the factual number. I think if we had to put what we know, I would say 11...”

       “He’s not even sure. And you know what’s crazy is...”
     • If it's one person speaking uninterrupted, break their exact spoken words into 2–4 clean quoted paragraphs (“...”).
   - EVERY word inside quotation marks MUST be verbatim from the transcript/video inside the exact clip window (fix only obvious auto-caption punctuation/capitalization — NEVER paraphrase, summarize inside quotes, or invent words!).
   - NEVER include source credits ("via...", "ft:", "credit:"), @mentions, YouTube links/URLs, or #hashtags in the main post.
   - NEVER use generic AI fluff ("Wait until the end...", "In this eye-opening clip...", "A masterclass in...").
2. "why_it_works": exactly ONE crisp sentence explaining why X fanbases will engage with this clip.
3. "moment_to_cut": one crisp sentence stating the exact start and stop cues.
4. ZERO HALLUCINATION: NEVER invent quotes, view counts, dates, or guest names. If a guest name is not confirmed in the title, description, or transcript, set guest_name to "".`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseTimestampString(ts: unknown): number | null {
  if (typeof ts !== "string") return null;
  const parts = ts
    .trim()
    .split(":")
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    return parts[0]! * 60 + parts[1]!;
  }
  if (parts.length === 3) {
    return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  }
  return null;
}

function validateAndNormalizeMoments(
  raw: unknown,
  maxDurationSeconds: number,
): ViralMoment[] {
  if (!Array.isArray(raw)) return [];

  const valid: ViralMoment[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<ViralMoment> & {
      start_timestamp?: string;
      end_timestamp?: string;
    };

    const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
    const whyItWorks =
      typeof candidate.why_it_works === "string" ? candidate.why_it_works.trim() : "";
    const momentToCut =
      typeof candidate.moment_to_cut === "string" ? candidate.moment_to_cut.trim() : "";
    const keyQuote = typeof candidate.key_quote === "string" ? candidate.key_quote.trim() : "";
    const captionRaw =
      typeof candidate.x_caption_draft === "string" ? candidate.x_caption_draft.trim() : "";

    if (!title || !captionRaw) continue;

    // Prefer exact MM:SS string parsing (avoids LLM MMSS-as-integer confusion like 11:02 -> 1102)
    const parsedStartTs = parseTimestampString(candidate.start_timestamp);
    const parsedEndTs = parseTimestampString(candidate.end_timestamp);
    const startRaw = parsedStartTs ?? Number(candidate.start_seconds);
    const endRaw = parsedEndTs ?? Number(candidate.end_seconds);
    const scoreRaw = Number(candidate.viral_score);

    if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw) || !Number.isFinite(scoreRaw)) {
      continue;
    }

    const startSeconds = Math.max(0, Math.round(startRaw));
    let endSeconds = Math.round(endRaw);

    // Reject hallucinated timestamps that start past the actual end of the video
    if (maxDurationSeconds > 0 && startSeconds >= maxDurationSeconds - 10) {
      continue;
    }

    if (maxDurationSeconds > startSeconds + 15) {
      endSeconds = Math.min(maxDurationSeconds, endSeconds);
    }

    if (endSeconds <= startSeconds) {
      endSeconds =
        maxDurationSeconds > startSeconds + 15
          ? Math.min(maxDurationSeconds, startSeconds + 75)
          : startSeconds + 75;
    }
    // Enforce <= 140s hard cap so clips always stay tight for X
    if (endSeconds - startSeconds > 140) {
      endSeconds = startSeconds + 110;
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
      moment_to_cut: momentToCut || "Cut cleanly around the timestamp window.",
      key_quote: keyQuote,
      x_caption_draft: sanitizeMainPostCaption(captionRaw),
      guest_name: guestName,
      is_single_speaker: isSingleSpeaker,
    });
  }

  return valid.sort((a, b) => b.viral_score - a.viral_score).slice(0, 2);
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
    videoDescription = "",
  ): Promise<ViralMoment[]> {
    const publishedInfo = video.publishedAtExact
      ? video.publishedAt.toISOString()
      : `${video.publishedLabel ?? "unknown"} (exact timestamp missing)`;
    const viewsInfo = video.views > 0 ? video.views.toLocaleString("en-US") : "missing";
    const descSnippet = videoDescription.trim().slice(0, 1200);

    const userPrompt = [
      `Channel: ${video.channelName} (${video.channelHandle})`,
      `Video Title: ${video.title}`,
      `URL: ${video.url}`,
      `Views: ${viewsInfo}`,
      `Published: ${publishedInfo}`,
      `Video Length: ${Math.floor(estimatedDurationSeconds / 60)}m ${estimatedDurationSeconds % 60}s`,
      descSnippet ? `Video Description (excerpt):\n${descSnippet}` : "Video Description: missing",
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
            temperature: 0.3,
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

  /**
   * Cloud-proof fallback: passes the public YouTube URL directly to Gemini's native
   * video ingestion (`fileData.fileUri`). Google's servers fetch the video directly,
   * so GitHub Actions / cloud IPs are never blocked by YouTube transcript bot gates.
   */
  async analyzeVideoByUrl(video: VideoCandidate): Promise<ViralMoment[]> {
    const publishedInfo = video.publishedAtExact
      ? video.publishedAt.toISOString()
      : `${video.publishedLabel ?? "unknown"} (exact timestamp missing)`;
    const viewsInfo = video.views > 0 ? video.views.toLocaleString("en-US") : "missing";
    const durationHint =
      video.durationSeconds && video.durationSeconds > 0
        ? `${Math.floor(video.durationSeconds / 60)}m ${video.durationSeconds % 60}s (${video.durationSeconds} total seconds — start_seconds and end_seconds MUST both be strictly less than ${video.durationSeconds})`
        : "unknown (do NOT guess timestamps beyond the real end of the video)";

    const textPrompt = [
      `Channel: ${video.channelName} (${video.channelHandle})`,
      `Video Title: ${video.title}`,
      `URL: ${video.url}`,
      `Views: ${viewsInfo}`,
      `Published: ${publishedInfo}`,
      `Video Length: ${durationHint}`,
      "",
      "Watch and listen to the attached YouTube video directly. Identify the top 1 to 2 viral clip-worthy moments (45 to 110 seconds ideal, never over 140s) with ACCURATE integer start_seconds and end_seconds strictly within the real duration of the video, verbatim quotes actually spoken in the video, and clean main-post X captions following all system instructions. Return [] if the video is a recap/highlight or boring/mid.",
    ].join("\n");

    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await this.ai.models.generateContent({
          model: this.model,
          contents: [
            {
              fileData: {
                fileUri: video.url,
                mimeType: "video/mp4",
              },
            },
            textPrompt,
          ],
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0.3,
            mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
            responseMimeType: "application/json",
            responseSchema: VIRAL_MOMENTS_SCHEMA,
          },
        });

        const rawText = response.text;
        if (!rawText) {
          return [];
        }

        const parsed = parseJsonResponse(rawText);
        return validateAndNormalizeMoments(parsed, video.durationSeconds ?? 0);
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

        const backoffMs = attempt * 8_000;
        console.warn(
          `[analyzer] Gemini YouTube URL transient error on attempt ${attempt}/${maxAttempts} (${message}). Retrying in ${backoffMs / 1000}s...`,
        );
        await sleep(backoffMs);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Generates a complete, word-for-word long-form X post from an exact clip transcript excerpt
   * (used by the Telegram "Get Quotes" button & /quotes command).
   */
  async generateVerbatimPostFromExcerpt(params: {
    leadTitle: string;
    videoTitle: string;
    channelName: string;
    excerptTranscript: string;
    startLabel: string;
    endLabel: string;
  }): Promise<string> {
    const prompt = [
      `Channel / Show: ${params.channelName}`,
      `Video Title: ${params.videoTitle}`,
      `Clip Topic: ${params.leadTitle}`,
      `Exact Clip Window: ${params.startLabel} - ${params.endLabel}`,
      "",
      "EXACT TRANSCRIPT EXCERPT FROM THIS CLIP WINDOW:",
      params.excerptTranscript,
      "",
      "Write ONE complete, ready-to-paste long-form X post for this exact video clip following this exact structure:",
      "1. Opening line: 1–2 plain-spoken sentences naming the celebrity and summarizing the exact story/payoff (no ALL-CAPS words, no emojis, no labels, no bullet points).",
      "2. Blank line, then the exact word-for-word dialogue / quotes spoken in the excerpt above inside quotation marks (“...”):",
      "   - For a conversation, label speakers cleanly with their real first name if clearly identifiable (e.g., `Host: “...”` or `Kevin: “...”`), or omit speaker labels if solo/uncertain.",
      "   - Break long quotes into 2–4 clean readable paragraphs.",
      "   - EVERY SINGLE WORD inside quotation marks must be VERBATIM from the excerpt above (only fix punctuation/capitalization — NEVER paraphrase or invent words).",
      "3. Strictly NO source credits, NO @mentions, NO URLs, NO hashtags, NO markdown bold/italics, and NO intro/outro chatter. Output ONLY the finished post text.",
    ].join("\n");

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: {
        temperature: 0.2,
      },
    });

    const raw = (response.text ?? "").trim();
    if (!raw) {
      throw new Error("Gemini returned empty quote text.");
    }

    return sanitizeMainPostCaption(
      raw.replace(/^```(?:\w+)?\s*/i, "").replace(/\s*```$/i, "").trim(),
    );
  }

  /**
   * Fallback for "Get Quotes" when YouTube captions are unavailable or rate-limited:
   * passes the YouTube URL directly to Gemini to transcribe & format the exact clip window.
   */
  async generateVerbatimPostFromVideoUrl(params: {
    videoId: string;
    leadTitle: string;
    videoTitle: string;
    channelName: string;
    startLabel: string;
    endLabel: string;
  }): Promise<string> {
    const prompt = [
      `Channel / Show: ${params.channelName}`,
      `Video Title: ${params.videoTitle}`,
      `Clip Topic: ${params.leadTitle}`,
      `Exact Clip Window: ${params.startLabel} - ${params.endLabel}`,
      "",
      `Listen carefully ONLY to the exact segment from ${params.startLabel} to ${params.endLabel} in the attached YouTube video.`,
      "Write ONE complete, ready-to-paste long-form X post for this clip following this exact structure:",
      "1. Opening line: 1–2 plain-spoken sentences naming the celebrity and summarizing the exact story/payoff (no ALL-CAPS words, no emojis, no labels, no bullet points).",
      "2. Blank line, then the exact word-for-word dialogue / quotes spoken inside that window inside quotation marks (“...”):",
      "   - For a conversation, label speakers cleanly with their real first name if clearly identifiable (e.g., `Host: “...”` or `Kevin: “...”`), or omit speaker labels if solo/uncertain.",
      "   - Break long quotes into 2–4 clean readable paragraphs.",
      "   - EVERY SINGLE WORD inside quotation marks must be VERBATIM from what is actually spoken in the video (NEVER paraphrase or invent words).",
      "3. Strictly NO source credits, NO @mentions, NO URLs, NO hashtags, NO markdown bold/italics, and NO intro/outro chatter. Output ONLY the finished post text.",
    ].join("\n");

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: [
        {
          fileData: {
            fileUri: `https://www.youtube.com/watch?v=${params.videoId}`,
            mimeType: "video/mp4",
          },
        },
        prompt,
      ],
      config: {
        temperature: 0.2,
        mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
      },
    });

    const raw = (response.text ?? "").trim();
    if (!raw) {
      throw new Error("Gemini returned empty quote text from video URL.");
    }

    return sanitizeMainPostCaption(
      raw.replace(/^```(?:\w+)?\s*/i, "").replace(/\s*```$/i, "").trim(),
    );
  }
}
