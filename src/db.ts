import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { AppConfig } from "./config.js";

export interface ProcessedVideoRecord {
  video_id: string;
  channel_name: string;
  title: string;
  processed_at?: string;
}

export interface ClipLeadRecord {
  video_id: string;
  title: string;
  start_seconds: number;
  end_seconds: number;
  viral_score: number;
  key_quote: string;
  x_caption_draft: string;
}

export interface DatabaseClient {
  readonly mode: "supabase" | "local";
  getProcessedVideoIds(videoIds: readonly string[]): Promise<Set<string>>;
  markVideoProcessed(record: ProcessedVideoRecord): Promise<void>;
  markVideosProcessed(records: readonly ProcessedVideoRecord[]): Promise<void>;
  saveClipLeads(leads: readonly ClipLeadRecord[]): Promise<void>;
}

interface LocalDbSchema {
  processed_videos: Record<string, Required<ProcessedVideoRecord>>;
  clip_leads: Array<ClipLeadRecord & { created_at: string }>;
}

class LocalJsonDatabase implements DatabaseClient {
  public readonly mode = "local" as const;
  private cache: LocalDbSchema | null = null;

  constructor(private readonly filePath: string) {}

  private async load(): Promise<LocalDbSchema> {
    if (this.cache) return this.cache;

    if (!existsSync(this.filePath)) {
      this.cache = { processed_videos: {}, clip_leads: [] };
      return this.cache;
    }

    try {
      const raw = await readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<LocalDbSchema>;
      this.cache = {
        processed_videos:
          parsed.processed_videos && typeof parsed.processed_videos === "object"
            ? parsed.processed_videos
            : {},
        clip_leads: Array.isArray(parsed.clip_leads) ? parsed.clip_leads : [],
      };
    } catch {
      console.warn(
        `[db] Could not parse ${this.filePath}; starting with a fresh local state.`,
      );
      this.cache = { processed_videos: {}, clip_leads: [] };
    }

    return this.cache;
  }

  private async persist(): Promise<void> {
    const data = await this.load();
    await writeFile(this.filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  }

  async getProcessedVideoIds(videoIds: readonly string[]): Promise<Set<string>> {
    const data = await this.load();
    const found = new Set<string>();
    for (const id of videoIds) {
      if (id in data.processed_videos) {
        found.add(id);
      }
    }
    return found;
  }

  async markVideoProcessed(record: ProcessedVideoRecord): Promise<void> {
    await this.markVideosProcessed([record]);
  }

  async markVideosProcessed(records: readonly ProcessedVideoRecord[]): Promise<void> {
    if (records.length === 0) return;
    const data = await this.load();
    const now = new Date().toISOString();
    for (const record of records) {
      data.processed_videos[record.video_id] = {
        video_id: record.video_id,
        channel_name: record.channel_name,
        title: record.title,
        processed_at: record.processed_at ?? now,
      };
    }
    await this.persist();
  }

  async saveClipLeads(leads: readonly ClipLeadRecord[]): Promise<void> {
    if (leads.length === 0) return;
    const data = await this.load();
    const now = new Date().toISOString();
    for (const lead of leads) {
      data.clip_leads.push({
        ...lead,
        created_at: now,
      });
    }
    await this.persist();
  }
}

class SupabaseDatabase implements DatabaseClient {
  public readonly mode = "supabase" as const;
  private readonly client: SupabaseClient;

  constructor(supabaseUrl: string, supabaseKey: string) {
    this.client = createClient(supabaseUrl, supabaseKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }

  async getProcessedVideoIds(videoIds: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    if (videoIds.length === 0) return found;

    const CHUNK_SIZE = 100;
    for (let i = 0; i < videoIds.length; i += CHUNK_SIZE) {
      const chunk = videoIds.slice(i, i + CHUNK_SIZE);
      const { data, error } = await this.client
        .from("processed_videos")
        .select("video_id")
        .in("video_id", chunk);

      if (error) {
        throw new Error(`Supabase query failed (processed_videos): ${error.message}`);
      }

      for (const row of data ?? []) {
        if (typeof row.video_id === "string") {
          found.add(row.video_id);
        }
      }
    }

    return found;
  }

  async markVideoProcessed(record: ProcessedVideoRecord): Promise<void> {
    await this.markVideosProcessed([record]);
  }

  async markVideosProcessed(records: readonly ProcessedVideoRecord[]): Promise<void> {
    if (records.length === 0) return;
    const now = new Date().toISOString();
    const CHUNK_SIZE = 100;

    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
      const chunk = records.slice(i, i + CHUNK_SIZE).map((record) => ({
        video_id: record.video_id,
        channel_name: record.channel_name,
        title: record.title,
        processed_at: record.processed_at ?? now,
      }));

      const { error } = await this.client
        .from("processed_videos")
        .upsert(chunk, { onConflict: "video_id" });

      if (error) {
        throw new Error(`Supabase upsert failed (processed_videos): ${error.message}`);
      }
    }
  }

  async saveClipLeads(leads: readonly ClipLeadRecord[]): Promise<void> {
    if (leads.length === 0) return;

    const rows = leads.map((lead) => ({
      video_id: lead.video_id,
      title: lead.title,
      start_seconds: lead.start_seconds,
      end_seconds: lead.end_seconds,
      viral_score: lead.viral_score,
      key_quote: lead.key_quote,
      x_caption_draft: lead.x_caption_draft,
    }));

    const { error } = await this.client.from("clip_leads").insert(rows);
    if (error) {
      throw new Error(`Supabase insert failed (clip_leads): ${error.message}`);
    }
  }
}

export function createDatabase(config: AppConfig): DatabaseClient {
  if (config.supabaseUrl && config.supabaseKey) {
    console.log("[db] Connected to Supabase database.");
    return new SupabaseDatabase(config.supabaseUrl, config.supabaseKey);
  }

  if (config.supabaseUrl && !config.supabaseKey) {
    console.warn(
      "[db] SUPABASE_URL is set, but SUPABASE_KEY is missing. Falling back to local processed.json.",
    );
  } else {
    console.log(
      `[db] SUPABASE_URL not set -> using local JSON fallback (${config.localDbFilePath}).`,
    );
  }

  return new LocalJsonDatabase(config.localDbFilePath);
}
