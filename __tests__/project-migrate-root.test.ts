// AM-13 / AM-15 の独立回帰テスト(RT-01〜RT-11)。
// 仕様: .omc/plans/project-doc-v2-prototype-contract.md
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { MigrationError, migrateProject } from "../lib/project/migrate";

// フィクスチャは設計書 §8 の定義。凍結ファイルからは import しない。
const base = () => ({
  id: "p1",
  title: "t",
  videoUri: "file:///a.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  trimStart: 0,
  trimEnd: 10,
  filter: null,
  textOverlay: null,
  textOverlays: [],
  bgmTrack: null,
  speed: 1,
  frameLayout: "single",
  frameSlots: [],
  tracks: [],
});

const clip = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  sourceUri: "file:///a.mp4",
  name: id,
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...overrides,
});

const vtrack = (clips: unknown[], overrides: Record<string, unknown> = {}) => ({
  id: "v1",
  type: "video",
  label: "V1",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000",
  isHidden: false,
  ...overrides,
});

function nullPrototypeRoot(members: object): object {
  return Object.assign(Object.create(null), members);
}

function nullRootedCustomPrototype(members: object): object {
  return Object.assign(Object.create(Object.create(null)), members);
}

// `extends null` は super() を呼べないので、new.target.prototype を持つ値を返す。
class ExtendsNull extends null {
  constructor() {
    return Object.create(new.target.prototype);
  }
}

function extendsNullInstance(members: object): object {
  return Object.assign(new ExtendsNull(), members);
}

function throwingPrototypeProxy(target: object, thrown: Error): object {
  return new Proxy(target, {
    getPrototypeOf() {
      throw thrown;
    },
  });
}

