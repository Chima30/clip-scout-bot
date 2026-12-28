import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "./config.js";
import { createDatabase } from "./db.js";
import { fetchVideoDetailsViaMonid } from "./monid.js";
import { fetchTimestampedTranscript, formatTimestampMMSS } from "./youtube.js";

export interface ClipRequest {
  videoId: string;
  startSeconds: number;
  endSeconds: number;
  leadId?: number;
  keyQuote?: string;
}

export interface ClipResult {
  filePath: string;
  sizeBytes: number;
  durationSeconds: number;
  startSeconds: number;
  endSeconds: number;
  usedPremiumCookies: boolean;
  cookieFallbackNote: string | null;
  realignedNote: string | null;
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runProcess(command: string, args: readonly string[]): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (process.platform === "win32" && env["LOCALAPPDATA"]) {
      const wingetLinks = path.join(env["LOCALAPPDATA"], "Microsoft", "WinGet", "Links");
      if (existsSync(wingetLinks) && !(env["PATH"] ?? "").includes(wingetLinks)) {
        env["PATH"] = `${wingetLinks};${env["PATH"] ?? ""}`;
      }
    }

    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function findInWinGetPackages(exeName: string): string | null {
  const localAppData = process.env["LOCALAPPDATA"];
  if (!localAppData) return null;

  const linksCandidate = path.join(localAppData, "Microsoft", "WinGet", "Links", exeName);
  if (existsSync(linksCandidate)) {
    return linksCandidate;
  }

  const packagesDir = path.join(localAppData, "Microsoft", "WinGet", "Packages");
  if (!existsSync(packagesDir)) return null;

  try {
    const dirs = readdirSync(packagesDir, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const pkgRoot = path.join(packagesDir, dir.name);
      const direct = path.join(pkgRoot, exeName);
      if (existsSync(direct)) return direct;

      // Search 2 levels down (e.g. Gyan.FFmpeg.../ffmpeg-.../bin/ffmpeg.exe)
      const subEntries = readdirSync(pkgRoot, { withFileTypes: true });
      for (const sub of subEntries) {
        if (!sub.isDirectory()) continue;
        const binPath = path.join(pkgRoot, sub.name, "bin", exeName);
        if (existsSync(binPath)) return binPath;
        const nestedPath = path.join(pkgRoot, sub.name, exeName);
        if (existsSync(nestedPath)) return nestedPath;
      }
    }
  } catch {
    return null;
  }

  return null;
}

export async function resolveBinary(name: "yt-dlp" | "ffmpeg" | "deno"): Promise<string> {
  const exeName = process.platform === "win32" ? `${name}.exe` : name;

  // 1. Check WinGet Links / Packages first on Windows (works even before PATH refreshes)
  if (process.platform === "win32") {
    const wingetPath = findInWinGetPackages(exeName);
    if (wingetPath) return wingetPath;
  }

  // 2. Try PATH directly
  try {
    const check = await runProcess(name, ["--version"]);
    if (check.code === 0) return name;
  } catch {
    // Fall through
  }

  throw new Error(
    `Could not find "${name}". Install it with: winget install yt-dlp.yt-dlp Gyan.FFmpeg`,
  );
}

function findQuoteSecondsInFormattedTranscript(
  formattedTranscript: string,
  quote: string,
): number | null {
  const cleanWords = quote
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  if (cleanWords.length === 0) return null;

  const lines = formattedTranscript.split("\n");
  const parsed: Array<{ seconds: number; text: string }> = [];
  for (const line of lines) {
    const m = line.match(/^\[(\d+):(\d{2})\]\s*(.*)$/);
    if (!m?.[1] || !m[2]) continue;
    parsed.push({
      seconds: Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10),
      text: (m[3] ?? "").toLowerCase().replace(/[^a-z0-9\s]/g, " "),
    });
  }
  if (parsed.length === 0) return null;

  let bestScore = 0;
  let bestSeconds: number | null = null;
  const targetWords = new Set(cleanWords);

  // Slide a 5-line transcript window to locate the exact spoken quote
  for (let i = 0; i < parsed.length; i++) {
    const windowText = parsed
      .slice(i, i + 5)
      .map((p) => p.text)
      .join(" ");
    let hits = 0;
    for (const w of targetWords) {
      if (windowText.includes(w)) hits++;
    }
    const ratio = hits / targetWords.size;
    if (ratio > bestScore) {
      bestScore = ratio;
      bestSeconds = parsed[i]!.seconds;
    }
  }

