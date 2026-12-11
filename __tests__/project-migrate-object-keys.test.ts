// AM-14 の「実行時不変」を固定する対照テスト(OK-01〜OK-06)。
// 仕様: .omc/plans/project-doc-v2-prototype-contract.md
//
// Object メンバー名のキーは必ず JSON.parse で own キーとして作り、
// 確認は global の Object.getOwnPropertyDescriptor で行う。
import { describe, expect, it } from "vitest";

import { migrateProject } from "../lib/project/migrate";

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

// 正準な v2 文書(再移行しても何も変わらない形)。
const canonicalV2 = () => ({
  schemaVersion: 2,
  id: "p1",
  title: "t",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  thumbnailUri: null,
  aspectRatio: "16:9",
  textRefWidth: 360,
  tracks: [],
  textOverlays: [],
});

const COLLISION_NAMES = [
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
];

// `constructor` の値はプリミティブにする(toStrictEqual の型比較が .constructor を === で比べるため)。
const ROOT_MEMBERS_JSON = `{
  "constructor": "c",
  "hasOwnProperty": 7,
  "isPrototypeOf": true,
  "propertyIsEnumerable": false,
  "toLocaleString": null,
  "toString": "s",
  "valueOf": [1, "two", null],
  "__proto__": { "x": 1 },
  "__defineGetter__": { "nested": { "y": 2 } },
  "__defineSetter__": [],
  "__lookupGetter__": 0,
  "__lookupSetter__": ""
}`;

const LAYER_MEMBERS_JSON = `{ "hasOwnProperty": 7, "toString": "s", "__proto__": { "x": 1 } }`;

const EMPTY_REPORT = { migrated: false, dropped: [], repaired: [] };

// オブジェクトの spread は own の `__proto__` を own のまま写す(Object.assign は使わない)。
const rootMembers = (): Record<string, unknown> => JSON.parse(ROOT_MEMBERS_JSON);
const layerMembers = (): Record<string, unknown> => JSON.parse(LAYER_MEMBERS_JSON);

const parseFixture = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const rootKeysInput = (): unknown => parseFixture({ ...canonicalV2(), ...rootMembers() });

const layerKeysInput = (): unknown =>
  parseFixture({
    ...canonicalV2(),
    tracks: [
      { ...vtrack([{ ...clip("c1"), ...layerMembers() }]), ...layerMembers() },
      {
        id: "adj1",
        type: "adjustment",
        label: "調整 1",
        color: "#9CA3AF",
        isHidden: false,
        clips: [
          {
            id: "ac1",
            timelineOffset: 0,
            endTime: null,
            effects: [
              {
                id: "e1",
                type: "preset",
                enabled: true,
                presetId: "mono",
                intensity: 80,
                ...layerMembers(),
              },
            ],
            ...layerMembers(),
          },
        ],
        ...layerMembers(),
      },
    ],
    textOverlays: [
      {
        id: "t1",
        text: "A",
        fontSize: 24,
        x: 50,
        y: 50,
        rotation: 0,
        startTime: 0,
        endTime: null,
        ...layerMembers(),
      },
    ],
  });

const LAYERS: { layer: string; path: (string | number)[] }[] = [
  { layer: "media track", path: ["tracks", 0] },
  { layer: "media clip", path: ["tracks", 0, "clips", 0] },
  { layer: "adjustment track", path: ["tracks", 1] },
  { layer: "adjustment clip", path: ["tracks", 1, "clips", 0] },
  { layer: "effect", path: ["tracks", 1, "clips", 0, "effects", 0] },
  { layer: "overlay", path: ["textOverlays", 0] },
];

function ownValue(target: unknown, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  expect(descriptor, `own プロパティ ${key}`).toBeDefined();
  expect(descriptor?.enumerable, `列挙可能 ${key}`).toBe(true);
  return descriptor?.value;
}

function ownAt(root: unknown, path: (string | number)[]): unknown {
  return path.reduce<unknown>((node, key) => ownValue(node, key), root);
}

function expectOwnMembers(target: unknown, membersJson: string): void {
  const expected: Record<string, unknown> = JSON.parse(membersJson);
  for (const name of Object.getOwnPropertyNames(expected)) {
    expect(ownValue(target, name), name).toStrictEqual(ownValue(expected, name));
  }
}

describe("OK-01 ルートの 12 名の own キーを保持する", () => {
  it.each(COLLISION_NAMES)("%s を own の JSON 値のまま保持する", (name) => {
    const input = rootKeysInput();
    const expected = ownValue(rootMembers(), name);
    expect(ownValue(input, name)).toStrictEqual(expected);

    const { project } = migrateProject(input);

    expect(ownValue(project, name)).toStrictEqual(expected);
  });

  it("report は空で、出力は入力と一致する通常オブジェクト", () => {
    const { project, report } = migrateProject(rootKeysInput());

    expect(report).toStrictEqual(EMPTY_REPORT);
    expect(Object.getPrototypeOf(project)).toBe(Object.prototype);
    expect(project).toStrictEqual(rootKeysInput());
  });
});

