import type { ModelEndpoint } from "../types/llm";
import type { ProfileSettings } from "../types/workspace";
import { defaultFlowRunConfig, type Layer, type ProfilePreferences } from "../types/preferences";
import { canonicalJson, sha256 } from "./profileLayers";
import { redactorFor } from "./redaction";
import { modelByRef } from "./llmService";

export interface FlowStatus {
  connected: boolean;
  configured: boolean;
  totalJobs?: number;
  lastScrape?: string | null;
}

export interface FlowEndpointTestResult {
  reachable: boolean;
  error?: string;
}

function logFlowError(err: unknown, baseUrl: string, action: string) {
  void import("../db/errorLogRepo").then(({ addErrorLog }) => addErrorLog({
    timestamp: new Date().toISOString(),
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
    source: "flow",
    code: err instanceof Error && "code" in err ? (err as any).code : undefined,
    severity: "ERROR",
    metadata: { baseUrl, action } as Record<string, unknown>,
  }));
}

async function checkFlowIdentity(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return false;
    const body = await res.json();
    return body.app === "artemis-flow";
  } catch {
    return false;
  }
}

export async function checkFlowHealth(baseUrl: string): Promise<FlowStatus> {
  const identified = await checkFlowIdentity(baseUrl);
  if (!identified) return { connected: false, configured: false };
  try {
    const res = await fetch(`${baseUrl}/api/settings/status`, { signal: AbortSignal.timeout(3000) });
    const status = res.ok ? await res.json() : {};
    return { connected: true, configured: false, totalJobs: status.total_jobs, lastScrape: status.last_scrape };
  } catch {
    return { connected: true, configured: false };
  }
}

/**
 * Quiver's ProviderType and Flow's provider vocabulary don't line up 1:1
 * (Flow's provider.py only accepts "ollama" | "lmstudio" | "anthropic").
 * "lmstudio" on Flow's side is really just "generic OpenAI-compatible".
 */
export function mapProviderForFlow(endpoint: ModelEndpoint): { provider: string; base_url: string } {
  if (endpoint.provider === "anthropic") {
    return { provider: "anthropic", base_url: endpoint.baseUrl || "https://api.anthropic.com" };
  }
  if (endpoint.provider === "openai-compatible") {
    return { provider: "lmstudio", base_url: endpoint.baseUrl };
  }
  if (endpoint.provider === "ollama") {
    // Flow's native Ollama path forces JSON output, which qwen3.5 needs.
    return { provider: "ollama", base_url: endpoint.baseUrl };
  }
  throw new Error(`Flow does not support the "${endpoint.provider}" provider. Choose an Anthropic, Ollama or OpenAI-compatible endpoint to send to Flow.`);
}