  return bestScore >= 0.45 ? bestSeconds : null;
}

async function probeVideoDurationSeconds(
  ytDlpBin: string,
  denoBin: string | null,
  videoId: string,
  monidApiKey?: string | null,
): Promise<number | null> {
  if (monidApiKey) {
    const details = await fetchVideoDetailsViaMonid(monidApiKey, videoId).catch(() => null);
    if (details?.durationSeconds && details.durationSeconds > 0) {
      return details.durationSeconds;
    }
  }

  const args = ["--no-playlist", "--no-warnings", "--print", "duration"];
  if (denoBin) {
    args.push("--js-runtimes", `deno:${denoBin}`);
  }
  args.push(`https://www.youtube.com/watch?v=${videoId}`);

  try {
    const res = await runProcess(ytDlpBin, args);
    const parsed = Number.parseFloat(res.stdout.trim().split(/\s+/)[0] ?? "");
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
  } catch {
    return null;
  }
}

/**
 * Downloads only the requested clip window from YouTube at the sharpest 1080p bitrate
 * (using YouTube Premium cookies when available) and re-encodes with X-optimized
 * H.264 High Profile + AAC settings so X's transcoder keeps the video crystal clear.
 */
export async function clipYouTubeVideo(
  config: AppConfig,
  req: ClipRequest,
): Promise<ClipResult> {
  const ytDlpBin = await resolveBinary("yt-dlp");
  const ffmpegBin = await resolveBinary("ffmpeg");
  const denoBin = await resolveBinary("deno").catch(() => null);
  const ffmpegDir = path.isAbsolute(ffmpegBin) ? path.dirname(ffmpegBin) : null;

  await mkdir(config.clipsDir, { recursive: true });

  let startSeconds = Math.max(0, Math.floor(req.startSeconds));
  let endSeconds = Math.max(startSeconds + 5, Math.floor(req.endSeconds));
  const requestedDuration = Math.min(config.maxClipDurationSeconds, endSeconds - startSeconds);
  let realignedNote: string | null = null;
  let knownRealDuration: number | null = null;

  // Validate bounds against real video duration & self-heal drifted cloud timestamps via transcript
  const transcriptCheck = await fetchTimestampedTranscript(
    req.videoId,
    5,
    config.monidApiKey,
  ).catch(() => null);

  if (
    transcriptCheck &&
    transcriptCheck.status === "ok" &&
    transcriptCheck.estimatedDurationSeconds > 10
  ) {
    knownRealDuration = transcriptCheck.estimatedDurationSeconds;
  } else {
    // Even if video has NO captions, probe exact duration so ffmpeg never seeks past EOF
    knownRealDuration = await probeVideoDurationSeconds(
      ytDlpBin,
      denoBin,
      req.videoId,
      config.monidApiKey,
    );
  }

  if (knownRealDuration !== null && knownRealDuration > 10) {
    const realDur = knownRealDuration;
    if (startSeconds >= realDur - 5 || endSeconds > realDur + 15) {
      const quoteSec =
        req.keyQuote && transcriptCheck?.status === "ok"
          ? findQuoteSecondsInFormattedTranscript(transcriptCheck.formattedTranscript, req.keyQuote)
          : null;

      if (quoteSec !== null) {
        const newStart = Math.max(0, quoteSec - 25);
        const newEnd = Math.min(realDur, Math.max(newStart + 45, newStart + requestedDuration));
        realignedNote =
          `Auto-realigned drifted timestamps (${formatTimestampMMSS(startSeconds)}-${formatTimestampMMSS(endSeconds)}) ` +
          `to real quote location (${formatTimestampMMSS(newStart)}-${formatTimestampMMSS(newEnd)}) in ${formatTimestampMMSS(realDur)} video.`;
        console.warn(`[clipper] ${realignedNote}`);
        startSeconds = newStart;
        endSeconds = newEnd;
      } else {
        // Check if an older cloud lead stored MMSS digits as integer seconds (e.g. 11:02 -> 1102)
        const mmStart = Math.floor(startSeconds / 100);
        const ssStart = startSeconds % 100;
        const mmEnd = Math.floor(endSeconds / 100);
        const ssEnd = endSeconds % 100;
        const decodedStart = mmStart * 60 + ssStart;
        const decodedEnd = mmEnd * 60 + ssEnd;

        if (
          startSeconds >= 100 &&
          ssStart < 60 &&
          ssEnd < 60 &&
          decodedStart < realDur - 10 &&
          decodedEnd > decodedStart + 10 &&
          decodedEnd <= realDur + 10
        ) {
          const clampedEnd = Math.min(realDur, decodedEnd);
          realignedNote =
            `Decoded MMSS timestamp (${startSeconds}-${endSeconds}) -> exact ` +
            `${formatTimestampMMSS(decodedStart)}-${formatTimestampMMSS(clampedEnd)} in ${formatTimestampMMSS(realDur)} video.`;
          console.warn(`[clipper] ${realignedNote}`);
          startSeconds = decodedStart;
          endSeconds = clampedEnd;
        } else if (startSeconds >= realDur - 5) {
          throw new Error(
            `Clip start ${formatTimestampMMSS(startSeconds)} is past the end of this video (real length: ${formatTimestampMMSS(realDur)}, no captions available to auto-realign).\n` +
              `Watch https://youtu.be/${req.videoId} and send:\n` +
              `/clip ${req.leadId ?? req.videoId} <startSec> <endSec>`,
          );
        } else {
          endSeconds = realDur;
        }
      }
    }
  }

  const maxEnd = startSeconds + config.maxClipDurationSeconds;
  endSeconds = Math.min(endSeconds, maxEnd);
  if (knownRealDuration !== null && endSeconds > knownRealDuration) {
    endSeconds = knownRealDuration;
  }
  const durationSeconds = Math.max(5, endSeconds - startSeconds);

  const prefix = req.leadId ? `lead-${req.leadId}_${req.videoId}` : req.videoId;
  const baseName = `${prefix}_${startSeconds}-${endSeconds}`;
  const rawTemplate = path.join(config.clipsDir, `${baseName}.raw.%(ext)s`);
  const finalMp4Path = path.join(config.clipsDir, `${baseName}.mp4`);
  const videoUrl = `https://www.youtube.com/watch?v=${req.videoId}`;

  const buildYtDlpArgs = (cookieArgs: readonly string[], useSectionDownload: boolean): string[] => {
    const args: string[] = [
      "--no-playlist",
      "--no-warnings",
      // Highest-bitrate direct HTTPS 1080p video + audio (excludes HLS/m3u8 streams that fail in ffmpeg --download-sections)
      "-f",
      "bv*[protocol=https][width<=1920][height<=1920]+ba[protocol=https]/bv*[protocol^=http][protocol!*=m3u8][width<=1920][height<=1920]+ba[protocol^=http][protocol!*=m3u8]/best[width<=1920][height<=1920]",
      "-S",
      "proto:https,res:1080,vbr,fps,codec:h264:vp9:av01",
      "--merge-output-format",
      "mkv",
      "-o",
      rawTemplate,
    ];

    if (useSectionDownload) {
      args.push("--download-sections", `*${startSeconds}-${endSeconds}`, "--force-keyframes-at-cuts");
    }

    if (ffmpegDir) {
      args.push("--ffmpeg-location", ffmpegDir);
    }
    if (denoBin) {
      args.push("--js-runtimes", `deno:${denoBin}`);
    }

    args.push(...cookieArgs, videoUrl);
    return args;
  };

  let usedPremiumCookies = false;
  let cookieFallbackNote: string | null = null;
  let downloadedFullVideo = false;
  let dlResult: ExecResult;

  const defaultCookiesPath = path.join(config.projectRoot, "cookies.txt");
  const cookiesFilePath = config.ytDlpCookiesFile
    ? path.resolve(config.projectRoot, config.ytDlpCookiesFile)
    : existsSync(defaultCookiesPath)
      ? defaultCookiesPath
      : null;

  const attemptDownload = async (useSectionDownload: boolean): Promise<ExecResult> => {
    if (cookiesFilePath && existsSync(cookiesFilePath)) {
      console.log(`[clipper] Downloading 1080p using cookies file (${cookiesFilePath})...`);
      const res = await runProcess(
        ytDlpBin,
        buildYtDlpArgs(["--cookies", cookiesFilePath], useSectionDownload),
      );
      if (res.code === 0) {
        usedPremiumCookies = true;
        return res;
      }
      cookieFallbackNote = "cookies.txt download failed; fell back to standard 1080p";
      console.warn(`[clipper] ${cookieFallbackNote}. Retrying without cookies...`);
      return runProcess(ytDlpBin, buildYtDlpArgs([], useSectionDownload));
    }

    if (config.ytDlpCookiesBrowser) {
      console.log(
        `[clipper] Downloading 1080p using ${config.ytDlpCookiesBrowser} Premium session...`,
      );
      const res = await runProcess(
        ytDlpBin,
        buildYtDlpArgs(["--cookies-from-browser", config.ytDlpCookiesBrowser], useSectionDownload),
      );
      if (res.code === 0) {
        usedPremiumCookies = true;
        return res;
      }

      const errText = `${res.stderr}\n${res.stdout}`.toLowerCase();
      const isCookieLock =
        errText.includes("could not copy") ||
        errText.includes("dpapi") ||
        errText.includes("decrypt") ||
        errText.includes("cookie") ||
        errText.includes("database is locked") ||
        errText.includes("permission denied");

      if (isCookieLock) {
        cookieFallbackNote =
          "Chrome locked its cookie DB while open (used standard 1080p; close Chrome or export cookies.txt for 1080p Enhanced Bitrate)";
        console.warn(`[clipper] ${cookieFallbackNote}`);
        return runProcess(ytDlpBin, buildYtDlpArgs([], useSectionDownload));
      }
      return res;
    }

    console.log(`[clipper] Downloading crisp 1080p (${startSeconds}s-${endSeconds}s)...`);
    return runProcess(ytDlpBin, buildYtDlpArgs([], useSectionDownload));
  };

  dlResult = await attemptDownload(true);

  // Fallback: if YouTube remote section-seeking failed with an ffmpeg error on a valid video <= 25 min,
  // download the stream cleanly and perform the exact trim locally in ffmpeg (100% immune to remote seek bugs).
  const canFallbackToFullDownload =
    dlResult.code !== 0 && (knownRealDuration === null || knownRealDuration <= 25 * 60);
  if (canFallbackToFullDownload) {
    console.warn(
      `[clipper] Remote section seek failed — falling back to full download + local ffmpeg trim (${startSeconds}s-${endSeconds}s)...`,
    );
    // Clean any partial raw file from the failed attempt
    for (const stale of readdirSync(config.clipsDir).filter((f) =>
      f.startsWith(`${baseName}.raw.`),
    )) {
      await unlink(path.join(config.clipsDir, stale)).catch(() => {});
    }
    dlResult = await attemptDownload(false);
    if (dlResult.code === 0) {
      downloadedFullVideo = true;
    }
  }

  if (dlResult.code !== 0) {
    const details = (dlResult.stderr || dlResult.stdout).trim().slice(-500);
    throw new Error(`yt-dlp failed (exit ${dlResult.code}): ${details}`);
  }

  // Locate the downloaded raw file (mkv/mp4/webm)
  const rawCandidate = readdirSync(config.clipsDir).find((file) =>
    file.startsWith(`${baseName}.raw.`),
  );
  if (!rawCandidate) {
    throw new Error(`yt-dlp finished but no raw clip file was found for ${baseName}`);
  }
  const rawFilePath = path.join(config.clipsDir, rawCandidate);

  try {
    // Master encode tuned specifically for X's video transcoder:
    // H.264 High Profile, yuv420p, CRF 17 (visually lossless), 12 Mbps ceiling, 192k AAC, faststart
    console.log(`[clipper] Encoding X-optimized 1080p master MP4...`);
    const ffArgs: string[] = ["-y"];
    if (downloadedFullVideo) {
      ffArgs.push("-ss", String(startSeconds), "-to", String(endSeconds));
    }
    ffArgs.push(
      "-i",
      rawFilePath,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "libx264",
      "-profile:v",
      "high",
      "-level",
      "4.2",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "17",
      "-preset",
      "medium",
      "-maxrate",
      "12M",
      "-bufsize",
      "24M",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-movflags",
      "+faststart",
      finalMp4Path,
    );

    const ffResult = await runProcess(ffmpegBin, ffArgs);
    if (ffResult.code !== 0) {
      const details = (ffResult.stderr || ffResult.stdout).trim().slice(-500);
      throw new Error(`ffmpeg encode failed (exit ${ffResult.code}): ${details}`);
    }
  } finally {
    await unlink(rawFilePath).catch(() => {});
  }

  const info = await stat(finalMp4Path);
  return {
    filePath: finalMp4Path,
    sizeBytes: info.size,
    durationSeconds,
    startSeconds,
    endSeconds,
    usedPremiumCookies,
    cookieFallbackNote,
    realignedNote,
  };
}

