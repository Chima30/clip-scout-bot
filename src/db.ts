import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { AppConfig } from "./config.js";

export type ClipLeadStatus = "pending" | "posted" | "skipped";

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
  first_reply_credit?: string | null;
}

export interface SavedClipLead extends ClipLeadRecord {
  id: number;
  first_reply_credit: string | null;
  status: ClipLeadStatus;
  x_post_url: string | null;
  created_at?: string;
}

export interface DatabaseClient {
  readonly mode: "supabase" | "local";
  getProcessedVideoIds(videoIds: readonly string[]): Promise<Set<string>>;
  markVideoProcessed(record: ProcessedVideoRecord): Promise<void>;
  markVideosProcessed(records: readonly ProcessedVideoRecord[]): Promise<void>;
  saveClipLeads(leads: readonly ClipLeadRecord[]): Promise<SavedClipLead[]>;
  getClipLeadById(id: number): Promise<SavedClipLead | null>;
  updateClipLeadStatus(
    id: number,
    status: ClipLeadStatus,
    xPostUrl?: string | null,
  ): Promise<void>;
  updateClipLeadCaption(id: number, newCaption: string): Promise<void>;
}

interface LocalDbSchema {
  processed_videos: Record<string, Required<ProcessedVideoRecord>>;
  clip_leads: SavedClipLead[];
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
      const rawLeads = Array.isArray(parsed.clip_leads) ? parsed.clip_leads : [];
      const normalizedLeads: SavedClipLead[] = rawLeads.map((lead, idx) => ({
        ...lead,
        id: typeof lead.id === "number" ? lead.id : idx + 1,
        first_reply_credit:
          typeof lead.first_reply_credit === "string" ? lead.first_reply_credit : null,
        status: lead.status ?? "pending",
        x_post_url: lead.x_post_url ?? null,
      }));

