# Clip Scout Bot ($0/Month YouTube & X Clipping Research Bot)

An automated, permanent **$0/month** research bot built with **Node.js + TypeScript**. It monitors a curated **100-channel YouTube watchlist** (late-night TV, mega podcasts, celebrity press tours, comedy, tech/business debates, sports, and hip-hop interviews), filters for recent high-momentum uploads via public RSS feeds, pulls timestamped transcripts, uses **Gemini 3.5 Flash-Lite (free tier)** to pinpoint viral clip moments and write quote-driven X editorial captions, optionally checks X topic saturation via **Apify (free tier)**, and sends instant **Telegram** alerts with clickable timestamp links.

---

## $0 Tech Stack

| Layer | Service / Library | Cost |
|---|---|---|
| Channel ID Resolution | Direct YouTube HTML regex (`src/resolveChannels.ts`) | $0 (no API key) |
| Video Discovery | Public YouTube Channel RSS + `fast-xml-parser` | $0 (unlimited) |
| Transcripts | `youtube-transcript` | $0 |
| Viral Moment AI | `@google/genai` (`gemini-3.5-flash-lite` via Google AI Studio) | $0 free tier |
| Database | Supabase Postgres (`@supabase/supabase-js`) or local `processed.json` | $0 free tier |
| Alerts | Telegram Bot API (native `fetch`) | $0 |
| X Saturation Radar (Optional) | Apify REST API (native `fetch`) | $0 ($5/mo credit, no card) |
| Automation | GitHub Actions cron (`0 */2 * * *`) + local `npm run scan` | $0 |

---

## Quick Start (Test Locally in 2 Minutes)

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure `.env`
```bash
cp .env.example .env
```
At minimum, paste your free `GEMINI_API_KEY` into `.env`.
- Leave `SUPABASE_URL` blank to automatically use **local `processed.json` fallback mode**.
- Leave `TELEGRAM_BOT_TOKEN` blank to print alerts in your terminal (**dry-run mode**).

### 3. Resolve the 100 YouTube `@handles` Once
```bash
npm run resolve
```
This fetches each handle in `src/watchlist.ts` (300ms apart), extracts its `UC...` channel ID, and saves `channels.json`.
> Tip: Commit `channels.json` to your repository so GitHub Actions does not need to re-resolve all 100 channels on every run. Run `npm run resolve -- --fresh` anytime to rebuild from scratch.

### 4. Run a Scan
```bash
npm run scan
```

---

## Free-Tier Setup Guide (No Credit Card Required)

### 1. Gemini API Key (`GEMINI_API_KEY`)
1. Go to [Google AI Studio](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API key** and copy it into `.env` as `GEMINI_API_KEY`.
3. The bot defaults to `gemini-3.5-flash-lite`, paces calls with `GEMINI_DELAY_MS=4500`, and caps runs at `MAX_VIDEOS_PER_RUN=15` to stay comfortably within free-tier rate limits.

### 2. Telegram Bot Token & Chat ID (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`)
1. Open Telegram and message [@BotFather](https://t.me/BotFather).
2. Send `/newbot`, choose a name and username, and copy the **HTTP API token** into `TELEGRAM_BOT_TOKEN`.
3. Start a chat with your newly created bot (send it `/start`).
4. Get your numeric Chat ID by visiting:
   ```
   https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getUpdates
   ```
   Find `"chat":{"id":123456789}` and set `TELEGRAM_CHAT_ID=123456789`. (You can also message `@userinfobot` for your user ID.)

### 3. Supabase Free-Tier Database (`SUPABASE_URL`, `SUPABASE_KEY`)
1. Create a free project at [supabase.com](https://supabase.com/dashboard).
2. Open the **SQL Editor**, paste the entire contents of `supabase/schema.sql`, and click **Run**.
3. Go to **Project Settings -> API** and copy:
   - **Project URL** -> `SUPABASE_URL`
   - **API Key** (`service_role` key if you enable RLS, or `anon` key if RLS is off) -> `SUPABASE_KEY`

### 4. Optional: X Radar via Apify Free Tier (`APIFY_TOKEN`)
1. Sign up at [apify.com](https://apify.com) (free tier includes $5/month of usage credit with no credit card required).
2. Go to **Settings -> Integrations**, copy your **Personal API Token**, and set `APIFY_TOKEN` in `.env`.
3. Whenever Gemini finds a clip lead scoring `>= 7`, `src/xRadar.ts` checks recent X activity for that topic and labels it **UNSATURATED**, **RISING**, or **SATURATED** right inside your Telegram alert.
4. Leave `APIFY_TOKEN` empty to disable X Radar completely.

---

## Automated Cloud Runs (GitHub Actions)

The included workflow `.github/workflows/scout.yml` runs automatically **every 2 hours** and supports manual triggers via the **Actions -> Clip Scout Bot -> Run workflow** button.

1. Run `npm run resolve` locally and commit the generated `channels.json` to your repository.
2. In your GitHub repository, go to **Settings -> Secrets and variables -> Actions -> Secrets** and add:
   - `GEMINI_API_KEY` (required)
   - `TELEGRAM_BOT_TOKEN` (required for alerts)
   - `TELEGRAM_CHAT_ID` (required for alerts)
   - `SUPABASE_URL` (strongly recommended for persistent deduplication across stateless CI runs)
   - `SUPABASE_KEY` (required when `SUPABASE_URL` is set)
   - `APIFY_TOKEN` (optional)
3. *(Optional)* Tune `MIN_VIEWS`, `MAX_VIDEO_AGE_HOURS`, `MAX_VIDEOS_PER_RUN`, or `MIN_VIRAL_SCORE` under **Actions -> Variables**.

> **Note on YouTube Cloud IP Rate Limits:** YouTube occasionally throttles transcript fetches coming from shared GitHub Actions datacenter IPs. The bot detects consecutive rate limits and exits cleanly without corrupting state—if you notice frequent rate limits in Actions logs, run `npm run scan` locally or on a residential cron (Windows Task Scheduler / macOS `launchd` / Raspberry Pi).

---

## Project Structure

```text
clip-scout-bot/
├── .env.example
├── .github/workflows/scout.yml
├── README.md
├── package.json
├── tsconfig.json
├── supabase/
│   └── schema.sql
└── src/
    ├── watchlist.ts       # Curated 100 YouTube @handles across 7 categories
    ├── resolveChannels.ts # One-time @handle -> UC... channel ID resolver (writes channels.json)
    ├── config.ts          # Env loader, channels.json reader, filter & rate-limit settings
    ├── db.ts              # Supabase client + automatic local processed.json fallback
    ├── youtube.ts         # Batched RSS fetcher, view/age/length pre-filter, timestamped transcripts
    ├── analyzer.ts        # Gemini 3.5 Flash-Lite structured JSON viral moment & X caption generator
    ├── xRadar.ts          # Optional Apify free-tier X topic saturation radar
    ├── notify.ts          # Telegram MarkdownV2 alert formatter with clickable timestamp links
    └── index.ts           # Main orchestrator
```

---

## Available Scripts

| Command | Description |
|---|---|
| `npm run resolve` | Resolves the 100 handles in `src/watchlist.ts` into `channels.json` (resumes cached entries; pass `-- --fresh` to re-fetch all). |
| `npm run scan` | Scans RSS feeds, pre-filters by age/views/duration, analyzes transcripts with Gemini, stores leads, and sends Telegram alerts. |
| `npm run typecheck` | Runs strict TypeScript type-checking (`tsc --noEmit`). |
