import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFlowBundle, diffSettings, ensureFlowSynced, FlowSyncError, type FlowSyncSource } from "../flowBridge";
import { DEFAULT_PRIMARY_ENDPOINT, DEFAULT_SECONDARY_ENDPOINT } from "../../types/llm";
import { defaultFlowRunConfig } from "../../types/preferences";
import type { ProfileSettings } from "../../types/workspace";

const settings = (over: Partial<ProfileSettings> = {}): ProfileSettings => ({
  theme: "light", providerMode: "cloud", secondaryUse: "never", autoSaveProfile: true,
  primary: { ...DEFAULT_PRIMARY_ENDPOINT, baseUrl: "http://llm:1234", model: "m" },
  secondary: DEFAULT_SECONDARY_ENDPOINT,
  flow: defaultFlowRunConfig(),
  ...over,
} as ProfileSettings);

const source = (over: Partial<FlowSyncSource> = {}): FlowSyncSource => ({
  name: "Work", profileMarkdown: "# Me", settings: settings(), ...over,
});

function mockFlow(remote: { hash: string | null; profile_name: string | null; [k: string]: unknown }) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const body = method === "PUT" ? { status: "ok", hash: "new" } : { ...remote, synced_at: null };
    return new Response(JSON.stringify(body), { status: 200 });
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("ensureFlowSynced", () => {
  it("makes no PUT when Flow already holds the bundle", async () => {
    const { hash } = await buildFlowBundle(source());
    const calls = mockFlow({ hash, profile_name: "Work" });
    await ensureFlowSynced("http://flow-a", { source: source() });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    await ensureFlowSynced("http://flow-a", { source: source() }); // cached: no request at all
    expect(calls).toHaveLength(1);
  });

  it("sends the whole bundle when the hash differs", async () => {
    const calls = mockFlow({ hash: "old", profile_name: "Work" });
    await ensureFlowSynced("http://flow-b", { source: source() });
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("http://flow-b/api/sync");
    expect(put.body).toMatchObject({ profile_name: "Work", master: "# Me", llm: { provider: "lmstudio", model: "m" } });
  });

  it("asks before the first sync of a Flow that has its own settings", async () => {
    mockFlow({ hash: null, profile_name: null });
    const fresh = source({ settings: settings({ flow: undefined }) });
    await expect(ensureFlowSynced("http://flow-c", { source: fresh })).rejects.toMatchObject({ problem: "first-sync" });
  });

  it("asks before replacing another workspace profile, and replaces once told to", async () => {
    const calls = mockFlow({ hash: "x", profile_name: "Other" });
    const err = await ensureFlowSynced("http://flow-d", { source: source() }).catch((e) => e);
    expect(err).toBeInstanceOf(FlowSyncError);
    expect(err.remoteProfile).toBe("Other");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    await ensureFlowSynced("http://flow-d", { source: source(), replace: true });
    expect(calls.some((c) => c.method === "PUT")).toBe(true);
  });
});

describe("settings edited on Flow's side", () => {
  const edited = { at: "2026-12-09T10:00:00Z", by: "claude", fields: ["backlog.soft_cap"] };

  it("asks which side to keep while the values differ, even when the hash matches", async () => {
    const { bundle, hash } = await buildFlowBundle(source());
    const flowSettings = { backlog: { ...(bundle.backlog as object), soft_cap: 999 } };
    const calls = mockFlow({ hash, profile_name: "Work", edited, settings: flowSettings });
    const err = await ensureFlowSynced("http://flow-e", { source: source() }).catch((e) => e);
    expect(err).toMatchObject({ problem: "flow-edited" });
    expect(err.edit.diff).toEqual([{ path: "backlog.soft_cap", quiver: (bundle.backlog as { soft_cap: number }).soft_cap, flow: 999 }]);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    await ensureFlowSynced("http://flow-e", { source: source(), replace: true });
    expect(calls.some((c) => c.method === "PUT")).toBe(true);
  });

  it("syncs, clearing Flow's flag, once Quiver holds the same values", async () => {
    const { bundle, hash } = await buildFlowBundle(source());
    const calls = mockFlow({ hash, profile_name: "Work", edited, settings: bundle });
    await ensureFlowSynced("http://flow-f", { source: source() });
    expect(calls.some((c) => c.method === "PUT")).toBe(true);
  });

  it("diffs only the edited fields, treating every kind of unset as equal", () => {
    const quiver = { preferences: { remote_from: [], home_country: null }, llm: { soft_model: "a" } };
    const flow = { preferences: { remote_from: null, home_country: "ES" }, llm: { soft_model: "b", model: "x" } };
    expect(diffSettings(quiver, flow, ["preferences.remote_from", "preferences.home_country"]))
      .toEqual([{ path: "preferences.home_country", quiver: null, flow: "ES" }]);
  });
});

describe("buildFlowBundle llm", () => {
  it("sends an Ollama endpoint as provider ollama, with thinking off when set", async () => {
    const primary = { ...DEFAULT_PRIMARY_ENDPOINT, provider: "ollama" as const, baseUrl: "http://s:1234/v1", model: "qwen", reasoningEffort: "none" as const };
    const { bundle } = await buildFlowBundle(source({ settings: settings({ primary }) }));
    expect(bundle.llm).toMatchObject({ provider: "ollama", base_url: "http://s:1234/v1", reasoning_effort: "none" });
  });

  it("sends reasoning_effort null when thinking is left on", async () => {
    const { bundle } = await buildFlowBundle(source());
    expect(bundle.llm).toMatchObject({ provider: "lmstudio", reasoning_effort: null });
  });

  it("sends the saved model Flow scoring points at", async () => {
    const extra = { ...DEFAULT_PRIMARY_ENDPOINT, id: "x1", baseUrl: "http://other:1234", model: "qwen-x" };
    const flow = { ...defaultFlowRunConfig(), llmEndpoint: "x1" };
    const { bundle } = await buildFlowBundle(source({ settings: settings({ models: [extra], flow }) }));
    expect(bundle.llm).toMatchObject({ base_url: "http://other:1234", model: "qwen-x" });
  });

  it("sends sources as null when all are on, and the chosen list otherwise", async () => {
    expect((await buildFlowBundle(source())).bundle.sources).toBeNull();
    const flow = { ...defaultFlowRunConfig(), sources: ["indeed" as const, "ats" as const] };
    const { bundle, hash } = await buildFlowBundle(source({ settings: settings({ flow }) }));
    expect(bundle.sources).toEqual(["indeed", "ats"]);
    expect(hash).not.toBe((await buildFlowBundle(source())).hash);
  });
});