      this.cache = {
        processed_videos:
          parsed.processed_videos && typeof parsed.processed_videos === "object"
            ? parsed.processed_videos
            : {},
        clip_leads: normalizedLeads,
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

  async saveClipLeads(leads: readonly ClipLeadRecord[]): Promise<SavedClipLead[]> {
    if (leads.length === 0) return [];
    const data = await this.load();
    const now = new Date().toISOString();
    let nextId =
      data.clip_leads.reduce((max, item) => Math.max(max, item.id), 0) + 1;

    const saved: SavedClipLead[] = [];
    for (const lead of leads) {
      const entry: SavedClipLead = {
        ...lead,
        id: nextId++,
        first_reply_credit: lead.first_reply_credit ?? null,
        status: "pending",
        x_post_url: null,
        created_at: now,
      };
      data.clip_leads.push(entry);
      saved.push(entry);
    }
    await this.persist();
    return saved;
  }

  async getClipLeadById(id: number): Promise<SavedClipLead | null> {
    // Re-read from disk so listener sees new leads saved by scheduled scans
    this.cache = null;
    const data = await this.load();
    return data.clip_leads.find((lead) => lead.id === id) ?? null;
  }

  async updateClipLeadStatus(
    id: number,
    status: ClipLeadStatus,
    xPostUrl?: string | null,
  ): Promise<void> {
    this.cache = null;
    const data = await this.load();
    const target = data.clip_leads.find((lead) => lead.id === id);
    if (!target) return;
    target.status = status;
    if (xPostUrl !== undefined) {
      target.x_post_url = xPostUrl;
    }
    await this.persist();
  }

  async updateClipLeadCaption(id: number, newCaption: string): Promise<void> {
    this.cache = null;
    const data = await this.load();
    const target = data.clip_leads.find((lead) => lead.id === id);
    if (!target) return;
    target.x_caption_draft = newCaption;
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

  async saveClipLeads(leads: readonly ClipLeadRecord[]): Promise<SavedClipLead[]> {
    if (leads.length === 0) return [];

    const rowsWithCredit = leads.map((lead) => ({
      video_id: lead.video_id,
      title: lead.title,
      start_seconds: lead.start_seconds,
      end_seconds: lead.end_seconds,
      viral_score: lead.viral_score,
      key_quote: lead.key_quote,
      x_caption_draft: lead.x_caption_draft,
      first_reply_credit: lead.first_reply_credit ?? null,
    }));

    const fullInsert = await this.client
      .from("clip_leads")
      .insert(rowsWithCredit)
      .select(
        "id, video_id, title, start_seconds, end_seconds, viral_score, key_quote, x_caption_draft, first_reply_credit, created_at",
      );

    if (!fullInsert.error) {
      return (fullInsert.data ?? []).map((row) => ({
        id: Number(row.id),
        video_id: String(row.video_id),
        title: String(row.title),
        start_seconds: Number(row.start_seconds),
        end_seconds: Number(row.end_seconds),
        viral_score: Number(row.viral_score),
        key_quote: String(row.key_quote),
        x_caption_draft: String(row.x_caption_draft),
        first_reply_credit:
          typeof row.first_reply_credit === "string" ? row.first_reply_credit : null,
        status: "pending",
        x_post_url: null,
        created_at: typeof row.created_at === "string" ? row.created_at : undefined,
      }));
    }

    // Fallback if first_reply_credit column hasn't been added in Supabase yet
    const baseRows = leads.map((lead) => ({
      video_id: lead.video_id,
      title: lead.title,
      start_seconds: lead.start_seconds,
      end_seconds: lead.end_seconds,
      viral_score: lead.viral_score,
      key_quote: lead.key_quote,
      x_caption_draft: lead.x_caption_draft,
    }));

    const { data, error } = await this.client
      .from("clip_leads")
      .insert(baseRows)
      .select(
        "id, video_id, title, start_seconds, end_seconds, viral_score, key_quote, x_caption_draft, created_at",
      );

    if (error) {
      throw new Error(`Supabase insert failed (clip_leads): ${error.message}`);
    }

    return (data ?? []).map((row, idx) => ({
      id: Number(row.id),
      video_id: String(row.video_id),
      title: String(row.title),
      start_seconds: Number(row.start_seconds),
      end_seconds: Number(row.end_seconds),
      viral_score: Number(row.viral_score),
      key_quote: String(row.key_quote),
      x_caption_draft: String(row.x_caption_draft),
      first_reply_credit: leads[idx]?.first_reply_credit ?? null,
      status: "pending",
      x_post_url: null,
      created_at: typeof row.created_at === "string" ? row.created_at : undefined,
    }));
  }

  async getClipLeadById(id: number): Promise<SavedClipLead | null> {
    const fullQuery = await this.client
      .from("clip_leads")
      .select(
        "id, video_id, title, start_seconds, end_seconds, viral_score, key_quote, x_caption_draft, first_reply_credit, status, x_post_url, created_at",
      )
      .eq("id", id)
      .maybeSingle();

    if (!fullQuery.error) {
      if (!fullQuery.data) return null;
      const row = fullQuery.data;
      return {
        id: Number(row.id),
        video_id: String(row.video_id),
        title: String(row.title),
        start_seconds: Number(row.start_seconds),
        end_seconds: Number(row.end_seconds),
        viral_score: Number(row.viral_score),
        key_quote: String(row.key_quote),
        x_caption_draft: String(row.x_caption_draft),
        first_reply_credit:
          typeof row.first_reply_credit === "string" ? row.first_reply_credit : null,
        status: (row.status as ClipLeadStatus) ?? "pending",
        x_post_url: typeof row.x_post_url === "string" ? row.x_post_url : null,
        created_at: typeof row.created_at === "string" ? row.created_at : undefined,
      };
    }

    // Fallback 1: status / x_post_url columns not added yet, but first_reply_credit exists
    const creditQuery = await this.client
      .from("clip_leads")
      .select(
        "id, video_id, title, start_seconds, end_seconds, viral_score, key_quote, x_caption_draft, first_reply_credit, created_at",
      )
      .eq("id", id)
      .maybeSingle();

    if (!creditQuery.error) {
      if (!creditQuery.data) return null;
      const row = creditQuery.data;
      return {
        id: Number(row.id),
        video_id: String(row.video_id),
        title: String(row.title),
        start_seconds: Number(row.start_seconds),
        end_seconds: Number(row.end_seconds),
        viral_score: Number(row.viral_score),
        key_quote: String(row.key_quote),
        x_caption_draft: String(row.x_caption_draft),
        first_reply_credit:
          typeof row.first_reply_credit === "string" ? row.first_reply_credit : null,
        status: "pending",
        x_post_url: null,
        created_at: typeof row.created_at === "string" ? row.created_at : undefined,
      };
    }

    // Fallback 2: minimal original schema without optional columns
    const baseQuery = await this.client
      .from("clip_leads")
      .select(
        "id, video_id, title, start_seconds, end_seconds, viral_score, key_quote, x_caption_draft, created_at",
      )
      .eq("id", id)
      .maybeSingle();

    if (baseQuery.error) {
      throw new Error(`Supabase query failed (clip_leads): ${baseQuery.error.message}`);
    }
    if (!baseQuery.data) return null;
    const row = baseQuery.data;
    return {
      id: Number(row.id),
      video_id: String(row.video_id),
      title: String(row.title),
      start_seconds: Number(row.start_seconds),
      end_seconds: Number(row.end_seconds),
      viral_score: Number(row.viral_score),
      key_quote: String(row.key_quote),
      x_caption_draft: String(row.x_caption_draft),
      first_reply_credit: null,
      status: "pending",
      x_post_url: null,
      created_at: typeof row.created_at === "string" ? row.created_at : undefined,
    };
  }

  async updateClipLeadStatus(
    id: number,
    status: ClipLeadStatus,
    xPostUrl?: string | null,
  ): Promise<void> {
    const patch: Record<string, unknown> = { status };
    if (xPostUrl !== undefined) {
      patch["x_post_url"] = xPostUrl;
    }

    const { error } = await this.client.from("clip_leads").update(patch).eq("id", id);
    if (error) {
      console.warn(
        `[db] Could not update clip_leads status (${error.message}). ` +
          `Run the ALTER TABLE lines at the bottom of supabase/schema.sql to enable status tracking.`,
      );
    }
  }

  async updateClipLeadCaption(id: number, newCaption: string): Promise<void> {
    const { error } = await this.client
      .from("clip_leads")
      .update({ x_caption_draft: newCaption })
      .eq("id", id);

    if (error) {
      throw new Error(`Supabase caption update failed (clip_leads): ${error.message}`);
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
