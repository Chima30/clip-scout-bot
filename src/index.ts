import { ViralMomentAnalyzer } from "./analyzer.js";
import { loadChannels, loadConfig } from "./config.js";
import { buildRotatedReplyCredit } from "./credits.js";
import { createDatabase, type ClipLeadRecord } from "./db.js";
import { sendTelegramLeadAlert } from "./notify.js";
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
      `model=${config.geminiModel} | xRadar=${config.apifyToken ? "ON" : "OFF"}`,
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
  const momentumCandidates = [];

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

    momentumCandidates.push(video);
  }

  if (shortsToMark.length > 0) {
    await db.markVideosProcessed(shortsToMark);
  }
  const skippedShorts = shortsToMark.length;

  // Prioritize highest-momentum uploads first before capping at MAX_VIDEOS_PER_RUN
  momentumCandidates.sort((a, b) => b.views - a.views);
  const batchToProcess = momentumCandidates.slice(0, config.maxVideosPerRun);

  console.log(
    `[filter] Already processed: ${processedIds.size} | Shorts marked skipped: ${skippedShorts} | ` +
      `Below ${config.minViews.toLocaleString("en-US")} views: ${skippedLowViews} | ` +
      `Queued for analysis: ${batchToProcess.length}/${momentumCandidates.length}`,
  );

  if (batchToProcess.length === 0) {
    console.log("[scout] No new high-momentum videos to analyze. Done.");
    return;
  }

  // 5. Fetch transcripts, analyze with Gemini, store leads, and alert on Telegram
  let analyzedCount = 0;
  let skippedNoTranscript = 0;
  let skippedTooShort = 0;
  let rateLimitedCount = 0;
  let consecutiveRateLimits = 0;
  let consecutiveNoTranscript = 0;
  let totalQualifyingLeads = 0;
  let alertsSent = 0;
  const noTranscriptBuffer: Array<{ video_id: string; channel_name: string; title: string }> = [];

  for (let i = 0; i < batchToProcess.length; i++) {
    const video = batchToProcess[i]!;
    const progress = `[${i + 1}/${batchToProcess.length}]`;
    console.log(
      `\n${progress} ${video.channelName} — "${video.title}" (${video.views.toLocaleString("en-US")} views)`,
    );

    const transcriptResult = await fetchTimestampedTranscript(
      video.videoId,
      config.minVideoDurationSeconds,
    );
    // Gentle pause between YouTube transcript calls to avoid burst rate limits
    if (i < batchToProcess.length - 1) {
      await sleep(1_000);
    }

    if (transcriptResult.status === "no_transcript") {
      skippedNoTranscript++;
      consecutiveNoTranscript++;
      consecutiveRateLimits = 0;
      console.log(`  -> Skipping (no transcript): ${transcriptResult.reason}`);
      noTranscriptBuffer.push({
        video_id: video.videoId,
        channel_name: video.channelName,
        title: video.title,
      });

      // Cloud-IP protection: if 5 high-view videos in a row return no captions with
      // zero successful fetches, YouTube is likely stripping captions for this IP.
      if (analyzedCount === 0 && consecutiveNoTranscript >= 5) {
        console.warn(
          "[youtube] 5 consecutive videos returned no captions with 0 successes (likely cloud IP caption block). " +
            "Stopping early WITHOUT marking them processed so a local scan can process them.",
        );
        break;
      }
      continue;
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

    if (transcriptResult.status === "rate_limited") {
      rateLimitedCount++;
      consecutiveRateLimits++;
      console.warn(
        `  -> Transcript rate-limited (${transcriptResult.reason}). Leaving unprocessed for retry.`,
      );
      if (consecutiveRateLimits >= 5) {
        console.warn(
          "[youtube] 5 consecutive transcript rate limits detected (common on cloud CI IPs). " +
            "Stopping transcript fetches early — run `npm run scan` locally for full throughput.",
        );
        break;
      }
      await sleep(2_000);
      continue;
    }

    consecutiveRateLimits = 0;
    consecutiveNoTranscript = 0;
    console.log(
      `  -> Transcript fetched (${transcriptResult.segmentCount} segments, ~${Math.round(transcriptResult.estimatedDurationSeconds / 60)}m). Analyzing with ${config.geminiModel}...`,
    );

    try {
      const moments = await analyzer.analyzeVideo(
        video,
        transcriptResult.formattedTranscript,
        transcriptResult.estimatedDurationSeconds,
      );
      analyzedCount++;

      // Mark processed first so clip_leads foreign key reference always succeeds
      await db.markVideoProcessed({
        video_id: video.videoId,
        channel_name: video.channelName,
        title: video.title,
      });

      const qualifying = moments.filter((m) => m.viral_score >= config.minViralScore);
      console.log(
        `  -> Gemini found ${moments.length} moment(s), ${qualifying.length} qualifying (score >= ${config.minViralScore}).`,
      );

      if (qualifying.length > 0) {
        const replyCredits = qualifying.map((m) =>
          buildRotatedReplyCredit({
            channelHandle: video.channelHandle,
            channelName: video.channelName,
            videoDescription: transcriptResult.description,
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
  console.log(`Videos analyzed:       ${analyzedCount}`);
  console.log(`Skipped (no captions): ${skippedNoTranscript}`);
  console.log(`Skipped (<3 min):      ${skippedTooShort}`);
  console.log(`Rate-limited:          ${rateLimitedCount}`);
  console.log(`Qualifying leads:      ${totalQualifyingLeads}`);
  console.log(`Telegram alerts sent:  ${alertsSent}`);
  console.log(`Elapsed time:          ${elapsedSec}s`);
}

main().catch((error) => {
  console.error("[scout] Fatal error:", error);
  process.exit(1);
});