export async function testEndpointFromFlow(
  baseUrl: string,
  endpoint: ModelEndpoint
): Promise<FlowEndpointTestResult> {
  try {
    const mapped = mapProviderForFlow(endpoint);
    const res = await fetch(`${baseUrl}/api/settings/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: mapped.provider,
        model: endpoint.model,
        base_url: mapped.base_url,
        api_key: endpoint.apiKey,
      }),
      signal: AbortSignal.timeout(15000),
    });
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, "testEndpointFromFlow");
    return { reachable: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// --- Digest, search, and scoring control ---------------------------------
// These mirror Flow's own frontend/src/api.ts (same endpoints, same shapes),
// safe to call directly from Quiver per the implementation plan.

export interface FlowJobSummary {
  id: string;
  title: string;
  company: string;
  location: string;
  source: string;
  is_remote: boolean;
  status: string;
  score: number;
  date_posted: string;
  ingested_at: string;
  job_type: string;
  label: string;
  /** The user's "would I apply?" (Flow job_labels); null when not given. */
  verdict?: FitVerdict | null;
  archive_reason: string | null;
  /** LLM-generated 1-2 sentence "why this matched" blurb — only populated for jobs scoring > 70. */
  summary: string | null;
  /** Earlier applications to this company, newest first. Shown, never a gate. */
  company_history?: FlowCompanyApplication[];
  /** Card pre-score, 0-100; null until pre-scored. */
  align_score?: number | null;
  /** JSON behind the score (Flow score_rows): criteria, passes, prescore, caps. Read it with scoreParts(). */
  score_rows?: string | null;
  /** Set when Flow linked this job to an earlier copy with the same text. */
  repost?: FlowRepost | null;
  /** Set when a stronger model (over Flow's MCP) replaced the local scorer's verdict. */
  score_override?: FlowScoreOverride | null;
}

/** The scores Flow averaged, pre-score first, and the limits applied afterwards.
 * Null for jobs scored before Flow stored them, and for a score a stronger
 * model replaced: the parts belong to the local score, not to that one. */
export function scoreParts(job: Pick<FlowJobSummary, "score_rows" | "score_override">):
  { scores: number[]; hasPrescore: boolean; caps: string[] } | null {
  if (!job.score_rows || job.score_override) return null;
  try {
    const rows = JSON.parse(job.score_rows);
    if (!Array.isArray(rows?.passes) || !rows.passes.length) return null;
    const hasPrescore = typeof rows.prescore === "number";
    return { scores: hasPrescore ? [rows.prescore, ...rows.passes] : rows.passes, hasPrescore, caps: rows.caps ?? [] };
  } catch {
    return null;
  }
}

/** Flow's score_override: who rescored the job, and the local verdict it replaced. */
export interface FlowScoreOverride {
  by: string;
  at: string;
  previous: { score: number | null; rationale: string | null; summary: string | null };
}

/** Flow's repost_info: the earlier copies of a job with identical text. */
export interface FlowRepost {
  of: string;
  first_seen: string;
  last_seen: string;
  gap_days: number;
  /** What happened to the earlier copy: just seen, dismissed by you, or applied to. */
  prior: "seen" | "dismissed" | "applied";
  prior_at: string;
  copies: number;
}

export interface FlowJobDetail extends FlowJobSummary {
  description: string;
  job_url: string;
  company_url: string;
  country: string;
  emails: string;
  salary_min: number | null;
  salary_max: number | null;
  salary_currency: string;
  salary_rate: string;
  fit_reasoning: string | null;
  rejection_category: string;
  archived_at: string | null;
  alternate_sources: string | null;
  /** The other copies of a job posted once per location. */
  other_locations?: FlowGroupCopy[];
  /** The location Flow's scorer judged the best fit, for a multi-location job. */
  best_location?: string | null;
}

/** One copy of a job the employer posted once per location (Flow groups them). */
export interface FlowGroupCopy {
  job_id: string;
  location: string;
  job_url: string;
  apply_url: string | null;
  score: number;
  status: string;
}

export interface FlowDashboardStats {
  total_jobs: number;
  by_status: Record<string, number>;
  by_source: Record<string, number>;
  /** New rows per source in the last 7 days; absent on Flow builds before 2026-11-20. */
  source_activity?: Record<string, { new_7d: number; last_new: string | null }>;
  ingested_today: number;
  last_scrape: string | null;
  avg_score: number;
  unscored_count: number;
}

export interface FlowJobListResponse {
  total: number;
  limit: number;
  offset: number;
  jobs: FlowJobSummary[];
}

export interface FlowRankStatus {
  running: boolean;
  phase: string;
  current: number;
  total: number;
  message: string;
  scored: number;
  failed: number;
  error: string;
  finished_at?: string | null;
  /** Recent "HH:MM:SS message" lines from this runner. */
  logs?: string[];
}

export interface FlowSearchStatus {
  running: boolean;
  phase: string;
  current: number;
  total: number;
  message: string;
  error: string;
  /** Net-new rows this search batch has inserted so far. */
  inserted?: number;
  /** The scoring queue reached soft_cap; search resumes once it drains. */
  soft_cap_reached?: boolean;
  /** The last batch found nothing new — Autopilot stops searching. */
  exhausted?: boolean;
  finished_at?: string | null;
  /** Recent "HH:MM:SS message" lines from this runner. */
  logs?: string[];
}

async function flowGet<T>(baseUrl: string, path: string, action: string): Promise<T> {
  try {
    const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`${action} failed: ${res.statusText}`);
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, action);
    throw err;
  }
}

/** Flow's start routes run its preflight first, which probes each LLM for up to 30 s. */
const PREFLIGHT_TIMEOUT_MS = 90000;

async function flowPost<T>(baseUrl: string, path: string, action: string, timeoutMs = 10000): Promise<T> {
  await ensureFlowSynced(baseUrl);
  try {
    const res = await fetch(`${baseUrl}${path}`, { method: "POST", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(syncErrorMessage(await res.json().catch(() => null), `${action} failed: ${res.statusText}`));
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, action);
    throw err;
  }
}

async function flowPut<T>(baseUrl: string, path: string, body: unknown, action: string): Promise<T> {
  await ensureFlowSynced(baseUrl);
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.statusText}`);
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, action);
    throw err;
  }
}

