import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { RenderPlan } from "../lib/render-plan";
import {
  createPausedFramePreview, PREVIEW_OMIT, PREVIEW_OMIT_WITH_LOOK, type FrameNativeModule, type PausedFrameState,
} from "../lib/preview/paused-frame";

const project = { id: "p1" } as unknown as VideoProject;

function plan(requires: string[]): RenderPlan {
  return {
    version: 2, requires,
    output: { width: 854, height: 480, videoBitrate: 1, audioBitrate: 1, fps: 30, videoCodec: "h264", audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1] },
    videoLayers: [], audioLayers: [], texts: [],
  } as unknown as RenderPlan;
}

function harness(requires: string[]) {
  const omits: (readonly string[])[] = [];
  const sent: string[] = [];
  let seq = 0;
  const native: FrameNativeModule = {
    capabilities: ["key.opacity", "look.lut33", "layer.multi"],
    renderFrameVersion: 1,
    renderFrame: (json, frameIndex, outputUri) => {
      sent.push(json);
      return Promise.resolve({ uri: outputUri, width: 854, height: 480, frameIndex });
    },
    cancelFrame: () => Promise.resolve(),
  };
  const preview = createPausedFramePreview({
    native,
    buildPlan: (_project, _settings, opts) => {
      omits.push(opts.omit);
      return plan(requires);
    },
    newRequestId: () => `r${++seq}`,
    newOutputUri: () => `file:///cache/f${++seq}.png`,
    deleteFile: () => Promise.resolve(),
    sweepStale: () => Promise.resolve(),
  });
  const states: PausedFrameState[] = [];
  preview.subscribe((state) => states.push(state));
  const ready = async () => {
    for (let i = 0; i < 50 && preview.getState().status !== "ready"; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return { preview, omits, sent, states, ready };
}

describe("paused-frame includeLook", () => {
  it("keeps look.lut33 in the omit list only when includeLook is off", () => {
    expect(PREVIEW_OMIT).toContain("look.lut33");
    expect(PREVIEW_OMIT_WITH_LOOK).not.toContain("look.lut33");
    expect([...PREVIEW_OMIT_WITH_LOOK]).toStrictEqual(["geom.crop", "geom.flip", "overlay.sticker"]);
  });

  it("default and includeLook:false request the unchanged omit list", async () => {
    const h = harness(["layer.multi", "look.lut33"]);
    h.preview.request(project, 1);
    await h.ready();
    h.preview.request({ id: "p2" } as unknown as VideoProject, 1, { includeLook: false });
    await h.ready();
    expect(h.omits).toStrictEqual([[...PREVIEW_OMIT], [...PREVIEW_OMIT]]);
    await h.preview.dispose();
  });

  it("includeLook:true builds with look.lut33 retained and sends it to native", async () => {
    const h = harness(["layer.multi", "look.lut33"]);
    h.preview.request(project, 1, { includeLook: true });
    await h.ready();
    expect(h.omits).toStrictEqual([[...PREVIEW_OMIT_WITH_LOOK]]);
    expect(JSON.parse(h.sent[0]!).requires).toContain("look.lut33");
    expect(h.preview.getState().status).toBe("ready");
    await h.preview.dispose();
  });

  it("renders a look-only plan with includeLook but stays inactive without it", async () => {
    const on = harness(["look.lut33"]);
    on.preview.request(project, 1, { includeLook: true });
    await on.ready();
    expect(on.preview.getState().status).toBe("ready");
    await on.preview.dispose();

    const off = harness(["look.lut33"]);
    off.preview.request(project, 1);
    await new Promise((r) => setTimeout(r, 10));
    expect(off.preview.getState()).toStrictEqual({ status: "inactive" });
    expect(off.sent).toHaveLength(0);
    await off.preview.dispose();
  });

  it("re-plans when only includeLook changes for the same project and frame", async () => {
    const h = harness(["layer.multi", "look.lut33"]);
    h.preview.request(project, 1);
    await h.ready();
    h.preview.request(project, 1, { includeLook: true });
    for (let i = 0; i < 50 && h.sent.length < 2; i++) await new Promise((r) => setTimeout(r, 0));
    expect(h.omits).toHaveLength(2);
    expect(h.sent).toHaveLength(2);
    await h.preview.dispose();
  });
});
