import type { ViralMoment } from "./analyzer.js";
import type { AppConfig } from "./config.js";
import type { XRadarReport } from "./xRadar.js";
import { formatTimestampMMSS, type VideoCandidate } from "./youtube.js";

const TELEGRAM_TIMEOUT_MS = 12_000;
const TELEGRAM_MAX_LENGTH = 4096;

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

function formatTelegramMarkdownV2(
  video: VideoCandidate,
  moment: ViralMoment,
  xRadar: XRadarReport | null,
): string {
  const startLabel = formatTimestampMMSS(moment.start_seconds);
  const endLabel = formatTimestampMMSS(moment.end_seconds);
  const durationSeconds = Math.max(1, moment.end_seconds - moment.start_seconds);
  const timestampLink = `https://youtu.be/${video.videoId}?t=${moment.start_seconds}`;

  const lines: string[] = [
    `*CLIP LEAD \\[${moment.viral_score}/10\\]* — *${escapeMarkdownV2(moment.title)}*`,
    "",
    `*Channel:* ${escapeMarkdownV2(video.channelName)} \\(${escapeMarkdownV2(video.channelHandle)}\\)`,
    `*Video:* ${escapeMarkdownV2(truncateText(video.title, 140))}`,
    `*Views:* ${escapeMarkdownV2(video.views.toLocaleString("en-US"))}`,
    `*Clip Window:* \`${escapeMarkdownV2(`${startLabel} - ${endLabel}`)}\` \\(${durationSeconds}s\\)`,
    `*Direct Jump:* [${escapeMarkdownV2(timestampLink)}](${escapeMarkdownV2Url(timestampLink)})`,
    "",
    `*Why It Works:*`,
    escapeMarkdownV2(moment.why_it_works),
    "",
    `*Key Quote:*`,
    `_"${escapeMarkdownV2(truncateText(moment.key_quote, 500))}"_`,
    "",
    `*Draft X Caption:*`,
    escapeMarkdownV2(truncateText(moment.x_caption_draft, 1400)),
  ];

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
): string {
  const startLabel = formatTimestampMMSS(moment.start_seconds);
  const endLabel = formatTimestampMMSS(moment.end_seconds);
  const timestampLink = `https://youtu.be/${video.videoId}?t=${moment.start_seconds}`;

  const parts = [
    `CLIP LEAD [${moment.viral_score}/10] — ${moment.title}`,
    "",
    `Channel: ${video.channelName} (${video.channelHandle})`,
    `Video: ${video.title}`,
    `Views: ${video.views.toLocaleString("en-US")}`,
    `Clip Window: ${startLabel} - ${endLabel}`,
    `Direct Jump: ${timestampLink}`,
    "",
    `Why It Works:`,
    moment.why_it_works,
    "",
    `Key Quote:`,
    `"${moment.key_quote}"`,
    "",
    `Draft X Caption:`,
    moment.x_caption_draft,
  ];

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
  parseMode?: "MarkdownV2",
): Promise<{ ok: boolean; errorDescription?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);

  try {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: false,
    };
    if (parseMode) {
      payload["parse_mode"] = parseMode;
    }

    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
    };

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        errorDescription: data.description ?? `HTTP ${response.status}`,
      };
    }

    return { ok: true };
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendTelegramLeadAlert(
  config: AppConfig,
  video: VideoCandidate,
  moment: ViralMoment,
  xRadar: XRadarReport | null = null,
): Promise<boolean> {
  const plainMessage = formatPlainTextFallback(video, moment, xRadar);

  if (!config.telegramBotToken || !config.telegramChatId) {
    console.log("\n================= [TELEGRAM DRY RUN] =================");
    console.log(plainMessage);
    console.log("======================================================\n");
    return false;
  }

  const markdownMessage = formatTelegramMarkdownV2(video, moment, xRadar);
  const firstTry = await postTelegramMessage(
    config.telegramBotToken,
    config.telegramChatId,
    markdownMessage,
    "MarkdownV2",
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
  );

  if (!fallbackTry.ok) {
    console.error(
      `[notify] Telegram delivery failed for ${video.videoId}: ${fallbackTry.errorDescription}`,
    );
    return false;
  }

  return true;
}