async function flowPatch<T>(baseUrl: string, path: string, body: unknown, action: string): Promise<T> {
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`${action} failed: ${res.statusText}`);
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, action);
    throw err;
  }
}

/** The ranked digest — best-scoring new jobs, per the decided "digest, not board" default presentation.
 * Capped to the top 10 by default — the point of a digest is to not be a wall of everything. */
export function getFlowDigest(baseUrl: string, limit = 10): Promise<FlowJobListResponse> {
  return flowGet(
    baseUrl,
    // exclude_label=reviewed keeps jobs you've already looked at from permanently
    // occupying a digest slot until their status is formally changed.
    // collapse_groups: one row per multi-location job, none you've applied to
    // (Flow before b1402e6 ignores it, so either can deploy first).
    `/api/jobs?status=new&sort_by=score&sort_dir=desc&show_archived=false&exclude_label=reviewed&collapse_groups=true&limit=${limit}`,
    "getFlowDigest"
  );
}

export function getRankStatus(baseUrl: string): Promise<FlowRankStatus> {
  return flowGet(baseUrl, "/api/pipeline/rank/status", "getRankStatus");
}

export function startRank(baseUrl: string): Promise<{ status: string; running: boolean }> {
  return flowPost(baseUrl, "/api/pipeline/rank", "startRank", PREFLIGHT_TIMEOUT_MS);
}

export function stopRank(baseUrl: string): Promise<{ status: string; running: boolean }> {
  return flowPost(baseUrl, "/api/pipeline/rank/stop", "stopRank");
}

/** Search status/stop don't exist on Flow's side yet (Phase 2) — will 404 until built there. */
export function getSearchStatus(baseUrl: string): Promise<FlowSearchStatus> {
  return flowGet(baseUrl, "/api/pipeline/search/status", "getSearchStatus");
}

export function startSearch(baseUrl: string): Promise<{ status: string; message: string }> {
  return flowPost(baseUrl, "/api/pipeline/search", "startSearch", PREFLIGHT_TIMEOUT_MS);
}

export function stopSearch(baseUrl: string): Promise<{ status: string; running: boolean }> {
  return flowPost(baseUrl, "/api/pipeline/search/stop", "stopSearch");
}

// --- Autopilot (the A/B loop: chains batch search + scoring, unattended) ---

export interface FlowAutopilotStatus {
  enabled: boolean;
  /** Why autopilot last powered itself off. "" while running/never started. */
  stopped_reason: "" | "user" | "hard_cap" | "exhausted" | "no_strategy" | "error";
  started_at: string | null;
  stopped_at: string | null;
  ticks: number;
  search: FlowSearchStatus;
  rank: FlowRankStatus;
  rank_backlog_unscored: number;
  /** Search stopped for this run; scoring finishes its queue. */
  hard_cap_reached?: boolean;
  /** Jobs this run found at or above min_score, against cap (null = off). */
  hard_cap?: { cap: number | null; min_score: number; found: number };
  logs: string[];
}

export function getAutopilotStatus(baseUrl: string): Promise<FlowAutopilotStatus> {
  return flowGet(baseUrl, "/api/pipeline/autopilot/status", "getAutopilotStatus");
}

export function startAutopilot(baseUrl: string): Promise<{ status: string; enabled: boolean }> {
  return flowPost(baseUrl, "/api/pipeline/autopilot", "startAutopilot", PREFLIGHT_TIMEOUT_MS);
}

export function stopAutopilot(baseUrl: string): Promise<{ status: string; enabled: boolean }> {
  return flowPost(baseUrl, "/api/pipeline/autopilot/stop", "stopAutopilot");
}

// --- Queue and job-board pool ---------------------------------------------

/** GET /api/queue — the backlog split the way Flow actually handles it. */
export interface FlowQueueSummary {
  to_score: number;
  parked_no_description: number;
  ineligible: number;
  scored: number;
  strong: number;
  /** Below the card pre-score threshold: not deep-scored. */
  prescreened?: number;
  archived_by_reason: Record<string, number>;
  boards: Record<string, { active: number; inactive: number; unchecked: number }>;
  sweep: {
    running: boolean;
    result: { checked: number; promoted: number; inserted: number } | null;
    started_at: string | null;
    finished_at: string | null;
    error: string;
  };
}

