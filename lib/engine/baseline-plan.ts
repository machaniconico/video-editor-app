import type { ExportSettings } from "../export-service";
import type { ProjectDocV2 } from "../project/schema";
import { buildRenderPlan } from "../render-plan/build";
import { PlanError, type RenderPlan } from "../render-plan/types";

export interface BaselinePlanOptions {
  settings: ExportSettings;
  geometry: "omit" | "include";
  textRefWidthOverride?: number;
}

export class BaselinePlanError extends Error {
  constructor(readonly code: "UNSUPPORTED_DOC" | "UNSUPPORTED_OPTION") {
    super(code);
    this.name = "BaselinePlanError";
  }
}

function isRecord(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Project a migrated document onto the current baseline render plan. */
export function compileBaselinePlan(doc: ProjectDocV2, options: BaselinePlanOptions): RenderPlan {
  if (
    !isRecord(options) ||
    !isRecord(options.settings) ||
    (options.geometry !== "omit" && options.geometry !== "include")
  ) {
    throw new BaselinePlanError("UNSUPPORTED_OPTION");
  }
  if (
    !isRecord(doc) ||
    doc.schemaVersion !== 2 ||
    !Array.isArray(doc.tracks) ||
    !Array.isArray(doc.textOverlays)
  ) {
    throw new BaselinePlanError("UNSUPPORTED_DOC");
  }

  try {
    // The builder's editor input type requires metadata and stricter nested
    // fields than the projection. Pass the document values to its normalizers.
    const project = {
      id: doc.id,
      videoUri: "",
      duration: 0,
      trimStart: 0,
      trimEnd: 0,
      speed: 1,
      filter: null,
      textOverlay: null,
      bgmTrack: null,
      aspectRatio: doc.aspectRatio,
      tracks: doc.tracks.filter((track) => track.type !== "adjustment"),
      textOverlays: doc.textOverlays,
      voiceOvers: doc.voiceOvers,
    } as unknown as Parameters<typeof buildRenderPlan>[0];

    const { quality, fps, codec } = options.settings;
    const override = options.textRefWidthOverride;
    const previewWidth = typeof override === "number" && Number.isFinite(override) && override > 0
      ? override
      : doc.textRefWidth;
    const omit = options.geometry === "omit" ? "v2" : ["audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "time.freeze", "trans.fade", "trans.motion", "time.reverse"];

    return buildRenderPlan(project, { quality, fps, codec, previewWidth }, { omit });
  } catch (error) {
    if (error instanceof PlanError && error.code === "EMPTY_TIMELINE") throw error;
    throw new BaselinePlanError("UNSUPPORTED_DOC");
  }
}