describe("OK-02 各層で保持する", () => {
  it.each(LAYERS)("$layer の own キーを保持し、通常オブジェクトのまま", ({ path }) => {
    const input = layerKeysInput();
    expectOwnMembers(ownAt(input, path), LAYER_MEMBERS_JSON);

    const { project } = migrateProject(input);
    const layer = ownAt(project, path);

    expectOwnMembers(layer, LAYER_MEMBERS_JSON);
    expect(Object.getPrototypeOf(layer)).toBe(Object.prototype);
  });

  it("report は空で、出力は入力と一致する通常オブジェクト", () => {
    const { project, report } = migrateProject(layerKeysInput());

    expect(report).toStrictEqual(EMPTY_REPORT);
    expect(Object.getPrototypeOf(project)).toBe(Object.prototype);
    expect(project).toStrictEqual(layerKeysInput());
  });
});

describe("OK-03 持ち越し項目と未知キーの入れ子でも保持する", () => {
  const input = (): unknown =>
    parseFixture({
      ...canonicalV2(),
      stickers: JSON.parse('[{ "toString": 1, "constructor": null }]'),
      futureTop: JSON.parse('{ "hasOwnProperty": { "valueOf": 2 } }'),
    });

  it("持ち越し項目 stickers の入れ子の own キーを保持する", () => {
    expectOwnMembers(ownAt(input(), ["stickers", 0]), '{ "toString": 1, "constructor": null }');

    const { project } = migrateProject(input());

    expectOwnMembers(ownAt(project, ["stickers", 0]), '{ "toString": 1, "constructor": null }');
  });

  it("未知キー futureTop の二段の own キーを保持する", () => {
    expect(ownAt(input(), ["futureTop", "hasOwnProperty", "valueOf"])).toBe(2);

    const { project } = migrateProject(input());

    expect(ownAt(project, ["futureTop", "hasOwnProperty", "valueOf"])).toBe(2);
  });

  it("出力は入力と一致し、report は空", () => {
    const { project, report } = migrateProject(input());

    expect(project).toStrictEqual(input());
    expect(report).toStrictEqual(EMPTY_REPORT);
  });
});

describe("OK-04 旧 textOverlay の実体化でも own キーを写す", () => {
  const membersJson = '{ "toString": 1, "hasOwnProperty": 2, "__proto__": { "x": 1 } }';

  it("v1 の textOverlay の own キーが実体化した overlay に own で残る", () => {
    const input = parseFixture({
      ...base(),
      textOverlay: { text: "Hi", ...JSON.parse(membersJson) },
    });
    expectOwnMembers(ownAt(input, ["textOverlay"]), membersJson);

    const { project } = migrateProject(input);

    expect(project.textOverlays).toHaveLength(1);
    const overlay = ownAt(project, ["textOverlays", 0]);
    expect(ownValue(overlay, "id")).toBe("legacy-text");
    expect(ownValue(overlay, "text")).toBe("Hi");
    expectOwnMembers(overlay, membersJson);
    expect(Object.getPrototypeOf(overlay)).toBe(Object.prototype);
  });
});

describe("OK-05 v1 ルートの衝突キーは合成に影響しない", () => {
  const membersJson = '{ "hasOwnProperty": 7, "constructor": "c" }';
  const input = (): unknown => parseFixture({ ...base(), ...JSON.parse(membersJson) });

  it("合成される tracks はキー無しの時と同一", () => {
    const expected = migrateProject(base()).project.tracks;
    expect(expected).toHaveLength(1);
    expect(expected[0]).toHaveProperty("id", "p1:v");

    const { project } = migrateProject(input());

    expect(project.tracks).toStrictEqual(expected);
  });

  it("衝突キーは出力ルートに own で残る", () => {
    expectOwnMembers(input(), membersJson);

    const { project } = migrateProject(input());

    expectOwnMembers(project, membersJson);
    expect(Object.getPrototypeOf(project)).toBe(Object.prototype);
  });
});

describe("OK-06 冪等", () => {
  it("OK-01 の出力を再移行しても同一で、report は空", () => {
    const first = migrateProject(rootKeysInput());

    const second = migrateProject(first.project);

    expect(second.report).toStrictEqual(EMPTY_REPORT);
    expect(second.project).toStrictEqual(first.project);
    expectOwnMembers(second.project, ROOT_MEMBERS_JSON);
  });

  it("OK-02 の出力を再移行しても同一で、report は空", () => {
    const first = migrateProject(layerKeysInput());

    const second = migrateProject(first.project);

    expect(second.report).toStrictEqual(EMPTY_REPORT);
    expect(second.project).toStrictEqual(first.project);
    for (const { path } of LAYERS) {
      expectOwnMembers(ownAt(second.project, path), LAYER_MEMBERS_JSON);
    }
  });
});