export function getQueueSummary(baseUrl: string): Promise<FlowQueueSummary> {
  return flowGet(baseUrl, "/api/queue", "getQueueSummary");
}

/** Check every inactive ATS board once and activate those with matching roles.
 * importLists first refreshes the board lists from the public aggregator. */
export async function startBoardSweep(baseUrl: string, importLists = false): Promise<{ status: string }> {
  await ensureFlowSynced(baseUrl);
  const res = await fetch(`${baseUrl}/api/ats/sweep`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ import_lists: importLists }),
  });
  if (!res.ok) throw new Error(`startBoardSweep failed: ${res.status}`);
  return res.json();
}

// --- Job detail, tracking, and stats --------------------------------------

export function getJob(baseUrl: string, jobId: string): Promise<FlowJobDetail> {
  return flowGet(baseUrl, `/api/jobs/${jobId}`, "getJob");
}

export function updateJobStatus(baseUrl: string, jobId: string, status: string): Promise<void> {
  return flowPatch(baseUrl, `/api/jobs/${jobId}/status`, { status }, "updateJobStatus");
}

export type FitVerdict = "yes" | "maybe" | "no";

/** Record (or with null, remove) the user's fit verdict; Flow keeps it across database clears. */
export function updateJobVerdict(baseUrl: string, jobId: string, verdict: FitVerdict | null): Promise<void> {
  return flowPatch(baseUrl, `/api/jobs/${jobId}/verdict`, { verdict }, "updateJobVerdict");
}

export function updateJobLabel(baseUrl: string, jobId: string, label: string): Promise<void> {
  return flowPatch(baseUrl, `/api/jobs/${jobId}/label`, { label }, "updateJobLabel");
}

export function getDashboardStats(baseUrl: string): Promise<FlowDashboardStats> {
  return flowGet(baseUrl, "/api/dashboard/stats", "getDashboardStats");
}

/** Status-grouped jobs for the Board tab. Archived is deliberately never passed here — it has its own tab. */
export function getJobsByStatus(baseUrl: string, status: string, limit = 100): Promise<FlowJobListResponse> {
  return flowGet(baseUrl, `/api/jobs?status=${status}&limit=${limit}`, "getJobsByStatus");
}

export function getArchivedJobs(baseUrl: string, limit = 100): Promise<FlowJobListResponse> {
  return flowGet(baseUrl, `/api/jobs?status=archived&show_archived=true&sort_by=ingested_at&sort_dir=desc&limit=${limit}`, "getArchivedJobs");
}

export type FlowQueueKey = "to_score" | "strong" | "scored" | "parked" | "ineligible" | "prescreened";

/** The jobs behind one queue counter (or one archive-reason badge), newest
 * capture first, one page at a time. Flow derives the list and the counter
 * from the same predicate, so `total` matches the number on the button. */
export function getQueueJobs(
  baseUrl: string,
  filter: { queue: FlowQueueKey } | { archiveReason: string },
  offset: number,
  limit: number,
): Promise<FlowJobListResponse> {
  const qs = new URLSearchParams({ sort_by: "ingested_at", sort_dir: "desc", offset: String(offset), limit: String(limit) });
  if ("queue" in filter) qs.set("queue", filter.queue);
  else qs.set("archive_reason", filter.archiveReason);
  return flowGet(baseUrl, `/api/jobs?${qs}`, "getQueueJobs");
}

// --- Search strategy visibility and control ---------------------------------

export interface FlowStrategy {
  keywords: string[];
  locations: string[];
  exclude_keywords: string[];
  target_companies: string[];
  salary_floor: number | null;
  salary_floor_currency: string;
  sources: string[];
  results_wanted: number;
  reasoning: string;
  version: number;
}

export interface FlowStrategyHistoryEntry {
  version: number;
  strategy: Omit<FlowStrategy, "version">;
  feedback: string;
  created_at: string;
}

/** The strategy actually used the next time a search runs (see POST /pipeline/search). */
export function getStrategy(baseUrl: string): Promise<FlowStrategy> {
  return flowGet(baseUrl, "/api/strategy", "getStrategy");
}

/** Manual edit from the Strategy tab — saved as a new version, same as a chat-driven refinement. */
export function updateStrategy(baseUrl: string, strategy: FlowStrategy): Promise<FlowStrategy> {
  return flowPut(baseUrl, "/api/strategy", strategy, "updateStrategy");
}

