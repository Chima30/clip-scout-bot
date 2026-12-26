import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "./config.js";
import { createDatabase } from "./db.js";
import { formatTimestampMMSS } from "./youtube.js";

export interface ClipRequest {
  videoId: string;
  startSeconds: number;
  endSeconds: number;
  leadId?: number;
}

export interface ClipResult {
  filePath: string;
  sizeBytes: number;
  durationSeconds: number;
  startSeconds: number;
  endSeconds: number;
  usedPremiumCookies: boolean;
  cookieFallbackNote: string | null;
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

export async function resolveBinary(name: "yt-dlp" | "ffmpeg"): Promise<string> {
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
  const ffmpegDir = path.isAbsolute(ffmpegBin) ? path.dirname(ffmpegBin) : null;

  await mkdir(config.clipsDir, { recursive: true });

  const startSeconds = Math.max(0, Math.floor(req.startSeconds));
  const rawEnd = Math.max(startSeconds + 5, Math.floor(req.endSeconds));
  const maxEnd = startSeconds + config.maxClipDurationSeconds;
  const endSeconds = Math.min(rawEnd, maxEnd);
  const durationSeconds = endSeconds - startSeconds;

  const prefix = req.leadId ? `lead-${req.leadId}_${req.videoId}` : req.videoId;
  const baseName = `${prefix}_${startSeconds}-${endSeconds}`;
  const rawTemplate = path.join(config.clipsDir, `${baseName}.raw.%(ext)s`);
  const finalMp4Path = path.join(config.clipsDir, `${baseName}.mp4`);
  const videoUrl = `https://www.youtube.com/watch?v=${req.videoId}`;

  const buildYtDlpArgs = (cookieArgs: readonly string[]): string[] => {
    const args: string[] = [
      "--no-playlist",
      "--no-warnings",
      // Highest-bitrate 1080p video + best audio (picks 1080p Premium Enhanced Bitrate when unlocked)
      "-f",
      "bv*[height<=1080]+ba/best[height<=1080]",
      "-S",
      "res:1080,vbr,fps,codec:h264:vp9:av01",
      "--download-sections",
      `*${startSeconds}-${endSeconds}`,
      "--force-keyframes-at-cuts",
      "--merge-output-format",
      "mkv",
      "-o",
      rawTemplate,
    ];

    if (ffmpegDir) {
      args.push("--ffmpeg-location", ffmpegDir);
    }

    args.push(...cookieArgs, videoUrl);
    return args;
  };

  let usedPremiumCookies = false;
  let cookieFallbackNote: string | null = null;
  let dlResult: ExecResult;

  const cookiesFilePath = config.ytDlpCookiesFile
    ? path.resolve(config.projectRoot, config.ytDlpCookiesFile)
    : null;

  if (cookiesFilePath && existsSync(cookiesFilePath)) {
    console.log(`[clipper] Downloading 1080p slice using cookies file (${cookiesFilePath})...`);
    dlResult = await runProcess(ytDlpBin, buildYtDlpArgs(["--cookies", cookiesFilePath]));
    if (dlResult.code === 0) {
      usedPremiumCookies = true;
    } else {
      cookieFallbackNote = "cookies.txt download failed; fell back to standard 1080p";
      console.warn(`[clipper] ${cookieFallbackNote}. Retrying without cookies...`);
      dlResult = await runProcess(ytDlpBin, buildYtDlpArgs([]));
    }
  } else if (config.ytDlpCookiesBrowser) {
    console.log(
      `[clipper] Downloading 1080p slice using ${config.ytDlpCookiesBrowser} Premium session...`,
    );
    dlResult = await runProcess(
      ytDlpBin,
      buildYtDlpArgs(["--cookies-from-browser", config.ytDlpCookiesBrowser]),
    );

    if (dlResult.code === 0) {
      usedPremiumCookies = true;
    } else {
      const errText = `${dlResult.stderr}\n${dlResult.stdout}`.toLowerCase();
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
        dlResult = await runProcess(ytDlpBin, buildYtDlpArgs([]));
      }
    }
  } else {
    console.log(`[clipper] Downloading crisp 1080p slice (${startSeconds}s-${endSeconds}s)...`);
    dlResult = await runProcess(ytDlpBin, buildYtDlpArgs([]));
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
    const ffArgs = [
      "-y",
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
    ];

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
  };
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