/**
 * Ensures an MP4 stays below Telegram's 50 MB bot upload cap (default 47 MB target).
 * If already small enough, returns the original path; otherwise encodes a crisp 1080p
 * CRF 21 copy that fits cleanly in Telegram.
 */
export async function ensureUnderTelegramSizeLimit(
  filePath: string,
  sizeBytes: number,
  maxBytes = 47 * 1024 * 1024,
): Promise<{ filePath: string; sizeBytes: number; tempCopyPath: string | null }> {
  if (sizeBytes <= maxBytes) {
    return { filePath, sizeBytes, tempCopyPath: null };
  }

  const ffmpegBin = await resolveBinary("ffmpeg");
  const tempCopyPath = filePath.replace(/\.mp4$/i, ".tg.mp4");
  console.log(
    `[clipper] ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB exceeds Telegram cap — encoding crisp 1080p CRF 21 copy...`,
  );

  const ffResult = await runProcess(ffmpegBin, [
    "-y",
    "-i",
    filePath,
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-level",
    "4.2",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "21",
    "-preset",
    "medium",
    "-maxrate",
    "2.5M",
    "-bufsize",
    "5M",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-ar",
    "48000",
    "-movflags",
    "+faststart",
    tempCopyPath,
  ]);

  if (ffResult.code !== 0) {
    const details = (ffResult.stderr || ffResult.stdout).trim().slice(-300);
    throw new Error(`ffmpeg Telegram fit encode failed (exit ${ffResult.code}): ${details}`);
  }

  const info = await stat(tempCopyPath);
  return { filePath: tempCopyPath, sizeBytes: info.size, tempCopyPath };
}