/** Regenerates the strategy from the candidate profile, discarding manual/chat edits. */
export function generateStrategy(baseUrl: string): Promise<FlowStrategy> {
  return flowPost(baseUrl, "/api/strategy/generate", "generateStrategy");
}

export function getStrategyHistory(baseUrl: string, limit = 10): Promise<FlowStrategyHistoryEntry[]> {
  return flowGet(baseUrl, `/api/strategy/history?limit=${limit}`, "getStrategyHistory");
}

// --- Backlog cap settings --------------------------------------------------

export interface FlowBacklogConfig {
  /** Jobs queued to score at which search pauses until scoring catches up.
   * null = never pause search. */
  soft_cap: number | null;
  /** Jobs an autopilot run must find at or above hard_cap_min_score before
   * search stops for good (scoring then finishes its queue). null = off. */
  hard_cap: number | null;
  /** null = archive_score_threshold. */
  hard_cap_min_score?: number | null;
  archive_retention_days: number;
  archive_score_threshold: number;
  /** Days an unscored/unactioned 'new' job can sit before it's archived as
   * stale, independent of score. null = disabled. */
  stale_new_days: number | null;
  /** Skip the boards listed under aggregator_boards in Flow's config/ats.yaml. */
  skip_aggregator_boards?: boolean;
}

export interface FlowCaptureJob {
  id: string;
  url: string;
  title: string;
  company: string | null;
}

/** Description-less jobs for background-tab capture. Flow never hands out
 * LinkedIn and stamps each job so it isn't handed out again for a week. */
export async function getCaptureQueue(baseUrl: string, limit = 1): Promise<FlowCaptureJob[]> {
  const res = await flowGet<{ jobs: FlowCaptureJob[] }>(baseUrl, `/api/capture/queue?limit=${limit}`, "getCaptureQueue");
  return res.jobs;
}

export interface FlowCaptureResult {
  job_id: string | null;
  matched_by: string | null;
  fields_written: string[];
  rescore_queued: boolean;
  error?: string;
}

export async function postCapture(baseUrl: string, capture: unknown): Promise<FlowCaptureResult> {
  try {
    const res = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(capture),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`postCapture failed: ${res.statusText}`);
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, "postCapture");
    throw err;
  }
}

export function getBacklogConfig(baseUrl: string): Promise<FlowBacklogConfig> {
  return flowGet(baseUrl, "/api/settings/backlog", "getBacklogConfig");
}

export async function purgeArchivedJobs(baseUrl: string, retentionDays?: number): Promise<{ status: string; deleted: number }> {
  try {
    const res = await fetch(`${baseUrl}/api/settings/backlog/purge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ retention_days: retentionDays ?? null }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`purgeArchivedJobs failed: ${res.statusText}`);
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, "purgeArchivedJobs");
    throw err;
  }
}

export type FlowDbFormat = "db" | "csv";

/** Flow's whole database (.db) or its jobs table (.csv), as a file to save. */
export async function exportFlowDb(baseUrl: string, format: FlowDbFormat): Promise<{ blob: Blob; filename: string }> {
  try {
    const res = await fetch(`${baseUrl}/api/db/export?format=${format}`, { signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`exportFlowDb failed: ${res.statusText}`);
    const filename = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? `artemis-flow.${format}`;
    return { blob: await res.blob(), filename };
  } catch (err) {
    logFlowError(err, baseUrl, "exportFlowDb");
    throw err;
  }
}

/** A .db replaces everything Flow holds; a .csv merges rows into its jobs by id.
 * Flow backs up its current database first and refuses while a runner is active. */
export async function importFlowDb(
  baseUrl: string, format: FlowDbFormat, file: Blob
): Promise<{ backup: string; jobs?: number; imported?: number; skipped?: { id: string; reason: string }[] }> {
  try {
    const res = await fetch(`${baseUrl}/api/db/import?format=${format}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
      signal: AbortSignal.timeout(300000),
    });
    if (!res.ok) throw new Error(syncErrorMessage(await res.json().catch(() => null), res.statusText));
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, "importFlowDb");
    throw err;
  }
}

/** Empties Flow's jobs and their history; settings and the board pool stay.
 * Flow backs up its current database first and refuses while a runner is active. */