function revokedProxy(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function captureError(input: unknown): unknown {
  try {
    migrateProject(input);
  } catch (error) {
    return error;
  }
  return undefined;
}

// path と文言は検証しない(AM-4 / AM-13)。
function expectMigrationError(input: unknown, code: "INVALID" | "UNSUPPORTED_VERSION"): void {
  const error = captureError(input);
  expect(error).toBeInstanceOf(MigrationError);
  expect(error).toHaveProperty("code", code);
}

describe("RT-01 通常のオブジェクトと JSON.parse の結果は受理する", () => {
  it("通常のオブジェクトは受理する", () => {
    const { project } = migrateProject(base());

    expect(project.id).toBe("p1");
    expect(project.schemaVersion).toBe(2);
  });

  it("JSON.parse の結果は通常のオブジェクトと同一の結果になる", () => {
    const parsed: unknown = JSON.parse(JSON.stringify(base()));

    expect(migrateProject(parsed)).toStrictEqual(migrateProject(base()));
  });
});

describe("RT-02 null プロトタイプのルートは受理し、出力は通常オブジェクトと同一", () => {
  it("project / report が通常オブジェクトと一致し、出力のプロトタイプは Object.prototype", () => {
    const input = nullPrototypeRoot(base());
    expect(Object.getPrototypeOf(input)).toBeNull();

    const actual = migrateProject(input);
    const expected = migrateProject(base());

    expect(actual.project).toStrictEqual(expected.project);
    expect(actual.report).toStrictEqual(expected.report);
    expect(Object.getPrototypeOf(actual.project)).toBe(Object.prototype);
  });
});

describe("RT-03 null を根とする独自プロトタイプは INVALID", () => {
  it("Object.create(Object.create(null)) のルートは INVALID", () => {
    const input = nullRootedCustomPrototype(base());
    const prototype: unknown = Object.getPrototypeOf(input);
    expect(prototype).not.toBeNull();
    expect(Object.getPrototypeOf(prototype)).toBeNull();

    expectMigrationError(input, "INVALID");
  });
});

describe("RT-04 null を継承するクラスのインスタンスは INVALID", () => {
  it("class extends null のインスタンスは INVALID", () => {
    const input = extendsNullInstance(base());
    expect(Object.getPrototypeOf(input)).toBe(ExtendsNull.prototype);
    expect(Object.getPrototypeOf(ExtendsNull.prototype)).toBeNull();

    expectMigrationError(input, "INVALID");
  });
});

describe("RT-05 別 realm のプレーンオブジェクトは INVALID、JSON 往復すれば受理", () => {
  it("Node VM で作ったプレーンオブジェクトは INVALID", () => {
    const foreign: unknown = runInNewContext('({ id: "p1" })');
    const prototype: unknown = Object.getPrototypeOf(foreign);
    expect(prototype).not.toBe(Object.prototype);
    expect(Object.getPrototypeOf(prototype)).toBeNull();

    expectMigrationError(foreign, "INVALID");
  });

  it("VM の外で JSON 往復した同じ値は受理する", () => {
    const foreign: unknown = runInNewContext('({ id: "p1" })');
    const local: unknown = JSON.parse(JSON.stringify(foreign));
    expect(Object.getPrototypeOf(local)).toBe(Object.prototype);

    const { project } = migrateProject(local);

    expect(project.id).toBe("p1");
    expect(project.schemaVersion).toBe(2);
  });
});

describe("RT-06 getPrototypeOf が例外を投げる Proxy は INVALID で、元の例外を漏らさない", () => {
  it("MigrationError(INVALID) になり、トラップの例外そのものは外へ出ない", () => {
    const trapError = new Error("getPrototypeOf trap");
    const input = throwingPrototypeProxy(base(), trapError);

    const error = captureError(input);

    expect(error).not.toBe(trapError);
    expect(error).toBeInstanceOf(MigrationError);
    expect(error).toHaveProperty("code", "INVALID");
  });
});

describe("RT-07 失効した Proxy は INVALID", () => {
  it("Proxy.revocable を失効させたルートは INVALID", () => {
    expectMigrationError(revokedProxy(base()), "INVALID");
  });
});

describe("RT-08 ルート判定は版の判定より先", () => {
  const future = () => ({ ...base(), schemaVersion: 3 });

  it("RT-03 の入力(null を根とする独自プロトタイプ)に schemaVersion:3 → INVALID", () => {
    expectMigrationError(nullRootedCustomPrototype(future()), "INVALID");
  });

  it("RT-04 の入力(class extends null)に schemaVersion:3 → INVALID", () => {
    expectMigrationError(extendsNullInstance(future()), "INVALID");
  });

  it("RT-05 の入力(別 realm)に schemaVersion:3 → INVALID", () => {
    const foreign: unknown = runInNewContext('({ id: "p1", schemaVersion: 3 })');

    expectMigrationError(foreign, "INVALID");
  });

  it("RT-06 の入力(getPrototypeOf が例外を投げる Proxy)に schemaVersion:3 → INVALID", () => {
    const trapError = new Error("getPrototypeOf trap");

    expectMigrationError(throwingPrototypeProxy(future(), trapError), "INVALID");
  });

  it("RT-07 の入力(失効した Proxy)に schemaVersion:3 → INVALID", () => {
    expectMigrationError(revokedProxy(future()), "INVALID");
  });

  it("対照: id の無い null プロトタイプの {schemaVersion:3} → UNSUPPORTED_VERSION", () => {
    expectMigrationError(nullPrototypeRoot({ schemaVersion: 3 }), "UNSUPPORTED_VERSION");
  });

  it("対照: id のある null プロトタイプのルートに schemaVersion:3 → UNSUPPORTED_VERSION", () => {
    expectMigrationError(nullPrototypeRoot(future()), "UNSUPPORTED_VERSION");
  });

  it("対照: id の無い通常オブジェクトの {schemaVersion:3} → UNSUPPORTED_VERSION", () => {
    expectMigrationError({ schemaVersion: 3 }, "UNSUPPORTED_VERSION");
  });
});

describe("RT-09 トラップ無しの Proxy は対象のプロトタイプで判定する", () => {
  it("対象がプレーンなら受理し、通常オブジェクトと同じ結果になる", () => {
    expect(migrateProject(new Proxy(base(), {}))).toStrictEqual(migrateProject(base()));
  });
});

describe("RT-10 通常クラスのインスタンスと、プレーンオブジェクトを継承した値は INVALID", () => {
  it("通常クラスのインスタンスは INVALID", () => {
    const input = new (class {
      id = "p1";
    })();

    expectMigrationError(input, "INVALID");
  });

  it("プレーンオブジェクトを継承した値は INVALID", () => {
    const input: unknown = Object.create({ id: "p1" });

    expectMigrationError(input, "INVALID");
  });
});

describe("RT-11 MG-26: adjustment clip の拡張 sourceUri は参照に数えない", () => {
  const videoUri = "file:///a.mp4";
  const otherUri = "file:///v.mp4";
  const input = (mediaSourceUri: string) => ({
    ...base(),
    videoUri,
    tracks: [
      vtrack([clip("c1", { sourceUri: mediaSourceUri })]),
      {
        id: "adj1",
        type: "adjustment",
        label: "調整 1",
        color: "#9CA3AF",
        isHidden: false,
        clips: [{ id: "ac1", sourceUri: videoUri }],
      },
    ],
  });
  const keptAdjustmentTrack = {
    id: "adj1",
    type: "adjustment",
    clips: [{ id: "ac1", sourceUri: videoUri }],
  };

  it("adjustment clip だけが一致する時は videoUri が dropped に載り、拡張キーは残る", () => {
    const { project, report } = migrateProject(input(otherUri));

    expect(report.dropped).toStrictEqual(["videoUri"]);
    expect(project.tracks).toHaveLength(2);
    expect(project.tracks[1]).toMatchObject(keptAdjustmentTrack);
  });

  it("対照: media clip の sourceUri が一致する時は dropped に載らない", () => {
    const { project, report } = migrateProject(input(videoUri));

    expect(report.dropped).toStrictEqual([]);
    expect(project.tracks).toHaveLength(2);
    expect(project.tracks[1]).toMatchObject(keptAdjustmentTrack);
  });
});