// Standalone CLI: `npm run clip -- <leadId|videoId> [startSec] [endSec]`
const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  (async () => {
    const config = loadConfig();
    const target = process.argv[2];
    const startArg = process.argv[3] ? Number.parseInt(process.argv[3], 10) : undefined;
    const endArg = process.argv[4] ? Number.parseInt(process.argv[4], 10) : undefined;

    if (!target) {
      console.error("Usage: npm run clip -- <leadId | youtubeVideoId> [startSeconds] [endSeconds]");
      process.exit(1);
    }

    let videoId = target;
    let startSeconds = startArg;
    let endSeconds = endArg;
    let leadId: number | undefined;
    let keyQuote: string | undefined;

    if (/^\d+$/.test(target)) {
      leadId = Number.parseInt(target, 10);
      const db = createDatabase(config);
      const lead = await db.getClipLeadById(leadId);
      if (!lead) {
        console.error(`Lead #${leadId} not found.`);
        process.exit(1);
      }
      videoId = lead.video_id;
      startSeconds = startArg ?? lead.start_seconds;
      endSeconds = endArg ?? lead.end_seconds;
      keyQuote = lead.key_quote;
      console.log(
        `[clip] Lead #${lead.id}: "${lead.title}" (${formatTimestampMMSS(startSeconds)} - ${formatTimestampMMSS(endSeconds)})`,
      );
    }

    if (startSeconds === undefined || endSeconds === undefined) {
      console.error("When passing a raw YouTube videoId, provide startSeconds and endSeconds.");
      process.exit(1);
    }

    const result = await clipYouTubeVideo(config, {
      videoId,
      startSeconds,
      endSeconds,
      leadId,
      keyQuote,
    });

    const sizeMb = (result.sizeBytes / (1024 * 1024)).toFixed(2);
    console.log(`\n[clip] Ready: ${result.filePath}`);
    console.log(
      `[clip] Size: ${sizeMb} MB | Duration: ${result.durationSeconds}s | Premium cookies: ${result.usedPremiumCookies ? "YES" : "NO"}`,
    );
    if (result.cookieFallbackNote) {
      console.log(`[clip] Note: ${result.cookieFallbackNote}`);
    }
  })().catch((err) => {
    console.error("[clip] Fatal error:", err);
    process.exit(1);
  });
}
