import { EUploadMimeType, TwitterApi } from "twitter-api-v2";
import type { AppConfig } from "./config.js";
import { normalizeReplyCredit, sanitizeMainPostCaption } from "./credits.js";

export interface XPostResult {
  tweetId: string;
  tweetUrl: string;
  replyTweetId: string | null;
  replyDelaySeconds: number | null;
  replyText: string | null;
}

const MIN_REPLY_DELAY_SECONDS = 15;
const MAX_REPLY_DELAY_SECONDS = 45;

let cachedUsername: string | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pickRandomReplyDelaySeconds(): number {
  const span = MAX_REPLY_DELAY_SECONDS - MIN_REPLY_DELAY_SECONDS + 1;
  return MIN_REPLY_DELAY_SECONDS + Math.floor(Math.random() * span);
}

export function isXConfigured(config: AppConfig): boolean {
  return Boolean(
    config.xApiKey &&
      config.xApiSecret &&
      config.xAccessToken &&
      config.xAccessSecret,
  );
}

/**
 * Uploads a crisp H.264 MP4 clip and publishes:
 * 1. Clean main post (native video + caption ONLY — zero credits, @mentions, or YouTube links).
 * 2. Optional first reply credit after a random 15-45s human-like delay (strictly minimal lowercase).
 */
export async function postVideoToX(
  config: AppConfig,
  params: {
    videoPath: string;
    caption: string;
    firstReplyCredit?: string | null;
  },
): Promise<XPostResult> {
  if (!isXConfigured(config)) {
    throw new Error(
      "X API keys are not configured. Add X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, and X_ACCESS_SECRET to .env.",
    );
  }

  const cleanMainCaption = sanitizeMainPostCaption(params.caption);
  if (!cleanMainCaption) {
    throw new Error("Main post caption is empty after sanitization.");
  }

  const client = new TwitterApi({
    appKey: config.xApiKey!,
    appSecret: config.xApiSecret!,
    accessToken: config.xAccessToken!,
    accessSecret: config.xAccessSecret!,
  });

  console.log(`[xPoster] Uploading native video to X (${params.videoPath})...`);
  const mediaId = await client.v1.uploadMedia(params.videoPath, {
    mimeType: EUploadMimeType.Mp4,
    longVideo: true,
    target: "tweet",
  });

  console.log(`[xPoster] Video uploaded (media_id=${mediaId}). Publishing clean main post...`);
  const tweet = await client.v2.tweet({
    text: cleanMainCaption,
    media: {
      media_ids: [mediaId],
    },
  });

  const tweetId = tweet.data.id;

  if (!cachedUsername) {
    try {
      const me = await client.v2.me();
      cachedUsername = me.data.username;
    } catch {
      // Non-fatal: fallback to generic x.com/i/status URL
    }
  }

  const tweetUrl = cachedUsername
    ? `https://x.com/${cachedUsername}/status/${tweetId}`
    : `https://x.com/i/status/${tweetId}`;

  // Rule 2 & 5: Post minimal lowercase credit ONLY as first reply after random 15-45s delay
  let replyTweetId: string | null = null;
  let replyDelaySeconds: number | null = null;
  const cleanReply = params.firstReplyCredit
    ? normalizeReplyCredit(params.firstReplyCredit)
    : "";

  if (cleanReply) {
    replyDelaySeconds = pickRandomReplyDelaySeconds();
    console.log(
      `[xPoster] Waiting ${replyDelaySeconds}s before posting first-reply credit under ${tweetId}...`,
    );
    await sleep(replyDelaySeconds * 1_000);

    const reply = await client.v2.reply(cleanReply, tweetId);
    replyTweetId = reply.data.id;
    console.log(`[xPoster] First reply credit posted (${replyTweetId}): ${cleanReply.replace(/\n/g, " / ")}`);
  }

  return {
    tweetId,
    tweetUrl,
    replyTweetId,
    replyDelaySeconds,
    replyText: cleanReply || null,
  };
}
