import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ViralMoment } from "./analyzer.js";
import type { AppConfig } from "./config.js";
import { isXConfigured } from "./xPoster.js";
import type { XRadarReport } from "./xRadar.js";
import { formatTimestampMMSS, type VideoCandidate } from "./youtube.js";

const TELEGRAM_TIMEOUT_MS = 15_000;
const TELEGRAM_VIDEO_TIMEOUT_MS = 300_000;
const TELEGRAM_MAX_LENGTH = 4096;

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

/**
 * Escapes text for Telegram MarkdownV2 parse mode.
 */
function escapeMarkdownV2(text: string): string {
  return text.replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

function escapeMarkdownV2Url(url: string): string {
  return url.replace(/([)\\])/g, "\\$1");
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

function buildLeadKeyboard(
  config: AppConfig,
  leadId?: number,
): InlineKeyboardMarkup | undefined {
  if (!leadId) return undefined;

  if (isXConfigured(config)) {
    return {
      inline_keyboard: [
        [
          { text: "🎬 Clip 1080p", callback_data: `clip:${leadId}` },
          { text: "📝 Get Quotes", callback_data: `quotes:${leadId}` },
        ],
        [
          { text: "✅ Post to X", callback_data: `post:${leadId}` },
          { text: "❌ Skip", callback_data: `skip:${leadId}` },
        ],
      ],
    };
  }

  return {
    inline_keyboard: [
      [
        { text: "🎬 Clip 1080p", callback_data: `clip:${leadId}` },
        { text: "📝 Get Quotes", callback_data: `quotes:${leadId}` },
      ],
      [{ text: "❌ Skip", callback_data: `skip:${leadId}` }],
    ],
  };
}

function formatPublishedDisplay(video: VideoCandidate): string {
  if (video.publishedAtExact) {
    return video.publishedAt.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  }
  if (video.publishedLabel) {
    return `${video.publishedLabel} (exact time missing)`;
  }
  return "Missing";
}

function formatViewsDisplay(video: VideoCandidate): string {
  if (!video.views || video.views <= 0) return "Missing";
  const ageHours = Math.max(1, (Date.now() - video.publishedAt.getTime()) / (60 * 60 * 1000));
  const vph = Math.round(video.views / ageHours);
  return `${video.views.toLocaleString("en-US")} (~${vph.toLocaleString("en-US")}/hr)`;
}

function formatTelegramMarkdownV2(
  video: VideoCandidate,
  moment: ViralMoment,
  xRadar: XRadarReport | null,
  leadId?: number,
  firstReplyCredit?: string | null,
): string {
  const startLabel = formatTimestampMMSS(moment.start_seconds);
  const endLabel = formatTimestampMMSS(moment.end_seconds);
  const durationSeconds = Math.max(1, moment.end_seconds - moment.start_seconds);
  const timestampLink = `https://youtu.be/${video.videoId}?t=${moment.start_seconds}`;
  const leadBadge = leadId ? ` \\#${leadId}` : "";

  const lines: string[] = [
    `*CLIP LEAD${leadBadge} \\[${moment.viral_score}/10\\]* — *${escapeMarkdownV2(moment.title)}*`,
    "",
    `*Title:* ${escapeMarkdownV2(truncateText(video.title, 150))}`,
    `*Channel:* ${escapeMarkdownV2(video.channelName)} \\(${escapeMarkdownV2(video.channelHandle)}\\)`,
    `*Published:* ${escapeMarkdownV2(formatPublishedDisplay(video))}`,
    `*Views:* ${escapeMarkdownV2(formatViewsDisplay(video))}`,
    `*URL:* [${escapeMarkdownV2(timestampLink)}](${escapeMarkdownV2Url(timestampLink)})`,
    "",
    `*Why It Clips Well:* ${escapeMarkdownV2(moment.why_it_works)}`,
    `*Moment to Cut:* \`${escapeMarkdownV2(`${startLabel} - ${endLabel}`)}\` \\(${durationSeconds}s\\) — ${escapeMarkdownV2(moment.moment_to_cut)}`,
  ];

  if (moment.key_quote) {
    lines.push("", `*Verbatim Quote:*`, `_"${escapeMarkdownV2(truncateText(moment.key_quote, 500))}"_`);
  }

  lines.push(
    "",
    `*Main Post \\(Tap "Get Quotes" to Copy Clean\\):*`,
    escapeMarkdownV2(truncateText(moment.x_caption_draft, 1800)),
  );

  if (firstReplyCredit) {
    lines.push(
      "",
      `*First Reply Credit \\(Post 15\\-45s Later\\):*`,
      `\`${escapeMarkdownV2(firstReplyCredit)}\``,
    );
  }

  if (xRadar) {
    lines.push(
      "",
      `*X Radar \\[${escapeMarkdownV2(xRadar.saturation)}\\]:* ${escapeMarkdownV2(xRadar.summary)}`,
    );
    if (xRadar.topPostUrl) {
      lines.push(
        `*Top X Post:* [View on X](${escapeMarkdownV2Url(xRadar.topPostUrl)})`,
      );
    }
  }

  return truncateText(lines.join("\n"), TELEGRAM_MAX_LENGTH);
}

function formatPlainTextFallback(
  video: VideoCandidate,
  moment: ViralMoment,
  xRadar: XRadarReport | null,
  leadId?: number,
  firstReplyCredit?: string | null,
): string {
  const startLabel = formatTimestampMMSS(moment.start_seconds);
  const endLabel = formatTimestampMMSS(moment.end_seconds);
  const durationSeconds = Math.max(1, moment.end_seconds - moment.start_seconds);
  const timestampLink = `https://youtu.be/${video.videoId}?t=${moment.start_seconds}`;
  const leadBadge = leadId ? ` #${leadId}` : "";

  const parts = [
    `CLIP LEAD${leadBadge} [${moment.viral_score}/10] — ${moment.title}`,
    "",
    `Title: ${video.title}`,
    `Channel: ${video.channelName} (${video.channelHandle})`,
    `Published: ${formatPublishedDisplay(video)}`,
    `Views: ${formatViewsDisplay(video)}`,
    `URL: ${timestampLink}`,
    "",
    `Why It Clips Well: ${moment.why_it_works}`,
    `Moment to Cut: ${startLabel} - ${endLabel} (${durationSeconds}s) — ${moment.moment_to_cut}`,
  ];

  if (moment.key_quote) {
    parts.push("", `Verbatim Quote:`, `"${moment.key_quote}"`);
  }

  parts.push("", `Main Post (Tap "Get Quotes" to Copy Clean):`, moment.x_caption_draft);

  if (firstReplyCredit) {
    parts.push("", `First Reply Credit (Post 15-45s Later):`, firstReplyCredit);
  }

  if (xRadar) {
    parts.push("", `X Radar [${xRadar.saturation}]: ${xRadar.summary}`);
    if (xRadar.topPostUrl) {
      parts.push(`Top X Post: ${xRadar.topPostUrl}`);
    }
  }

  return truncateText(parts.join("\n"), TELEGRAM_MAX_LENGTH);
}

async function postTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  options?: {
    parseMode?: "MarkdownV2";
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: number;
  },
): Promise<{ ok: boolean; messageId?: number; errorDescription?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);

  try {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: false,
    };
    if (options?.parseMode) {
      payload["parse_mode"] = options.parseMode;
    }
    if (options?.replyMarkup) {
      payload["reply_markup"] = options.replyMarkup;
    }
    if (options?.replyToMessageId) {
      payload["reply_to_message_id"] = options.replyToMessageId;
    }

    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { message_id?: number };
      description?: string;
    };

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        errorDescription: data.description ?? `HTTP ${response.status}`,
      };
    }

    return { ok: true, messageId: data.result?.message_id };
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendTelegramLeadAlert(
  config: AppConfig,
  video: VideoCandidate,
  moment: ViralMoment,
  xRadar: XRadarReport | null = null,
  leadId?: number,
  firstReplyCredit?: string | null,
): Promise<boolean> {
  const plainMessage = formatPlainTextFallback(
    video,
    moment,
    xRadar,
    leadId,
    firstReplyCredit,
  );

  if (!config.telegramBotToken || !config.telegramChatId) {
    console.log("\n================= [TELEGRAM DRY RUN] =================");
    console.log(plainMessage);
    console.log("======================================================\n");
    return false;
  }

  const replyMarkup = buildLeadKeyboard(config, leadId);
  const markdownMessage = formatTelegramMarkdownV2(
    video,
    moment,
    xRadar,
    leadId,
    firstReplyCredit,
  );
  const firstTry = await postTelegramMessage(
    config.telegramBotToken,
    config.telegramChatId,
    markdownMessage,
    { parseMode: "MarkdownV2", replyMarkup },
  );

  if (firstTry.ok) {
    return true;
  }

  console.warn(
    `[notify] MarkdownV2 send failed (${firstTry.errorDescription}); retrying as plain text...`,
  );

  const fallbackTry = await postTelegramMessage(
    config.telegramBotToken,
    config.telegramChatId,
    plainMessage,
    { replyMarkup },
  );

  if (!fallbackTry.ok) {
    console.error(
      `[notify] Telegram delivery failed for ${video.videoId}: ${fallbackTry.errorDescription}`,
    );
    return false;
  }

  return true;
}

