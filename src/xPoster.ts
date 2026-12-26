import { EUploadMimeType, TwitterApi } from "twitter-api-v2";
import type { AppConfig } from "./config.js";

export interface XPostResult {
  tweetId: string;
  tweetUrl: string;
}

let cachedUsername: string | null = null;

export function isXConfigured(config: AppConfig): boolean {
  return Boolean(
    config.xApiKey &&
      config.xApiSecret &&
      config.xAccessToken &&
      config.xAccessSecret,
  );
}

/**
 * Uploads a crisp H.264 MP4 clip and posts it to X with the draft caption.
 * Uses X's Free API tier (OAuth 1.0a with Read + Write permissions).
 */
export async function postVideoToX(
  config: AppConfig,
  params: {
    videoPath: string;
    caption: string;
  },
): Promise<XPostResult> {
  if (!isXConfigured(config)) {
    throw new Error(
      "X API keys are not configured. Add X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, and X_ACCESS_SECRET to .env.",
    );
  }

  const client = new TwitterApi({
    appKey: config.xApiKey!,
    appSecret: config.xApiSecret!,
    accessToken: config.xAccessToken!,
    accessSecret: config.xAccessSecret!,
  });

  console.log(`[xPoster] Uploading video to X (${params.videoPath})...`);
  const mediaId = await client.v1.uploadMedia(params.videoPath, {
    mimeType: EUploadMimeType.Mp4,
    longVideo: true,
    target: "tweet",
  });

  console.log(`[xPoster] Video uploaded (media_id=${mediaId}). Publishing post...`);
  const tweet = await client.v2.tweet({
    text: params.caption.trim(),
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

  return { tweetId, tweetUrl };
}
