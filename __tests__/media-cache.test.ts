import { expect, it, vi } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import {
  formatBytes,
  classifyCacheEntry,
  collectProtectedMediaUris,
  scanMediaCache,
  clearMediaCache,
  type CacheFsAdapter,
} from "../lib/media-cache";

function fixture(...names: string[]) {
  const remove = vi.fn(async (uri: string) => {
    if (uri.endsWith("bad")) throw Error("locked");
  });
  const fs: CacheFsAdapter = {
    rootUri: "file:///cache/",
    list: async () => names.map((name) => ({ name, sizeBytes: 12 })),
    remove,
  };
  return { fs, remove };
}
it.each([
  [-1, "0 B"],
  [NaN, "0 B"],
  [Infinity, "0 B"],
  [0, "0 B"],
  [1023, "1023 B"],
  [1536, "1.5 KB"],
  [2 ** 20, "1 MB"],
  [2 ** 30, "1 GB"],
] as const)("formats %s", (n, s) => expect(formatBytes(n)).toBe(s));
it.each([
  ["preview_frame_1.png", "paused-frames"],
  ["scope_frame_20.png", "video-scopes"],
  ["export_2.partial.mp4", "exports"],
  ["export_2.mp4", "exports"],
  ["proxy_a.mp4", "proxies"],
  ["export_a.mp4", "other"],
  ["../export_1.mp4", "other"],
])("classifies %s", (path, c) => expect(classifyCacheEntry(path)).toBe(c));
it("protects compound sources, narration, BGM and frame slots", () => {
  const project = {
    videoUri: "main",
    tracks: [{ clips: [{ compound: { clips: [{ sourceUri: "nested" }] } }] }],
    voiceOvers: [{ uri: "voice" }],
    bgmTrack: { uri: "music" },
    frameSlots: [{ videoUri: "slot" }],
  } as unknown as VideoProject;
  expect(collectProtectedMediaUris([project])).toEqual(
    new Set(["main", "nested", "voice", "music", "slot"]),
  );
});
it("rejects traversal, encoded separators and absolute paths before IO", async () => {
  const { fs, remove } = fixture(
    "../escape",
    "x/../y",
    "..\\x",
    "%252e%252e",
    "%2Fetc",
    "/file",
    "file:///x",
    "a..b",
    "scope_frame_1.png",
  );
  expect(await scanMediaCache(fs)).toMatchObject({
    totalBytes: 12,
    fileCount: 1,
  });
  await clearMediaCache({}, fs);
  expect(remove.mock.calls).toEqual([["file:///cache/scope_frame_1.png"]]);
});
it("never removes protected URIs, including escaped and plain paths", async () => {
  const { fs, remove } = fixture("a b", "b", "c", "d", "bad");
  const protectedUris = new Set([
    "file:///cache/a%20b",
    "file:///cache/b",
    "/cache/c",
  ]);
  expect(await clearMediaCache({ protectedUris }, fs)).toMatchObject({
    deletedCount: 1,
    freedBytes: 12,
    failedCount: 1,
  });
  expect(remove.mock.calls).toEqual([
    ["file:///cache/d"],
    ["file:///cache/bad"],
  ]);
});
it("restricts deletion to requested categories and exact targets", async () => {
  const { fs, remove } = fixture("proxy_1.mp4", "proxy_2.mp4", "export_1.mp4");
  await clearMediaCache({ categories: [] }, fs);
  await clearMediaCache(
    {
      categories: ["proxies"],
      onlyUris: new Set([
        "file:///cache/proxy_2.mp4",
        "file:///cache/export_1.mp4",
      ]),
    },
    fs,
  );
  expect(remove.mock.calls).toEqual([["file:///cache/proxy_2.mp4"]]);
});
it("returns empty reports when unavailable", async () => {
  const { fs } = fixture();
  fs.list = async () => {
    throw Error("denied");
  };
  for (const adapter of [undefined, fs])
    expect(await scanMediaCache(adapter)).toMatchObject({
      fileCount: 0,
      totalBytes: 0,
      supported: false,
    });
});
it("rejects unsafe roots and keeps case-sensitive targets distinct", async () => {
  const { fs, remove } = fixture("proxy_A.mp4", "proxy_a.mp4");
  await clearMediaCache({}, { ...fs, rootUri: "file:///cache/%2e%2e/" });
  await clearMediaCache(
    { onlyUris: new Set(["file:///cache/proxy_a.mp4"]) },
    fs,
  );
  expect(remove.mock.calls).toEqual([["file:///cache/proxy_a.mp4"]]);
});
it("reports bytes and file counts per category", async () => {
  const { fs } = fixture(
    "preview_frame_2.png",
    "preview_frame_3.png",
    "export_1.mp4",
  );
  const report = await scanMediaCache(fs);
  expect(report.totalBytes).toBe(36);
  expect(report.categories["paused-frames"]).toEqual({
    fileCount: 2,
    totalBytes: 24,
  });
  expect(report.categories.exports).toEqual({ fileCount: 1, totalBytes: 12 });
});