export async function sendTelegramText(
  config: AppConfig,
  text: string,
  replyToMessageId?: number,
): Promise<void> {
  if (!config.telegramBotToken || !config.telegramChatId) return;
  await postTelegramMessage(
    config.telegramBotToken,
    config.telegramChatId,
    truncateText(text, TELEGRAM_MAX_LENGTH),
    { replyToMessageId },
  );
}

export async function answerTelegramCallback(
  config: AppConfig,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  if (!config.telegramBotToken) return;
  await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text: text?.slice(0, 180),
    }),
  }).catch(() => {});
}

export async function updateTelegramMessageButtons(
  config: AppConfig,
  messageId: number,
  replyMarkup: InlineKeyboardMarkup,
): Promise<void> {
  if (!config.telegramBotToken || !config.telegramChatId) return;
  await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: config.telegramChatId,
      message_id: messageId,
      reply_markup: replyMarkup,
    }),
  }).catch(() => {});
}

export async function sendTelegramVideoFile(
  config: AppConfig,
  videoPath: string,
  caption: string,
): Promise<boolean> {
  if (!config.telegramBotToken || !config.telegramChatId) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_VIDEO_TIMEOUT_MS);

  try {
    const fileBuffer = await readFile(videoPath);
    const form = new FormData();
    form.append("chat_id", config.telegramChatId);
    form.append("caption", truncateText(caption, 1000));
    form.append("supports_streaming", "true");
    form.append(
      "video",
      new Blob([fileBuffer], { type: "video/mp4" }),
      path.basename(videoPath),
    );

    const response = await fetch(
      `https://api.telegram.org/bot${config.telegramBotToken}/sendVideo`,
      {
        method: "POST",
        signal: controller.signal,
        body: form,
      },
    );
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean };
    return response.ok && Boolean(data.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