export async function clearFlowDb(baseUrl: string): Promise<{ backup: string }> {
  try {
    const res = await fetch(`${baseUrl}/api/db/clear`, { method: "POST", signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(syncErrorMessage(await res.json().catch(() => null), res.statusText));
    return await res.json();
  } catch (err) {
    logFlowError(err, baseUrl, "clearFlowDb");
    throw err;
  }
}

export interface FlowJobSearchParams {
  search?: string;
  status?: string;
  scoreMin?: number;
  sortBy?: "ingested_at" | "date_posted" | "score" | "salary_max" | "title";
  sortDir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

/** Free-form search/filter/review over the full job set — powers the Search tab.
 * Leaves show_archived off by default so archived jobs stay out unless the
 * caller explicitly filters status=archived (mirrors getArchivedJobs' own call). */
export function searchJobs(baseUrl: string, params: FlowJobSearchParams = {}): Promise<FlowJobListResponse> {
  const qs = new URLSearchParams();
  if (params.search) qs.set("search", params.search);
  if (params.status) qs.set("status", params.status);
  if (params.status === "archived") qs.set("show_archived", "true");
  if (params.scoreMin != null) qs.set("score_min", String(params.scoreMin));
  qs.set("sort_by", params.sortBy || "ingested_at");
  qs.set("sort_dir", params.sortDir || "desc");
  qs.set("limit", String(params.limit ?? 100));
  qs.set("offset", String(params.offset ?? 0));
  return flowGet(baseUrl, `/api/jobs?${qs.toString()}`, "searchJobs");
}

// --- User preferences (who the user is, what they accept) ------------------

/** null = no opinion; true = accepted wherever reachable; false = never;
 * a list = accepted only in these places (cities or country codes). */
export type FlowModeSetting = boolean | string[] | null;

/** Flow's GET/PUT /api/settings/preferences. Every field unset = no filtering
 * and no demotion. Place lists take ISO country codes or region codes. */
export interface FlowPreferences {
  home_country: string | null;
  work_authorisation: string[];
  remote_from: string[];
  relocation_countries: string[];
  work_modes: { remote: FlowModeSetting; hybrid: FlowModeSetting; onsite: FlowModeSetting };
  languages: { name: string; level: string | null }[];
  has_degree: boolean | null;
}

export function getPreferences(baseUrl: string): Promise<FlowPreferences> {
  return flowGet(baseUrl, "/api/settings/preferences", "getPreferences");
}

// --- Assisted apply ----------------------------------------------------------

export interface FlowVerdict {
  gate: string;
  verdict: "pass" | "block" | "ask" | "no_evidence";
  detail: string;
  evidence?: string | null;
}

export interface FlowQueueItem {
  job_id: string;
  title: string;
  company: string;
  company_key: string;
  employer_known: boolean;
  location: string;
  source: string;
  score: number;
  score_spread: number | null;
  score_passes: number | null;
  summary: string | null;
  fit_reasoning: string | null;
  job_url: string;
  apply_url: string | null;
  ats_identity: string | null;
  work_mode: string | null;
  office_days: number | null;
  eligibility: string | null;
  eligibility_reason: string | null;
  verdicts: FlowVerdict[];
  company_history: FlowCompanyApplication[];
  /** The same job's copies in other locations; this item is the one to apply to. */
  other_locations?: FlowGroupCopy[];
  repost?: FlowRepost | null;
  score_override?: FlowScoreOverride | null;
}

/** An earlier application to the same company. Shown, never a gate (P11). */
export interface FlowCompanyApplication {
  applied_at: string;
  job_id: string | null;
  title: string;
  job_url: string | null;
  outcome: string;
}

export interface FlowApplyQueue {
  queue_id: string;
  built_at: string;
  lane: "assisted" | "bulk";
  daily_cap: number | null;
  remaining_today: number | null;
  items: FlowQueueItem[];
  excluded: FlowQueueItem[];
}

export type ApplyWorkMode = "remote" | "hybrid" | "onsite" | "unknown";

/** Optional apply-queue filters. `places` matches jobs open to any of them (IT also matches EU-wide). */
export interface ApplyQueueFilters {
  places?: string;
  workModes?: ApplyWorkMode[];
  titleInclude?: string;
  titleExclude?: string;
}

export function getApplyQueue(
  baseUrl: string,
  p: { minScore: number; maxScore: number; limit: number } & ApplyQueueFilters
): Promise<FlowApplyQueue> {
  const qs = new URLSearchParams({ min_score: String(p.minScore), max_score: String(p.maxScore), limit: String(p.limit) });
  // Optional filters, comma-separated; Flow treats an absent one as "no filter".
  if (p.places?.trim()) qs.set("places", p.places.trim());
  if (p.workModes?.length) qs.set("work_modes", p.workModes.join(","));
  if (p.titleInclude?.trim()) qs.set("title_include", p.titleInclude.trim());
  if (p.titleExclude?.trim()) qs.set("title_exclude", p.titleExclude.trim());
  return flowGet(baseUrl, `/api/apply/queue?${qs}`, "getApplyQueue");
}

export const applicationsExportUrl = (baseUrl: string, format: "csv" | "json") =>
  `${baseUrl}/api/applications?format=${format}`;

// --- Sync (Profile-Management-Spec §6) ----------------------------------------
// Quiver owns every user setting. Before it controls Flow, Flow must hold the
// same bundle; a hash decides whether a PUT is needed.

export interface FlowSyncState {
  hash: string | null;
  profile_name: string | null;
  synced_at: string | null;
  apply?: { daily_cap: number | null; review_by: string | null };
  prescore?: { enabled: boolean; threshold: number };
  sources?: string[] | null;
  /** Settings changed on Flow's side (its MCP) since the last sync. */
  edited?: FlowSettingsEdit | null;
  /** The editable settings as Flow holds them now (bundle shape, no secrets). */
  settings?: Record<string, unknown>;
}

export interface FlowSettingsEdit {
  at: string;
  by: string;
  /** Dotted bundle paths, e.g. "backlog.soft_cap". */
  fields: string[];
}

export interface FlowSettingsDiff {
  path: string;
  quiver: unknown;
  flow: unknown;
}

export type FlowSyncProblem = "first-sync" | "other-profile" | "flow-edited";

/** Sync needs the user: Flow has never been synced and has settings of its
 * own (import or replace?), it holds another workspace profile (replace?), or
 * its settings were changed on its side and differ from Quiver's (which to keep?). */
export class FlowSyncError extends Error {
  constructor(
    public problem: FlowSyncProblem,
    message: string,
    public remoteProfile: string | null = null,
    public edit: { edited: FlowSettingsEdit; diff: FlowSettingsDiff[] } | null = null
  ) {
    super(message);
    this.name = "FlowSyncError";
  }
}

const at = (obj: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);

/** null, undefined, "" and [] all mean "unset" on both sides. */
const norm = (v: unknown): string => {
  const empty = v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
  return empty ? "null" : canonicalJson(v);
};

/** The fields Flow says it edited whose values Quiver's bundle does not share. */
export function diffSettings(bundle: Record<string, unknown>, flow: Record<string, unknown>, fields: string[]): FlowSettingsDiff[] {
  return fields
    .map((path) => ({ path, quiver: at(bundle, path), flow: at(flow, path) }))
    .filter((d) => norm(d.quiver) !== norm(d.flow));
}

export interface FlowSyncSource {
  name: string;
  profileMarkdown: string;
  settings: ProfileSettings;
  preferences?: Layer<ProfilePreferences>;
  fingerprint?: Layer<string>;
}

/** The bundle PUT /api/sync takes, and its hash. */
export async function buildFlowBundle(src: FlowSyncSource): Promise<{ bundle: Record<string, unknown>; hash: string }> {
  const flow = src.settings.flow ?? defaultFlowRunConfig();
  const ep = modelByRef(src.settings, flow.llmEndpoint) ?? src.settings.primary;
  let llm: Record<string, unknown> | null = null;
  if (ep?.model && (ep.provider === "anthropic" || ep.provider === "openai-compatible" || ep.provider === "ollama")) {
    const mapped = mapProviderForFlow(ep);
    llm = {
      provider: mapped.provider, model: ep.model, base_url: mapped.base_url,
      api_key: ep.apiKey || null, temperature: ep.temperature ?? 0,
      soft_model: flow.softModel || null, hard_model: flow.hardModel || null,
      reasoning_effort: ep.reasoningEffort ?? null,
    };
  }
  // Flow only hands these to its LLM and never needs the real values back, so a
  // cloud-backed Flow simply never receives them.
  const redactor = llm && ep ? await redactorFor(ep) : null;
  const hide = (text: string) => (redactor ? redactor.redact(text) : text);
  const body = {
    profile_name: src.name,
    master: hide(src.profileMarkdown),
    preferences: src.preferences?.value ?? null,
    fingerprint: src.fingerprint ? hide(src.fingerprint.value) : null,
    llm,
    backlog: flow.backlog,
    apply: flow.apply,
    prescore: flow.prescore,
    sources: flow.sources ?? null,
  };
  const hash = await sha256(canonicalJson(body));
  return { bundle: { ...body, hash }, hash };
}

async function activeSyncSource(): Promise<FlowSyncSource | null> {
  try {
    const { db } = await import("../db/schema");
    const id = (await db.metadata.get("activeProfileId"))?.value;
    const rec = typeof id === "string" ? await db.profiles.get(id) : undefined;
    return rec
      ? { name: rec.name, profileMarkdown: rec.profileMarkdown, settings: rec.settings,
          preferences: rec.preferences, fingerprint: rec.fingerprint }
      : null;
  } catch {
    return null;
  }
}

/** baseUrl → the hash Flow was last seen holding, so an unchanged profile costs nothing. */
const syncedHash = new Map<string, string>();

export async function getFlowSyncState(baseUrl: string): Promise<FlowSyncState> {
  const res = await fetch(`${baseUrl}/api/sync`, { signal: AbortSignal.timeout(10000) }).catch((err) => {
    logFlowError(err, baseUrl, "getFlowSyncState");
    throw err;
  });
  if (res.status === 404 || res.status === 405) {
    throw new Error("This Flow is older than Quiver: it has no /api/sync. Update Flow (feat/assisted-apply 6ec7a7c or later).");
  }
  if (!res.ok) throw new Error(`getFlowSyncState failed: ${res.statusText}`);
  return res.json();
}

function syncErrorMessage(detail: unknown, fallback: string): string {
  const d = (detail as { detail?: unknown } | null)?.detail;
  if (Array.isArray(d)) {
    return d.map((x: { loc?: unknown[]; msg: string }) => `${(x.loc ?? []).slice(1).join(".")}: ${x.msg}`).join("; ");
  }
  return typeof d === "string" ? d : fallback;
}

/**
 * Make Flow hold what Quiver has. Reads the active profile from IndexedDB
 * unless `source` is given. Throws FlowSyncError when the user must decide
 * (pass `replace: true` once they have), and a plain Error when the PUT fails;
 * either way the caller's control call does not run.
 */
export async function ensureFlowSynced(
  baseUrl: string,
  opts: { source?: FlowSyncSource; replace?: boolean; force?: boolean } = {}
): Promise<FlowSyncState | null> {
  const src = opts.source ?? (await activeSyncSource());
  if (!src) return null;
  const { bundle, hash } = await buildFlowBundle(src);
  if (!opts.force && syncedHash.get(baseUrl) === hash) return null;

  const remote = await getFlowSyncState(baseUrl);
  // Settings edited on Flow's side: the user picks a side, unless Quiver already
  // holds the same values (e.g. just imported them), when the PUT below clears it.
  const diff = remote.edited ? diffSettings(bundle, remote.settings ?? {}, remote.edited.fields) : [];
  if (!opts.replace && remote.edited && diff.length) {
    throw new FlowSyncError("flow-edited", `Flow's settings were changed by ${remote.edited.by}. Open Settings → Flow to keep Flow's or Quiver's.`,
      null, { edited: remote.edited, diff });
  }
  if (remote.hash === hash && !remote.edited) {
    syncedHash.set(baseUrl, hash);
    return remote;
  }
  if (!opts.replace && !remote.hash && !src.settings.flow) {
    throw new FlowSyncError("first-sync", "Flow has settings this profile has not seen yet. Open Settings → Flow to import them or replace them.");
  }
  if (!opts.replace && remote.profile_name && remote.profile_name !== src.name) {
    throw new FlowSyncError("other-profile", `Flow holds the profile "${remote.profile_name}". Open Settings → Flow to replace it with this one.`, remote.profile_name);
  }
  try {
    const res = await fetch(`${baseUrl}/api/sync`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      throw new Error(`Sync to Flow failed: ${syncErrorMessage(await res.json().catch(() => null), res.statusText)}`);
    }
    const state: FlowSyncState = await res.json();
    syncedHash.set(baseUrl, hash);
    return state;
  } catch (err) {
    logFlowError(err, baseUrl, "ensureFlowSynced");
    throw err;
  }
}

export interface FlowLlmSettings {
  provider: string;
  model: string;
  base_url: string;
  soft_model: string | null;
  hard_model: string | null;
}

export function getFlowLlm(baseUrl: string): Promise<FlowLlmSettings> {
  return flowGet(baseUrl, "/api/settings/llm", "getFlowLlm");
}
