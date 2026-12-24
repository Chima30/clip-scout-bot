-- ============================================================================
-- Clip Scout Bot — Supabase Free-Tier Schema
-- Run this once in the Supabase SQL Editor (https://supabase.com/dashboard).
-- ============================================================================

create table if not exists public.processed_videos (
  video_id     text primary key,
  channel_name text not null,
  title        text not null,
  processed_at timestamptz not null default now()
);

create table if not exists public.clip_leads (
  id              bigint generated always as identity primary key,
  video_id        text not null references public.processed_videos(video_id) on delete cascade,
  title           text not null,
  start_seconds   integer not null check (start_seconds >= 0),
  end_seconds     integer not null check (end_seconds > start_seconds),
  viral_score     integer not null check (viral_score >= 1 and viral_score <= 10),
  key_quote       text not null,
  x_caption_draft text not null,
  created_at      timestamptz not null default now()
);

-- Indexes for fast deduplication, recent feed queries, and leaderboard sorting
create index if not exists idx_processed_videos_processed_at
  on public.processed_videos (processed_at desc);

create index if not exists idx_clip_leads_video_id
  on public.clip_leads (video_id);

create index if not exists idx_clip_leads_viral_score_created
  on public.clip_leads (viral_score desc, created_at desc);

-- Optional: If you enable Row Level Security (RLS) on these tables,
-- use your Supabase service_role key in SUPABASE_KEY (never commit it to Git)
-- so the backend bot can read/write without exposing public access.
