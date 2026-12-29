import { spawn } from "node:child_process";
import { unlink } from "node:fs/promises";
import { ViralMomentAnalyzer } from "./analyzer.js";
import { clipYouTubeVideo, ensureUnderTelegramSizeLimit } from "./clipper.js";
import { loadConfig, type AppConfig } from "./config.js";
import { buildRotatedReplyCredit, sanitizeMainPostCaption } from "./credits.js";
import { createDatabase, type DatabaseClient } from "./db.js";
import { fetchVideoDetailsViaMonid } from "./monid.js";
import {
  answerTelegramCallback,
  sendTelegramText,
  sendTelegramVideoFile,
  updateTelegramMessageButtons,
} from "./notify.js";
import { isXConfigured, postVideoToX } from "./xPoster.js";
import { fetchTimestampedTranscript, formatTimestampMMSS } from "./youtube.js";

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: {
      message_id: number;
      chat: { id: number };
    };
  };
}

const POLL_TIMEOUT_SECONDS = 30;
const TELEGRAM_VIDEO_UPLOAD_LIMIT_BYTES = 48 * 1024 * 1024;
const activeJobs = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRichVerbatimPost(caption: string): boolean {
  const trimmed = caption.trim();
  const hasQuotes = /[“”]/.test(trimmed) || (trimmed.match(/"/g)?.length ?? 0) >= 2;
  const hasParagraphs = trimmed.includes("\n\n");
  return trimmed.length >= 240 && hasQuotes && hasParagraphs;
}

function sliceFormattedTranscriptWindow(
  formattedTranscript: string,
  startSeconds: number,
  endSeconds: number,
): string {
  const windowStart = Math.max(0, startSeconds - 6);
  const windowEnd = endSeconds + 8;
  const matchedLines: string[] = [];

  for (const line of formattedTranscript.split("\n")) {
    const m = line.match(/^\[(\d+):(\d{2})\]/);
    if (!m?.[1] || !m[2]) continue;
    const sec = Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10);
    if (sec >= windowStart && sec <= windowEnd) {
      matchedLines.push(line);
    }
  }

  return matchedLines.join("\n");
}

async function handleGetQuotes(
  config: AppConfig,
  db: DatabaseClient,
  leadId: number,
  forceRegenerate = false,
): Promise<void> {
  if (activeJobs.has(leadId)) {
    await sendTelegramText(config, `⏳ Lead #${leadId} is already being processed...`);
    return;
  }

  activeJobs.add(leadId);
  try {
    const lead = await db.getClipLeadById(leadId);
    if (!lead) {
      await sendTelegramText(config, `❌ Lead #${leadId} was not found in the database.`);
      return;
    }

    let mainPost = sanitizeMainPostCaption(lead.x_caption_draft);
    let replyCredit = lead.first_reply_credit;

    // If the saved caption is short / lacks full verbatim clip dialogue, generate it directly from the exact clip transcript
    if (forceRegenerate || !isRichVerbatimPost(mainPost)) {
      await sendTelegramText(
        config,
        `📝 Pulling exact verbatim quotes from Lead #${leadId} (${formatTimestampMMSS(lead.start_seconds)} - ${formatTimestampMMSS(lead.end_seconds)})...`,
      );

      const transcript = await fetchTimestampedTranscript(
        lead.video_id,
        5,
        config.monidApiKey,
      );

      let videoTitle = lead.title;
      let channelName = "";
      let channelHandle = "";
      let videoDescription = "";

      if (config.monidApiKey) {
        const details = await fetchVideoDetailsViaMonid(config.monidApiKey, lead.video_id);
        if (details) {
          videoTitle = details.title || videoTitle;
          channelName = details.channelName || channelName;
          channelHandle = details.channelHandle || channelHandle;
          videoDescription = details.description || "";
        }
      }

      if (transcript.status === "ok") {
        if (!videoDescription && transcript.description) {
          videoDescription = transcript.description;
        }

        // Handle legacy MMSS timestamps if needed
        let startSec = lead.start_seconds;
        let endSec = lead.end_seconds;
        const realDur = transcript.estimatedDurationSeconds;
        if (startSec >= realDur - 5 && startSec >= 100) {
          const mmS = Math.floor(startSec / 100);
          const ssS = startSec % 100;
          const mmE = Math.floor(endSec / 100);
          const ssE = endSec % 100;
          if (ssS < 60 && ssE < 60 && mmS * 60 + ssS < realDur) {
            startSec = mmS * 60 + ssS;
            endSec = Math.min(realDur, mmE * 60 + ssE);
          }
        }

        const excerpt = sliceFormattedTranscriptWindow(
          transcript.formattedTranscript,
          startSec,
          endSec,
        );

        if (excerpt.trim().length > 30) {
          const analyzer = new ViralMomentAnalyzer(config);
          mainPost = await analyzer.generateVerbatimPostFromExcerpt({
            leadTitle: lead.title,
            videoTitle,
            channelName: channelName || "YouTube",
            excerptTranscript: excerpt,
            startLabel: formatTimestampMMSS(startSec),
            endLabel: formatTimestampMMSS(endSec),
          });
          await db.updateClipLeadCaption(lead.id, mainPost).catch(() => {});
        }
      } else {
        // Fallback: let Gemini listen directly to the exact clip window on YouTube
        const analyzer = new ViralMomentAnalyzer(config);
        mainPost = await analyzer.generateVerbatimPostFromVideoUrl({
          videoId: lead.video_id,
          leadTitle: lead.title,
          videoTitle,
          channelName: channelName || "YouTube",
          startLabel: formatTimestampMMSS(lead.start_seconds),
          endLabel: formatTimestampMMSS(lead.end_seconds),
        });
        await db.updateClipLeadCaption(lead.id, mainPost).catch(() => {});
      }

      if (!replyCredit && (channelHandle || channelName)) {
        replyCredit = buildRotatedReplyCredit({
          channelHandle: channelHandle || channelName,
          channelName: channelName || channelHandle,
          videoDescription,
        }).replyText;
      }
    }

    // Pop up Message 1 (clean ready-to-copy Main Post) and Message 2 (ready-to-copy First Reply Credit)
    if (mainPost) {
      await sendTelegramText(config, mainPost);
    }
    if (replyCredit) {
      await sleep(300);
      await sendTelegramText(config, replyCredit);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[listener] Error getting quotes for Lead #${leadId}:`, msg);
    await sendTelegramText(config, `❌ Could not build quotes for Lead #${leadId}:\n${msg.slice(0, 500)}`);
  } finally {
    activeJobs.delete(leadId);
  }
}

async function handleClipAndOptionalPost(
  config: AppConfig,
  db: DatabaseClient,
  options: {
    leadId: number;
    postToX: boolean;
    startOverride?: number;
    endOverride?: number;
    sourceMessageId?: number;
  },
): Promise<void> {
  const { leadId, postToX, startOverride, endOverride, sourceMessageId } = options;

  if (activeJobs.has(leadId)) {
    await sendTelegramText(config, `⏳ Lead #${leadId} is already being processed...`);
    return;
  }

  activeJobs.add(leadId);
  try {
    const lead = await db.getClipLeadById(leadId);
    if (!lead) {
      await sendTelegramText(config, `❌ Lead #${leadId} was not found in the database.`);
      return;
    }

    if (postToX && lead.status === "posted" && lead.x_post_url) {
      await sendTelegramText(
        config,
        `ℹ️ Lead #${leadId} was already posted to X:\n${lead.x_post_url}`,
      );
      return;
    }

    if (postToX && !isXConfigured(config)) {
      await sendTelegramText(
        config,
        `⚠️ X API keys aren't configured yet.\n\nAdd X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, and X_ACCESS_SECRET to your local .env file (Free tier at developer.x.com with "Read and write" permissions), then restart the listener.\n\nTip: You can tap "🎬 Clip 1080p" right now to test crisp video clipping!`,
      );
      return;
    }

    const startSec = startOverride ?? lead.start_seconds;
    const endSec = endOverride ?? lead.end_seconds;
    const rangeLabel = `${formatTimestampMMSS(startSec)} - ${formatTimestampMMSS(endSec)}`;

    await sendTelegramText(
      config,
      `🎬 Trimming crisp 1080p clip for Lead #${leadId} (${rangeLabel})...\n"${lead.title}"`,
    );

    const clip = await clipYouTubeVideo(config, {
      videoId: lead.video_id,
      startSeconds: startSec,
      endSeconds: endSec,
      leadId: lead.id,
      keyQuote: lead.key_quote,
    });

    const actualRangeLabel = `${formatTimestampMMSS(clip.startSeconds)} - ${formatTimestampMMSS(clip.endSeconds)}`;
    const sizeMb = (clip.sizeBytes / (1024 * 1024)).toFixed(1);
    const qualityTag = clip.usedPremiumCookies
      ? "1080p (YouTube Premium cookies)"
      : "1080p H.264 High Profile";

    if (!postToX) {
      const prepared = await ensureUnderTelegramSizeLimit(
        clip.filePath,
        clip.sizeBytes,
        TELEGRAM_VIDEO_UPLOAD_LIMIT_BYTES,
      );
      const sendSizeMb = (prepared.sizeBytes / (1024 * 1024)).toFixed(1);

      let previewSent = false;
      if (prepared.sizeBytes <= TELEGRAM_VIDEO_UPLOAD_LIMIT_BYTES) {
        const videoCaption = `🎬 Lead #${lead.id} (${actualRangeLabel}, ${sendSizeMb} MB, ${qualityTag})\n\n${lead.title}`;
        previewSent = await sendTelegramVideoFile(config, prepared.filePath, videoCaption);
        if (!previewSent) {
          await sleep(2_500);
          previewSent = await sendTelegramVideoFile(config, prepared.filePath, videoCaption);
        }
      }

      if (previewSent) {
        // Delete local MP4(s) right after Telegram confirms delivery so disk space never fills up
        await unlink(clip.filePath).catch(() => {});
        if (prepared.tempCopyPath) {
          await unlink(prepared.tempCopyPath).catch(() => {});
        }
      } else if (prepared.tempCopyPath) {
        await unlink(prepared.tempCopyPath).catch(() => {});
      }

      const lines = previewSent
        ? [
            `✅ Delivered to Telegram & auto-cleaned from local disk!`,
            `Specs: ${sendSizeMb} MB | ${clip.durationSeconds}s (${actualRangeLabel}) | ${qualityTag}`,
          ]
        : [
            `⚠️ Telegram video upload failed (${sendSizeMb} MB) — kept locally so you don't lose it:`,
            `File: ${clip.filePath}`,
            `Specs: ${sizeMb} MB | ${clip.durationSeconds}s (${actualRangeLabel}) | ${qualityTag}`,
          ];

      if (clip.realignedNote) {
        lines.push(`🔄 ${clip.realignedNote}`);
      }
      if (clip.cookieFallbackNote) {
        lines.push(`Note: ${clip.cookieFallbackNote}`);
      }
      await sendTelegramText(config, lines.join("\n"));

      // Send clean main post + first reply credit as separate 1-tap copy messages
      const cleanCaption = sanitizeMainPostCaption(lead.x_caption_draft);
      if (cleanCaption) {
        await sendTelegramText(config, cleanCaption);
      }
      if (lead.first_reply_credit) {
        await sendTelegramText(config, lead.first_reply_credit);
      }
      return;
    }

    await sendTelegramText(
      config,
      `📤 Uploading ${sizeMb} MB ${qualityTag} clip to X for Lead #${leadId}...` +
        (lead.first_reply_credit
          ? `\n(Credit reply will post automatically 15-45s after the main tweet.)`
          : ""),
    );

    const posted = await postVideoToX(config, {
      videoPath: clip.filePath,
      caption: lead.x_caption_draft,
      firstReplyCredit: lead.first_reply_credit,
    });

    await unlink(clip.filePath).catch(() => {});

    await db.updateClipLeadStatus(lead.id, "posted", posted.tweetUrl);

    if (sourceMessageId) {
      await updateTelegramMessageButtons(config, sourceMessageId, {
        inline_keyboard: [[{ text: "✅ Posted to X — View Post", url: posted.tweetUrl }]],
      });
    }

    const replySummary = posted.replyTweetId
      ? `\nFirst reply credit posted after ${posted.replyDelaySeconds}s:\n${posted.replyText}`
      : "";

    await sendTelegramText(
      config,
      `🚀 Posted Lead #${lead.id} to X!\n${posted.tweetUrl}\n\nClip: ${sizeMb} MB | ${clip.durationSeconds}s | ${qualityTag}${replySummary}`,
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[listener] Error handling Lead #${leadId}:`, msg);
    await sendTelegramText(config, `❌ Failed on Lead #${leadId}:\n${msg.slice(0, 700)}`);
  } finally {
    activeJobs.delete(leadId);
  }
}

async function handleCallbackQuery(
  config: AppConfig,
  db: DatabaseClient,
  query: NonNullable<TelegramUpdate["callback_query"]>,
): Promise<void> {
  const chatId = query.message?.chat.id;
  if (!chatId || String(chatId) !== config.telegramChatId) {
    return;
  }

  const data = query.data ?? "";
  const [action, rawId] = data.split(":");
  const leadId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;

  if (!Number.isFinite(leadId)) {
    await answerTelegramCallback(config, query.id, "Invalid lead ID");
    return;
  }

  if (action === "skip") {
    await answerTelegramCallback(config, query.id, `Skipped Lead #${leadId}`);
    await db.updateClipLeadStatus(leadId, "skipped");
    if (query.message?.message_id) {
      await updateTelegramMessageButtons(config, query.message.message_id, {
        inline_keyboard: [[{ text: "⏭️ Skipped", callback_data: "noop" }]],
      });
    }
    return;
  }

  if (action === "quotes") {
    await answerTelegramCallback(config, query.id, `Loading verbatim quotes for Lead #${leadId}...`);
    void handleGetQuotes(config, db, leadId, false);
    return;
  }

  if (action === "clip") {
    await answerTelegramCallback(config, query.id, `Clipping Lead #${leadId} at 1080p...`);
    void handleClipAndOptionalPost(config, db, {
      leadId,
      postToX: false,
      sourceMessageId: query.message?.message_id,
    });
    return;
  }

  if (action === "post") {
    await answerTelegramCallback(config, query.id, `Approved Lead #${leadId} — starting...`);
    void handleClipAndOptionalPost(config, db, {
      leadId,
      postToX: true,
      sourceMessageId: query.message?.message_id,
    });
    return;
  }

  await answerTelegramCallback(config, query.id);
}

async function handleTextCommand(
  config: AppConfig,
  db: DatabaseClient,
  message: NonNullable<TelegramUpdate["message"]>,
): Promise<void> {
  if (String(message.chat.id) !== config.telegramChatId) {
    return;
  }

  const text = message.text?.trim() ?? "";
  if (!text.startsWith("/")) return;

  const [rawCmd, ...rest] = text.split(/\s+/);
  const cmd = rawCmd?.toLowerCase().split("@")[0];

  if (cmd === "/help" || cmd === "/start") {
    await sendTelegramText(
      config,
      [
        "🤖 Clip Scout Bot — Telegram Controls",
        "",
        "Tap buttons on any alert card, or use commands:",
        "/quotes <id> — Get exact verbatim long-form post + source credit reply",
        "/clip <id> [startSec] [endSec] — Trim crisp 1080p MP4 (auto-cleans PC after delivery)",
        "/post <id> [startSec] [endSec] — Trim 1080p clip & post to X",
        "/caption <id> <new caption> — Edit a lead's X caption before posting",
        "/scan — Run an immediate YouTube watchlist scan now",
        "",
        `X Posting Status: ${isXConfigured(config) ? "READY" : "Waiting for X API keys in .env"}`,
      ].join("\n"),
    );
    return;
  }

  if (cmd === "/scan") {
    await sendTelegramText(config, "🔍 Starting an immediate YouTube watchlist scan...");
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const child = spawn(npmBin, ["run", "scan"], {
      cwd: config.projectRoot,
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    child.unref();
    return;
  }

  if (cmd === "/caption") {
    const leadId = rest[0] ? Number.parseInt(rest[0], 10) : Number.NaN;
    const newCaption = text.replace(/^\/caption(?:@\S+)?\s+\d+\s*/i, "").trim();
    if (!Number.isFinite(leadId) || !newCaption) {
      await sendTelegramText(config, "Usage: /caption <lead_id> <new caption text>");
      return;
    }

    await db.updateClipLeadCaption(leadId, newCaption);
    await sendTelegramText(
      config,
      `✏️ Updated caption for Lead #${leadId}:\n\n${newCaption}`,
      message.message_id,
    );
    return;
  }

  if (cmd === "/quotes") {
    const leadId = rest[0] ? Number.parseInt(rest[0], 10) : Number.NaN;
    if (!Number.isFinite(leadId)) {
      await sendTelegramText(config, "Usage: /quotes <lead_id>");
      return;
    }
    const force = rest.includes("--fresh");
    void handleGetQuotes(config, db, leadId, force);
    return;
  }

  if (cmd === "/post" || cmd === "/clip") {
    const leadId = rest[0] ? Number.parseInt(rest[0], 10) : Number.NaN;
    if (!Number.isFinite(leadId)) {
      await sendTelegramText(config, `Usage: ${cmd} <lead_id> [startSec] [endSec]`);
      return;
    }

    const startOverride = rest[1] ? Number.parseInt(rest[1], 10) : undefined;
    const endOverride = rest[2] ? Number.parseInt(rest[2], 10) : undefined;

    void handleClipAndOptionalPost(config, db, {
      leadId,
      postToX: cmd === "/post",
      startOverride: Number.isFinite(startOverride) ? startOverride : undefined,
      endOverride: Number.isFinite(endOverride) ? endOverride : undefined,
    });
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.telegramBotToken || !config.telegramChatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env.");
  }

  const db = createDatabase(config);
  let offset = 0;

  console.log("=== Clip Scout Telegram Approval Listener ===");
  console.log(
    `[listener] Storage: ${db.mode} | X Posting: ${isXConfigured(config) ? "ENABLED" : "NOT CONFIGURED (clip-only until X keys added)"} | Cookies browser: ${config.ytDlpCookiesBrowser ?? "none"}`,
  );
  console.log("[listener] Polling Telegram for button taps and commands...");

  while (true) {
    try {
      const url =
        `https://api.telegram.org/bot${config.telegramBotToken}/getUpdates` +
        `?timeout=${POLL_TIMEOUT_SECONDS}&offset=${offset}&allowed_updates=${encodeURIComponent(JSON.stringify(["message", "callback_query"]))}`;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), (POLL_TIMEOUT_SECONDS + 10) * 1000);

      let updates: TelegramUpdate[] = [];
      try {
        const res = await fetch(url, { signal: controller.signal });
        const json = (await res.json()) as { ok?: boolean; result?: TelegramUpdate[]; description?: string };
        if (!res.ok || !json.ok) {
          throw new Error(json.description ?? `HTTP ${res.status}`);
        }
        updates = json.result ?? [];
      } finally {
        clearTimeout(timeout);
      }

      for (const update of updates) {
        offset = update.update_id + 1;

        if (update.callback_query) {
          await handleCallbackQuery(config, db, update.callback_query);
        } else if (update.message) {
          await handleTextCommand(config, db, update.message);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.toLowerCase().includes("abort")) {
        console.warn(`[listener] Poll error (${msg}). Retrying in 5s...`);
        await sleep(5_000);
      }
    }
  }
}

main().catch((error) => {
  console.error("[listener] Fatal error:", error);
  process.exit(1);
});
