import { ViralMomentAnalyzer } from "./analyzer.js";
import { loadChannels, loadConfig } from "./config.js";
import { buildRotatedReplyCredit } from "./credits.js";
import { createDatabase, type ClipLeadRecord } from "./db.js";
import { fetchVideoDetailsViaMonid } from "./monid.js";
import { sendTelegramLeadAlert } from "./notify.js";
import { filterAndRankCandidates } from "./ranker.js";
import { buildXRadarQuery, checkTopicSaturationOnX } from "./xRadar.js";
import { fetchRecentChannelVideos, fetchTimestampedTranscript } from "./youtube.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const config = loadConfig();

  console.log("=== Clip Scout Bot ($0 Stack) ===");
  console.log(
    `[config] minViews=${config.minViews.toLocaleString("en-US")} | ` +
      `maxAge=${config.maxVideoAgeHours}h | minDuration=${config.minVideoDurationSeconds}s | ` +
      `maxVideos=${config.maxVideosPerRun} | minViralScore=${config.minViralScore} | ` +
      `model=${config.geminiModel} | xRadar=${config.apifyToken ? "ON" : "OFF"} | monid=${config.monidApiKey ? "ON" : "OFF"}`,
  );

  // 1. Load resolved YouTube channel IDs
  const channels = await loadChannels(config.channelsFilePath);
  console.log(`[scout] Loaded ${channels.length} channels from channels.json.`);

  // 2. Initialize database (Supabase or local processed.json fallback) and Gemini analyzer
  const db = createDatabase(config);
  const analyzer = new ViralMomentAnalyzer(config);

  // 3. Fetch YouTube RSS feeds in concurrent batches
  console.log(
    `[youtube] Polling ${channels.length} RSS feeds (concurrency=${config.rssConcurrency})...`,
  );
  const { videos: recentVideos, failedChannels } = await fetchRecentChannelVideos(channels, {
    maxVideoAgeHours: config.maxVideoAgeHours,
    concurrency: config.rssConcurrency,
  });

  console.log(
    `[youtube] Found ${recentVideos.length} videos published in the last ${config.maxVideoAgeHours}h` +
      (failedChannels > 0 ? ` (${failedChannels} feed errors skipped)` : "") +
      ".",
  );

  if (recentVideos.length === 0) {
    console.log("[scout] No recent uploads found. Done.");
    return;
  }

  // 4. Filter out already-processed videos
  const processedIds = await db.getProcessedVideoIds(recentVideos.map((v) => v.videoId));
  const unprocessedVideos = recentVideos.filter((v) => !processedIds.has(v.videoId));

  const shortsToMark = [];
  let skippedLowViews = 0;
  const viewQualifiedVideos = [];

  for (const video of unprocessedVideos) {
    if (video.isShortUrl) {
      shortsToMark.push({
        video_id: video.videoId,
        channel_name: video.channelName,
        title: video.title,
      });
      continue;
    }

    // Do NOT mark low-view videos as processed: a fresh upload may cross MIN_VIEWS later
    if (video.views < config.minViews) {
      skippedLowViews++;
      continue;
    }

    viewQualifiedVideos.push(video);
  }

  if (shortsToMark.length > 0) {
    await db.markVideosProcessed(shortsToMark);
  }
  const skippedShorts = shortsToMark.length;

  // Apply 7-day recency cap, recap/highlight/generic-long skip rules, and 5-factor velocity ranking
  const rankReport = filterAndRankCandidates(viewQualifiedVideos, {
    maxVideoAgeHours: config.maxVideoAgeHours,
    minDurationSeconds: config.minVideoDurationSeconds,
  });

  const maxPerRun = Math.min(config.maxVideosPerRun, 10);
  const batchToProcess = rankReport.qualified.slice(0, maxPerRun);

  console.log(
    `[filter] Already processed: ${processedIds.size} | Shorts marked skipped: ${skippedShorts} | ` +
      `Below ${config.minViews.toLocaleString("en-US")} views: ${skippedLowViews} | ` +
      `Skipped recaps/news: ${rankReport.skippedRecapOrNews} | ` +
      `Skipped generic/long: ${rankReport.skippedGenericOrLong} | ` +
      `Qualified: ${rankReport.qualified.length} -> Top ${batchToProcess.length} queued`,
  );

  if (batchToProcess.length === 0) {
    console.log("[scout] Found 0 qualifying videos this run. Done.");
    return;
  }

  // 5. Fetch transcripts (with native Gemini YouTube URL fallback for cloud IPs), store leads, and alert
  let analyzedCount = 0;
  let directUrlAnalyzedCount = 0;
  let qualifyingVideosWithLeads = 0;
  let skippedNoTranscript = 0;
  let skippedTooShort = 0;
  let rateLimitedCount = 0;
  let consecutiveRateLimits = 0;
  let consecutiveNoTranscript = 0;
  let totalQualifyingLeads = 0;
  let alertsSent = 0;
  const noTranscriptBuffer: Array<{ video_id: string; channel_name: string; title: string }> = [];
  const MAX_DIRECT_URL_DURATION_SECONDS = 25 * 60;

  for (let i = 0; i < batchToProcess.length; i++) {
    const ranked = batchToProcess[i]!;
    const video = ranked.video;
    const progress = `[${i + 1}/${batchToProcess.length}]`;
    const themeTags = ranked.matchedThemes.length > 0 ? ranked.matchedThemes.join(",") : "guest";
    console.log(
      `\n${progress} [score=${ranked.score} | ${Math.round(ranked.viewsPerHour).toLocaleString("en-US")}/hr | ${themeTags}] ${video.channelName} — "${video.title}" (${video.views.toLocaleString("en-US")} views)`,
    );

    const transcriptResult = await fetchTimestampedTranscript(
      video.videoId,
      config.minVideoDurationSeconds,
      config.monidApiKey,
    );
    // Gentle pause between YouTube transcript calls to avoid burst rate limits
    if (i < batchToProcess.length - 1) {
      await sleep(1_000);
    }

    if (transcriptResult.status === "too_short") {
      skippedTooShort++;
      consecutiveRateLimits = 0;
      consecutiveNoTranscript = 0;
      console.log(`  -> Skipping (short video): ${transcriptResult.reason}`);
      await db.markVideoProcessed({
        video_id: video.videoId,
        channel_name: video.channelName,
        title: video.title,
      });
      continue;
    }

    const canUseDirectUrlFallback =
      video.durationSeconds === undefined ||
      video.durationSeconds <= MAX_DIRECT_URL_DURATION_SECONDS;

    let useDirectUrl = false;

    if (transcriptResult.status === "no_transcript") {
      if (canUseDirectUrlFallback) {
        useDirectUrl = true;
        console.log(
          `  -> No captions (${transcriptResult.reason}). Using native Gemini YouTube URL analysis...`,
        );
      } else {
        skippedNoTranscript++;
        consecutiveNoTranscript++;
        consecutiveRateLimits = 0;
        console.log(
          `  -> Skipping (>25m video with no transcript): ${transcriptResult.reason}`,
        );
        noTranscriptBuffer.push({
          video_id: video.videoId,
          channel_name: video.channelName,
          title: video.title,
        });
        continue;
      }
    } else if (transcriptResult.status === "rate_limited") {
      if (canUseDirectUrlFallback) {
        useDirectUrl = true;
        console.log(
          `  -> Cloud IP caption gate (${transcriptResult.reason}). Switching to native Gemini YouTube URL analysis...`,
        );
      } else {
        rateLimitedCount++;
        consecutiveRateLimits++;
        console.warn(
          `  -> Transcript rate-limited on >25m video (${transcriptResult.reason}). Leaving unprocessed.`,
        );
        if (consecutiveRateLimits >= 5) {
          console.warn(
            "[youtube] 5 consecutive >25m videos rate-limited without fallback. Stopping early.",
          );
          break;
        }
        await sleep(2_000);
        continue;
      }
    }

    consecutiveRateLimits = 0;
    consecutiveNoTranscript = 0;

    let videoDescription = "";

    // Before using Gemini direct YouTube URL fallback, hydrate exact duration & description via Monid ($0)
    // so Gemini knows the real video length and never produces out-of-bounds timestamps.
    if (useDirectUrl && config.monidApiKey) {
      const details = await fetchVideoDetailsViaMonid(config.monidApiKey, video.videoId);
      if (details) {
        if (details.description) {
          videoDescription = details.description;
        }
        if (details.durationSeconds && details.durationSeconds > 0) {
          video.durationSeconds = details.durationSeconds;
          if (details.durationSeconds < config.minVideoDurationSeconds) {
            skippedTooShort++;
            console.log(
              `  -> Skipping (short video via Monid metadata: ${details.durationSeconds}s).`,
            );
            await db.markVideoProcessed({
              video_id: video.videoId,
              channel_name: video.channelName,
              title: video.title,
            });
            continue;
          }
          if (details.durationSeconds > MAX_DIRECT_URL_DURATION_SECONDS) {
            skippedNoTranscript++;
            console.log(
              `  -> Skipping (>25m video without transcript: ${Math.round(details.durationSeconds / 60)}m).`,
            );
            noTranscriptBuffer.push({
              video_id: video.videoId,
              channel_name: video.channelName,
              title: video.title,
            });
            continue;
          }
        }
        if (details.postedAt && !video.publishedAtExact) {
          const exactDate = new Date(details.postedAt);
          if (!Number.isNaN(exactDate.getTime())) {
            video.publishedAt = exactDate;
            video.publishedAtExact = true;
          }
        }
        if (details.views > video.views) {
          video.views = details.views;
        }
      }
    }

    if (!useDirectUrl && transcriptResult.status === "ok") {
      // Also enforce the >20 min full-episode skip rule once exact duration is known from YouTube
      if (
        transcriptResult.estimatedDurationSeconds > 20 * 60 &&
        ranked.matchedThemes.length === 0
      ) {
        skippedTooShort++;
        console.log(
          `  -> Skipping (>20m full episode without clear hook: ${Math.round(transcriptResult.estimatedDurationSeconds / 60)}m).`,
        );
        await db.markVideoProcessed({
          video_id: video.videoId,
          channel_name: video.channelName,
          title: video.title,
        });
        continue;
      }

      videoDescription = transcriptResult.description;
      console.log(
        `  -> Transcript fetched (${transcriptResult.segmentCount} segments, ~${Math.round(transcriptResult.estimatedDurationSeconds / 60)}m). Analyzing with ${config.geminiModel}...`,
      );
    }

    try {
      const moments =
        useDirectUrl || transcriptResult.status !== "ok"
          ? await analyzer.analyzeVideoByUrl(video)
          : await analyzer.analyzeVideo(
              video,
              transcriptResult.formattedTranscript,
              transcriptResult.estimatedDurationSeconds,
              transcriptResult.description,
            );
      analyzedCount++;
      if (useDirectUrl) {
        directUrlAnalyzedCount++;
      }

      // Mark processed first so clip_leads foreign key reference always succeeds
      await db.markVideoProcessed({
        video_id: video.videoId,
        channel_name: video.channelName,
        title: video.title,
      });

      const qualifying = moments.filter((m) => m.viral_score >= config.minViralScore);
      if (qualifying.length > 0) {
        qualifyingVideosWithLeads++;
      }
      console.log(
        `  -> Gemini found ${moments.length} moment(s), ${qualifying.length} qualifying (score >= ${config.minViralScore}).`,
      );

      if (qualifying.length > 0) {
        const replyCredits = qualifying.map((m) =>
          buildRotatedReplyCredit({
            channelHandle: video.channelHandle,
            channelName: video.channelName,
            videoDescription,
            guestName: m.guest_name,
            isSingleSpeaker: m.is_single_speaker,
          }).replyText,
        );

        const leadRecords: ClipLeadRecord[] = qualifying.map((m, idx) => ({
          video_id: video.videoId,
          title: m.title,
          start_seconds: m.start_seconds,
          end_seconds: m.end_seconds,
          viral_score: m.viral_score,
          key_quote: m.key_quote,
          x_caption_draft: m.x_caption_draft,
          first_reply_credit: replyCredits[idx] ?? null,
        }));

        const savedLeads = await db.saveClipLeads(leadRecords);
        totalQualifyingLeads += qualifying.length;

        for (let idx = 0; idx < qualifying.length; idx++) {
          const moment = qualifying[idx]!;
          const leadId = savedLeads[idx]?.id;
          const firstReplyCredit = replyCredits[idx] ?? null;
          let xRadarReport = null;
          if (config.apifyToken) {
            const query = buildXRadarQuery(video.channelName, video.title, moment.title);
            console.log(`  -> Running X Radar check for query: "${query}"...`);
            xRadarReport = await checkTopicSaturationOnX(config, query);
          }

          const sent = await sendTelegramLeadAlert(
            config,
            video,
            moment,
            xRadarReport,
            leadId,
            firstReplyCredit,
          );
          if (sent) {
            alertsSent++;
            console.log(
              `  -> Telegram alert sent: [${moment.viral_score}/10] ${moment.title}` +
                (leadId ? ` (Lead #${leadId})` : ""),
            );
          }
          await sleep(350);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`  -> Failed to analyze ${video.videoId}: ${msg}`);
    }

    // Pace Gemini API requests to stay comfortably inside free-tier RPM limits
    if (i < batchToProcess.length - 1 && config.geminiDelayMs > 0) {
      await sleep(config.geminiDelayMs);
    }
  }

  // Only permanently mark no-transcript videos if at least 1 transcript succeeded in this run
  // (prevents a YouTube cloud-IP block from poisoning processed_videos).
  if (noTranscriptBuffer.length > 0 && analyzedCount > 0) {
    await db.markVideosProcessed(noTranscriptBuffer);
  } else if (noTranscriptBuffer.length > 0) {
    console.warn(
      `[scout] Left ${noTranscriptBuffer.length} no-transcript video(s) unmarked because 0 videos succeeded this run.`,
    );
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log("\n=== Scan Summary ===");
  console.log(`Storage mode:          ${db.mode}`);
  console.log(`Qualifying videos:     ${qualifyingVideosWithLeads}/${maxPerRun} (analyzed ${analyzedCount}, via YouTube URL: ${directUrlAnalyzedCount})`);
  console.log(`Skipped (no captions): ${skippedNoTranscript}`);
  console.log(`Skipped (<3m / >20m):  ${skippedTooShort}`);
  console.log(`Rate-limited:          ${rateLimitedCount}`);
  console.log(`Qualifying clip leads: ${totalQualifyingLeads}`);
  console.log(`Telegram alerts sent:  ${alertsSent}`);
  console.log(`Elapsed time:          ${elapsedSec}s`);
}

main().catch((error) => {
  console.error("[scout] Fatal error:", error);
  process.exit(1);
});
