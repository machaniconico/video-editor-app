import { beforeEach, expect, it, vi } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import {
  normalizeProxyConfig,
  loadProxyState,
  saveProxyConfig,
  registerProxyEntry,
  removeProxyEntries,
  resolvePlaybackUri,
  buildProxySummary,
  findOrphanProxySourceUris,
} from "../lib/proxy-media";
const store = vi.hoisted(() => ({ raw: null as string | null }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async () => store.raw,
    setItem: async (_: string, value: string) => {
      store.raw = value;
    },
  },
}));
beforeEach(() => {
  store.raw = null;
});
const defaults = {
  enabled: false,
  maxResolution: 720,
  quality: "balanced",
} as const;
const enabled = { enabled: true, maxResolution: 480, quality: "fast" } as const;
const entry = {
  sourceUri: "a",
  proxyUri: "file:///cache/proxy_a.mp4",
  createdAt: new Date().toISOString(),
  sizeBytes: 30,
};
const entries = {
  a: entry,
  b: { ...entry, sourceUri: "b", proxyUri: "file:///cache/proxy_b.mp4" },
};
it.each([
  null,
  undefined,
  2,
  [],
  { enabled: "false", maxResolution: 999, quality: "invalid" },
])("normalizes invalid settings %j", (raw) =>
  expect(normalizeProxyConfig(raw)).toEqual(defaults),
);
it("only substitutes matching, valid playback sources", () => {
  expect(normalizeProxyConfig(enabled)).toEqual(enabled);
  expect(resolvePlaybackUri("a", enabled, entries)).toBe(entry.proxyUri);
  expect(resolvePlaybackUri("a", defaults, entries)).toBe("a");
  expect(resolvePlaybackUri("missing", enabled, entries)).toBe("missing");
  expect(resolvePlaybackUri("a", enabled, { a: entries.b })).toBe("a");
  for (const proxyUri of ["", "  ", "file:///../secret", "javascript:alert(1)"])
    expect(
      resolvePlaybackUri("a", enabled, { a: { ...entry, proxyUri } }),
    ).toBe("a");
});
it("counts unique videos across projects, excluding audio", () => {
  const p = {
    videoUri: "a",
    tracks: [{ type: "audio", clips: [{ sourceUri: "b" }] }],
    frameSlots: [{ videoUri: "z" }],
  } as unknown as VideoProject;
  expect(findOrphanProxySourceUris([p], entries)).toEqual(["b"]);
  expect(buildProxySummary([p, p], entries)).toEqual({
    videoCount: 2,
    proxiedCount: 1,
    orphanCount: 1,
    totalBytes: 60,
  });
});
it("serializes updates without dropping config or unrelated entries", async () => {
  await Promise.all([
    saveProxyConfig(enabled),
    registerProxyEntry(entry),
    registerProxyEntry(entries.b),
  ]);
  expect(await loadProxyState()).toEqual({ config: enabled, entries });
  await removeProxyEntries(["a", "missing"]);
  expect(await loadProxyState()).toEqual({
    config: enabled,
    entries: { b: entries.b },
  });
});
it("discards malformed JSON and corrupt records", async () => {
  store.raw = "{";
  expect(await loadProxyState()).toEqual({ config: defaults, entries: {} });
  store.raw = JSON.stringify({
    entries: { a: entry, b: { ...entries.b, sizeBytes: -1 }, c: null },
  });
  expect((await loadProxyState()).entries).toEqual({ a: entry });
});
it("recovers after rejected writes and refuses invalid metadata", async () => {
  const storage = (await import("@react-native-async-storage/async-storage"))
    .default;
  const failed = vi
    .spyOn(storage, "setItem")
    .mockRejectedValueOnce(Error("full"));
  await expect(saveProxyConfig(enabled)).rejects.toThrow("full");
  failed.mockRestore();
  await expect(registerProxyEntry({ ...entry, width: -1 })).rejects.toThrow();
  await registerProxyEntry(entry);
  expect(await loadProxyState()).toEqual({
    config: defaults,
    entries: { a: entry },
  });
});
