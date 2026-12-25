import { describe, it, expect, vi } from "vitest";
import { EDITOR_SHORTCUT_GROUPS, filterShortcutGroups, listenForEditorShortcuts, suppressComposingEscapeKeyup, type EditorShortcutActions } from "../lib/editor-shortcuts";
import { TRACK_COLOR_PALETTE } from "../lib/track-meta";

describe("filterShortcutGroups", () => {
  const groups = EDITOR_SHORTCUT_GROUPS;
  const matchingIds = (query: string, isApple = true) =>
    filterShortcutGroups(groups, query, isApple).flatMap(group => group.items.map(item => item.id));

  it.each(["", " \t\n　 "])("returns the original groups for %j", query => {
    expect(filterShortcutGroups(groups, query, true)).toBe(groups);
  });

  it("finds Japanese labels and drops groups without matching items", () => {
    const results = filterShortcutGroups(groups, "分割", true);
    expect(results.map(group => group.id)).toEqual(["editing", "navigation"]);
    expect(results[0].items.map(item => item.id)).toEqual(["splitAtPlayhead", "splitAllAtPlayhead", "joinThroughEdit"]);
    expect(results[1].items.map(item => item.id)).toEqual(["cycleColorCompare"]);
  });

  it("includes all items when the group title matches", () => {
    expect(filterShortcutGroups(groups, "シーク", false)).toEqual([groups[0]]);
  });

  it("finds the work area midpoint by label and platform chord", () => {
    expect(matchingIds("イン／アウト範囲の中央へ移動")).toEqual(["jumpWorkAreaMidpoint"]);
    expect(matchingIds("⌥⇧W")).toEqual(["jumpWorkAreaMidpoint"]);
    expect(matchingIds("Alt+Shift+W", false)).toEqual(["jumpWorkAreaMidpoint"]);
  });

  it("finds only the center work area action by label and either platform chord", () => {
    expect(matchingIds("イン／アウト範囲の中央を再生位置へ移動")).toEqual(["centerWorkAreaAtPlayhead"]);
    expect(matchingIds("⌥⇧Z")).toEqual(["centerWorkAreaAtPlayhead"]);
    expect(matchingIds("Alt+Shift+Z", false)).toEqual(["centerWorkAreaAtPlayhead"]);
  });

  it("finds only the work area end alignment by label and either platform chord", () => {
    expect(matchingIds("イン／アウト範囲の末尾を再生位置へ移動")).toEqual(["moveWorkAreaEndToPlayhead"]);
    expect(matchingIds("⌥⇧Q")).toEqual(["moveWorkAreaEndToPlayhead"]);
    expect(matchingIds("Alt+Shift+Q", false)).toEqual(["moveWorkAreaEndToPlayhead"]);
  });

  it.each([
    ["decreaseClipSpeedFine", "選択クリップの速度を0.1x遅くする", "⌘⌥1", "Ctrl+Alt+1"],
    ["increaseClipSpeedFine", "選択クリップの速度を0.1x速くする", "⌘⌥2", "Ctrl+Alt+2"],
    ["selectFirstTrack", "最上のトラックを選択", "⌘⌥3", "Ctrl+Alt+3"],
    ["selectLastTrack", "最下のトラックを選択", "⌘⌥4", "Ctrl+Alt+4"],
    ["panSelectedTrackFineLeft", "選択トラックのパンを左へ2%", "⌘⌥5", "Ctrl+Alt+5"],
    ["panSelectedTrackFineRight", "選択トラックのパンを右へ2%", "⌘⌥6", "Ctrl+Alt+6"],
  ])("finds %s by label and platform chord", (id, label, apple, other) => {
    expect(matchingIds(label)).toEqual([id]);
    expect(matchingIds(apple)).toEqual([id]);
    expect(matchingIds(other, false)).toEqual([id]);
  });

  it.each([["⌥⇧H", true], ["Alt+Shift+H", false]] as const)(
    "finds the clip midpoint binding by label and %s",
    (chord, isApple) => {
      const label = "選択クリップの中央を再生位置へ";
      expect(matchingIds(label)).toEqual(["alignClipMidpointToPlayhead"]);
      expect(matchingIds(chord, isApple)).toContain("alignClipMidpointToPlayhead");
    },
  );

  it.each(["履歴 トラック 削除", "　履歴　トラック　削除　", "削除 履歴 トラック"])(
    "matches every token across the title and action label for %j",
    query => {
      expect(matchingIds(query)).toEqual(["deleteSelectedTrack", "cleanEmptyTracks"]);
    },
  );

  it("can combine a category, Japanese label, and key alias", () => {
    expect(matchingIds("履歴 削除 Shift Backspace")).toEqual(["deleteSelectedTrack", "deleteMarkersOutsideWorkArea", "rippleDeleteSelected"]);
  });

  it.each([
    ["⌘Z", true, ["undo"]],
    ["⌘Z", false, []],
    ["⌘+Z", true, ["undo"]],
    ["⌘+Z", false, []],
    ["⌘ ＋ z", true, ["undo"]],
    ["Ctrl+Z", false, ["undo"]],
    ["Ctrl+Z", true, []],
    ["⌥R", true, ["resetClipSpeed", "resetAllTrackMixers"]],
    ["⌥R", false, []],
    ["⌥+R", true, ["resetClipSpeed", "resetAllTrackMixers"]],
    ["⌘+⌥+R", true, ["resetAllTrackMixers"]],
    ["Ctrl+Alt+R", false, ["resetAllTrackMixers"]],
    ["⇧Backspace", true, ["deleteSelectedTrack", "deleteMarkersOutsideWorkArea", "rippleDeleteSelected"]],
    ["⇧+Backspace", true, ["deleteSelectedTrack", "deleteMarkersOutsideWorkArea", "rippleDeleteSelected"]],
    ["⌥⇧Backspace", true, ["deleteSelectedTrack", "deleteMarkersOutsideWorkArea"]],
    ["⌘+⌥+X", true, ["resetClipAttributes"]],
    ["⌘ + ⌥ + X", true, ["resetClipAttributes"]],
    ["⌘+⌥+⇧+X", true, ["clearAllClipAttributes"]],
    ["Ctrl+Alt+Shift+X", false, ["clearAllClipAttributes"]],
    ["⌘⌥⇧Home", true, ["nudgeWorkAreaFiveFramesBackward"]],
    ["⌘⌥⇧End", true, ["nudgeWorkAreaFiveFramesForward"]],
    ["Ctrl+Alt+Shift+Home", false, ["nudgeWorkAreaFiveFramesBackward"]],
    ["Ctrl+Alt+Shift+End", false, ["nudgeWorkAreaFiveFramesForward"]],
    ["選択クリップを最上トラックへ移動", true, ["moveClipToTopTrack"]],
    ["選択クリップを最下トラックへ移動", true, ["moveClipToBottomTrack"]],
    ["⌘⌥⇧↑", true, ["moveClipToTopTrack"]],
    ["⌘⌥⇧↓", true, ["moveClipToBottomTrack"]],
    ["Ctrl+Alt+Shift+↑", false, ["moveClipToTopTrack"]],
    ["Ctrl+Alt+Shift+↓", false, ["moveClipToBottomTrack"]],
    ["⌘⇧X", true, ["clearAllTransitions"]],
    ["Ctrl+Shift+X", false, ["clearAllTransitions"]],
    ["全マーカーを一括削除", true, ["clearAllMarkers"]],
    ["⌘⇧G", true, ["clearAllMarkers"]],
    ["Ctrl+Shift+G", false, ["clearAllMarkers"]],
    ["全クリップの速度を1.0xにリセット", true, ["resetAllClipSpeeds"]],
    ["⌘⇧E", true, ["resetAllClipSpeeds"]],
    ["Cmd+Shift+E", true, ["resetAllClipSpeeds"]],
    ["Ctrl+Shift+E", false, ["resetAllClipSpeeds"]],
    ["全クリップの色ラベルを一括解除", true, ["clearAllClipLabelColors"]],
    ["⌘⇧Y", true, ["clearAllClipLabelColors"]],
    ["Cmd+Shift+Y", true, ["clearAllClipLabelColors"]],
    ["Ctrl+Shift+Y", false, ["clearAllClipLabelColors"]],
    ["全トラックのパンを中央にリセット", true, ["resetAllTrackPans"]],
    ["⌥⇧Y", true, ["resetAllTrackPans", "resetAllTrackVolumes"]],
    ["Alt+Shift+Y", false, ["resetAllTrackPans", "resetAllTrackVolumes"]],
    ["全トラックの音量を100%にリセット", true, ["resetAllTrackVolumes"]],
    ["⌘⌥⇧Y", true, ["resetAllTrackVolumes"]],
    ["Cmd+Alt+Shift+Y", true, ["resetAllTrackVolumes"]],
    ["Ctrl+Alt+Shift+Y", false, ["resetAllTrackVolumes"]],
    ["全クリップのメモを一括削除", true, ["clearAllClipNotes"]],
    ["⌘⌥L", true, ["clearAllClipNotes"]],
    ["Cmd+Alt+L", true, ["clearAllClipNotes"]],
    ["Ctrl+Alt+L", false, ["clearAllClipNotes"]],
    ["全クリップのキーフレームを一括解除", true, ["clearAllClipKeyframes"]],
    ["⌘⌥K", true, ["clearAllClipKeyframes"]],
    ["Cmd+Alt+K", true, ["clearAllClipKeyframes"]],
    ["Ctrl+Alt+K", false, ["clearAllClipKeyframes"]],
    ["全クリップのマスクを一括解除", true, ["clearAllClipMasks"]],
    ["⌘⌥O", true, ["clearAllClipMasks"]],
    ["Cmd+Alt+O", true, ["clearAllClipMasks"]],
    ["Ctrl+Alt+O", false, ["clearAllClipMasks"]],
    ["全クリップのエフェクト・合成を一括リセット", true, ["clearAllClipEffects"]],
    ["⌘⌥B", true, ["clearAllClipEffects", "cleanEmptyTracks"]],
    ["Cmd+Alt+B", true, ["clearAllClipEffects", "cleanEmptyTracks"]],
    ["Ctrl+Alt+B", false, ["clearAllClipEffects", "cleanEmptyTracks"]],
    ["選択クリップのキーフレームを解除", true, ["clearSelectedClipKeyframes"]],
    ["Cmd+Shift+J", true, ["clearSelectedClipKeyframes"]],
    ["Ctrl+Shift+J", false, ["clearSelectedClipKeyframes"]],
    ["選択クリップのクロップを解除", true, ["resetClipCrop"]],
    ["Cmd+Shift+O", true, ["resetClipCrop"]],
    ["Ctrl+Shift+O", false, ["resetClipCrop"]],
    ["+", true, ["zoomTimelineIn"]],
    ["Shift+Backspace", false, ["deleteSelectedTrack", "deleteMarkersOutsideWorkArea", "rippleDeleteSelected"]],
    ["Alt+Shift+Backspace", false, ["deleteSelectedTrack", "deleteMarkersOutsideWorkArea"]],
    ["⌥⇧O", true, ["selectClipsWithMasks", "cycleSelectedClipChromaKeyColor"]],
    ["Alt+Shift+O", false, ["selectClipsWithMasks", "cycleSelectedClipChromaKeyColor"]],
    ["⌘⌥⇧O", true, ["selectClipsWithMasks"]],
    ["Ctrl+Alt+Shift+O", false, ["selectClipsWithMasks"]],
    ["音声仕上げプリセット", true, ["cycleSelectedClipAudioFinishingPreset"]],
    ["選択クリップの音量を1%下げる", true, ["nudgeClipVolumeMicroDown"]],
    ["選択クリップの音量を1%上げる", true, ["nudgeClipVolumeMicroUp"]],
    ["⌘⌥7", true, ["nudgeClipVolumeMicroDown"]],
    ["⌘⌥8", true, ["nudgeClipVolumeMicroUp"]],
    ["Ctrl+Alt+7", false, ["nudgeClipVolumeMicroDown"]],
    ["Ctrl+Alt+8", false, ["nudgeClipVolumeMicroUp"]],
    ["選択クリップの音量を100%にリセット", true, ["resetClipVolume"]],
    ["Cmd+Shift+P", true, ["resetClipVolume"]],
    ["Ctrl+Shift+P", false, ["resetClipVolume"]],
    ["cTrL+z", false, ["undo"]],
    ["ＣＴＲＬ＋Ｚ", false, ["undo"]],
    ["ｲﾝ点を設定", true, ["markIn"]],
  ])("finds the displayed keys and normalized labels for %j (Apple: %s)", (query, isApple, expected) => {
    expect(matchingIds(query, isApple)).toEqual(expected);
  });

  it.each([
    ["cmd", "⌘", true],
    ["command+shift+z", "⌘⇧Z", true],
    ["opt", "⌥", true],
    ["option+r", "⌥R", true],
    ["alt+r", "⌥R", true],
    ["opt+r", "Alt+R", false],
    ["option", "Alt", false],
    ["shift", "⇧", true],
    ["control", "Ctrl", false],
  ])("treats %j as %j (Apple: %s)", (alias, keys, isApple) => {
    const expected = matchingIds(keys, isApple);
    expect(expected.length).toBeGreaterThan(0);
    expect(matchingIds(alias, isApple)).toEqual(expected);
  });

  it("finds zoom commands in English and Japanese, including labels without ズーム", () => {
    expect(matchingIds("ZOOM")).toEqual([
      "zoomTimelineIn", "zoomTimelineOut", "resetTimelineZoom", "zoomToSelection", "fitTimelineZoom", "zoomToWorkArea",
    ]);
    expect(matchingIds("ズーム")).toEqual(matchingIds("zoom"));
  });

  it("lists the audio finishing preset in editing with both platform chords", () => {
    const editing = groups.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "cycleSelectedClipAudioFinishingPreset")).toMatchObject({
      label: "選択クリップの音声仕上げプリセットを切替",
      keysApple: ["⌥⇧P"],
      keysOther: ["Alt+Shift+P"],
    });
  });

  it("lists the micro volume shortcuts between coarse volume and volume reset", () => {
    const items = groups.find(group => group.id === "editing")?.items ?? [];
    const coarseDownIndex = items.findIndex(item => item.id === "nudgeClipVolumeCoarseDown");
    expect(coarseDownIndex).toBeGreaterThanOrEqual(0);
    expect(items.slice(coarseDownIndex + 1, coarseDownIndex + 4)).toMatchObject([
      { id: "nudgeClipVolumeMicroDown", label: "選択クリップの音量を1%下げる", keysApple: ["⌘⌥7"], keysOther: ["Ctrl+Alt+7"] },
      { id: "nudgeClipVolumeMicroUp", label: "選択クリップの音量を1%上げる", keysApple: ["⌘⌥8"], keysOther: ["Ctrl+Alt+8"] },
      { id: "resetClipVolume", keysApple: ["⌘⇧P"], keysOther: ["Ctrl+Shift+P"] },
    ]);
  });

  it("lists the transition type cycle in editing with both platform chords", () => {
    const editing = groups.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "cycleSelectedClipTransitionType")).toMatchObject({
      label: "選択クリップのトランジション種類を切替",
      keysApple: ["⌘⌥⇧T"],
      keysOther: ["Ctrl+Alt+Shift+T"],
    });
  });

  it("lists the transition duration cycle after the type cycle with both platform chords", () => {
    const items = groups.find(group => group.id === "editing")?.items ?? [];
    const typeIndex = items.findIndex(item => item.id === "cycleSelectedClipTransitionType");
    expect(typeIndex).toBeGreaterThanOrEqual(0);
    expect(items[typeIndex + 1]).toMatchObject({
      id: "cycleSelectedClipTransitionDuration",
      label: "選択クリップのトランジション長を切替",
      keysApple: ["⌘⇧D"],
      keysOther: ["Ctrl+Shift+D"],
    });
  });

  it("returns no groups when no item satisfies the query", () => {
    expect(filterShortcutGroups(groups, "分割 Backspace", true)).toEqual([]);
    expect(filterShortcutGroups(groups, "見つからない操作", false)).toEqual([]);
  });
});

describe("modal Escape during IME composition", () => {
  function setupEscapeGuard() {
    const win = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const unsubscribe = suppressComposingEscapeKeyup(win as unknown as Window);
    const dispatch = (type: string, init: KeyboardEventInit = {}) => {
      const event = {
        key: "Escape", stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn(), ...init,
      };
      win.addEventListener.mock.calls.find(([name]) => name === type)?.[1](event);
      return event;
    };
    return { win, dispatch, unsubscribe };
  }

  it.each([{ isComposing: true }, { keyCode: 229 }])("blocks the matching keyup after an IME keydown with %j", init => {
    const { dispatch } = setupEscapeGuard();
    expect(dispatch("keydown", init).stopPropagation).not.toHaveBeenCalled();
    dispatch("keydown", { repeat: true });
    const release = dispatch("keyup");
    expect(release.stopPropagation).toHaveBeenCalledOnce();
    expect(release.stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(dispatch("keyup").stopPropagation).not.toHaveBeenCalled();
  });

  it("blocks only the matching Escape release after a Windows IME Process keydown", () => {
    const { dispatch } = setupEscapeGuard();
    const press = { key: "Process", code: "Escape", keyCode: 229, isComposing: true };
    dispatch("keydown", press);
    const release = dispatch("keyup", { key: "Escape", isComposing: false });
    expect(release.stopPropagation).toHaveBeenCalledOnce();
    expect(release.stopImmediatePropagation).toHaveBeenCalledOnce();

    for (const type of ["keydown", "keyup"]) {
      const plain = dispatch(type, { key: "Escape", isComposing: false });
      expect(plain.stopPropagation).not.toHaveBeenCalled();
      expect(plain.stopImmediatePropagation).not.toHaveBeenCalled();
    }
  });

  it("blocks Escape released during composition and passes other releases through", () => {
    const { dispatch } = setupEscapeGuard();
    expect(dispatch("keyup", { key: "Enter", isComposing: true }).stopPropagation).not.toHaveBeenCalled();
    expect(dispatch("keyup", { isComposing: true }).stopPropagation).toHaveBeenCalledOnce();
  });

  it.each(["blur", "keydown"])("clears a missed Escape keyup on %s", type => {
    const { dispatch } = setupEscapeGuard();
    dispatch("keydown", { isComposing: true });
    dispatch(type);
    expect(dispatch("keyup").stopPropagation).not.toHaveBeenCalled();
  });

  it("adds and removes the keyboard listeners in the capture phase", () => {
    const { win, unsubscribe } = setupEscapeGuard();
    expect(win.addEventListener.mock.calls).toEqual([
      ["keydown", expect.any(Function), true], ["keyup", expect.any(Function), true], ["blur", expect.any(Function)],
    ]);
    unsubscribe();
    expect(win.removeEventListener.mock.calls).toEqual(win.addEventListener.mock.calls);
  });
});

function setup({ platform = "MacIntel", canUndo = true, canRedo = true, getSelection }: {
  platform?: string;
  canUndo?: boolean;
  canRedo?: boolean;
  getSelection?: () => { toString(): string } | null;
} = {}) {
  const body = { isContentEditable: false };
  const documentElement = { isContentEditable: false };
  const dialogs: { getClientRects: () => unknown[]; visibility: string }[] = [];
  const listeners = new Map<string, (e: KeyboardEvent) => void>();
  const win = {
    navigator: { platform },
    document: { body, documentElement, querySelectorAll: () => dialogs },
    getSelection,
    getComputedStyle: (el: { visibility: string }) => ({ visibility: el.visibility }),
    addEventListener: (type: string, fn: (e: KeyboardEvent) => void) => {
      listeners.set(type, fn);
    },
    removeEventListener: (type: string, fn: (e: KeyboardEvent) => void) => {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  const actions = { togglePlay: vi.fn(), undo: vi.fn(), redo: vi.fn(), canUndo, canRedo };
  let current: EditorShortcutActions | null = actions;
  const subscribe = () => listenForEditorShortcuts(win as unknown as Window, () => current);
  const unsubscribe = subscribe();

  const press = (init: Record<string, unknown> = {}) => {
    const event = {
      key: " ",
      keyCode: 32,
      target: body,
      repeat: false,
      isComposing: false,
      defaultPrevented: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
      ...init,
    };
    listeners.get("keydown")?.(event as unknown as KeyboardEvent);
    return event;
  };
  const release = (key: string, code?: string) => {
    const event = { key, code, preventDefault: vi.fn() };
    listeners.get("keyup")?.(event as unknown as KeyboardEvent);
    return event;
  };
  const blur = () => listeners.get("blur")?.({} as KeyboardEvent);
  const calls = () => [actions.togglePlay, actions.undo, actions.redo].map((f) => f.mock.calls.length);
  const clearProject = () => {
    current = null;
  };

  return { press, release, blur, calls, actions, dialogs, documentElement, listeners, subscribe, unsubscribe, clearProject };
}

const cmdZ = { key: "z", keyCode: 90, metaKey: true };
const ctrlZ = { key: "z", keyCode: 90, ctrlKey: true };

describe("editor keyboard shortcuts", () => {
  it("toggles play once per Space press and consumes the event", () => {
    const { press, calls, documentElement } = setup();
    expect(press().preventDefault).toHaveBeenCalled();
    expect(calls()).toEqual([1, 0, 0]);
    press({ target: documentElement });
    expect(calls()).toEqual([2, 0, 0]);
  });

  it("consumes the repeats of an owned Space, and does nothing on keyup", () => {
    const { press, release, calls } = setup();
    press();
    expect(press({ repeat: true }).preventDefault).toHaveBeenCalled();
    expect(press({ repeat: true }).preventDefault).toHaveBeenCalled();
    expect(release(" ").preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([1, 0, 0]);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["MacIntel", cmdZ, ctrlZ],
    ["Win32", ctrlZ, cmdZ],
    ["Linux x86_64", ctrlZ, cmdZ],
  ])("uses the undo/redo modifier of %s only", (platform, chord, other) => {
    const { press, calls } = setup({ platform });
    expect(press(chord).preventDefault).toHaveBeenCalled();
    expect(calls()).toEqual([0, 1, 0]);
    expect(press({ ...chord, key: "Z", shiftKey: true }).preventDefault).toHaveBeenCalled();
    expect(calls()).toEqual([0, 1, 1]);
    expect(press(other).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...other, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([0, 1, 1]);
  });

  it("picks the direction from Shift, not from the letter case (Caps Lock)", () => {
    const { press, calls } = setup();
    press({ ...cmdZ, key: "Z" });
    expect(calls()).toEqual([0, 1, 0]);
    press({ ...cmdZ, key: "z", shiftKey: true });
    expect(calls()).toEqual([0, 1, 1]);
  });

  it.each([
    ["MacIntel", cmdZ],
    ["Win32", ctrlZ],
  ] as const)("fits with Shift+Z and keeps modified Shift+Z for redo on %s", (platform, redoChord) => {
    const { press, actions } = setup({ platform });
    const fitTimelineZoom = vi.fn();
    Object.assign(actions, { fitTimelineZoom });
    expect(press({ key: "z" }).preventDefault).not.toHaveBeenCalled();
    const fitChord = { key: "Z", shiftKey: true };
    expect(press(fitChord).preventDefault).toHaveBeenCalled();
    expect(press({ ...fitChord, repeat: true }).preventDefault).toHaveBeenCalled();
    expect(fitTimelineZoom).toHaveBeenCalledTimes(1);
    expect(actions.redo).not.toHaveBeenCalled();

    expect(press({ ...redoChord, ...fitChord }).preventDefault).toHaveBeenCalled();
    expect(actions.redo).toHaveBeenCalledTimes(1);
    expect(fitTimelineZoom).toHaveBeenCalledTimes(1);
    expect(actions.undo).not.toHaveBeenCalled();
  });

  it.each<[string, boolean]>([
    ["undo", false],
    ["redo", true],
  ])("leaves an unavailable %s chord to the browser, repeats included", (_name, shiftKey) => {
    const { press, calls, actions } = setup({ canUndo: false, canRedo: false });
    const chord = { ...cmdZ, shiftKey };
    expect(press(chord).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    // Becoming available mid-hold does not hand that press to the editor.
    actions.canUndo = actions.canRedo = true;
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([0, 0, 0]);
  });

  it.each<[string, boolean, number[]]>([
    ["undo", false, [0, 1, 0]],
    ["redo", true, [0, 0, 1]],
  ])("keeps consuming an owned %s chord after history runs out", (_name, shiftKey, expected) => {
    const { press, calls, actions } = setup();
    const chord = { ...cmdZ, shiftKey };
    press(chord);
    actions.canUndo = actions.canRedo = false;
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalled();
    expect(calls()).toEqual(expected);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["Space", {}, " "],
    ["Cmd+Z", cmdZ, "z"],
    ["Cmd+Shift+Z", { ...cmdZ, key: "Z", shiftKey: true }, "Z"],
  ])("drops %s ownership on keyup and on window blur", (_name, init, key) => {
    const { press, release, blur } = setup();
    press(init);
    release(key);
    expect(press({ ...init, repeat: true }).preventDefault).not.toHaveBeenCalled();
    press(init);
    blur();
    expect(press({ ...init, repeat: true }).preventDefault).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["MacIntel", cmdZ, "Meta"],
    ["Win32", ctrlZ, "Control"],
  ])("keeps a held Z owned across a modifier release on %s", (platform, chord, modifier) => {
    const { press, release, calls } = setup({ platform });
    press(chord);
    release(modifier);
    // Without the modifier it is not a shortcut.
    expect(press({ key: "z", repeat: true }).preventDefault).not.toHaveBeenCalled();
    // Modifier pressed again while Z is still down: same press, so no second call.
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalled();
    expect(press({ ...chord, shiftKey: true, repeat: true }).preventDefault).toHaveBeenCalled();
    expect(calls()).toEqual([0, 1, 0]);
  });

  it("starts fresh on a new press even if the previous keyup never arrived", () => {
    const { press, release, calls, actions } = setup();
    press(cmdZ);
    release("Meta"); // macOS sends no keyup for Z while Cmd is held
    actions.canUndo = false;
    expect(press(cmdZ).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...cmdZ, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([0, 1, 0]);
  });

  it("does not consume owned repeats once focus, a dialog or the project takes over", () => {
    const { press, calls, dialogs, clearProject } = setup();
    press();
    expect(press({ repeat: true, target: { isContentEditable: false } }).preventDefault).not.toHaveBeenCalled();
    dialogs.push({ getClientRects: () => [{}], visibility: "visible" });
    expect(press({ repeat: true }).preventDefault).not.toHaveBeenCalled();
    dialogs.length = 0;
    clearProject();
    expect(press({ repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([1, 0, 0]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["already handled", { defaultPrevented: true }],
    ["composing", { isComposing: true }],
    ["IME keyCode 229", { keyCode: 229 }],
    ["Shift+Space", { shiftKey: true }],
    ["Ctrl+Space", { ctrlKey: true }],
    ["Meta+Space", { metaKey: true }],
    ["Alt+Space", { altKey: true }],
    ["Alt+Cmd+Z", { ...cmdZ, altKey: true }],
    ["Ctrl+Cmd+Z", { ...cmdZ, ctrlKey: true }],
    ["plain Z", { key: "z" }],
    ["Cmd+Y", { key: "y", metaKey: true }],
    // Any focused element: inputs, contenteditable, role-less pressables, switches.
    ["focused element", { target: { isContentEditable: false } }],
    ["focused element with Cmd+Z", { ...cmdZ, target: { isContentEditable: false } }],
  ])("ignores %s", (_name, init) => {
    const { press, calls } = setup();
    expect(press(init).preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([0, 0, 0]);
  });

  it("stands down only while a dialog is actually visible", () => {
    const { press, calls, dialogs } = setup();
    const dialog = { getClientRects: () => [{}], visibility: "visible" };
    dialogs.push(dialog);
    expect(press().preventDefault).not.toHaveBeenCalled();
    press(cmdZ);
    expect(calls()).toEqual([0, 0, 0]);

    dialog.visibility = "hidden";
    press();
    dialog.visibility = "visible";
    dialog.getClientRects = () => []; // display: none
    press();
    expect(calls()).toEqual([2, 0, 0]);
  });

  it("does nothing without a project", () => {
    const { press, calls, clearProject } = setup();
    clearProject();
    expect(press().preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([0, 0, 0]);
  });

  it("removes every listener and carries no ownership into the next subscription", () => {
    const { press, calls, listeners, subscribe, unsubscribe } = setup();
    press();
    unsubscribe();
    expect(listeners.size).toBe(0);
    press();
    subscribe();
    expect(press({ repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(calls()).toEqual([1, 0, 0]);
  });
});

const clipLabelShortcuts = [
  ["clearClipLabelColor", "0", "º"],
  ["setClipLabelColor1", "1", "¡"],
  ["setClipLabelColor2", "2", "™"],
  ["setClipLabelColor3", "3", "£"],
  ["setClipLabelColor4", "4", "¢"],
  ["setClipLabelColor5", "5", "∞"],
  ["setClipLabelColor6", "6", "§"],
  ["setClipLabelColor7", "7", "¶"],
  ["setClipLabelColor8", "8", "•"],
] as const;

const fineClipSpeedShortcuts = [
  ["decreaseClipSpeedFine", "setClipLabelColor1", "1", "¡"],
  ["increaseClipSpeedFine", "setClipLabelColor2", "2", "™"],
] as const;

const microClipVolumeShortcuts = [
  ["nudgeClipVolumeMicroDown", "setClipLabelColor7", "7", "¶"],
  ["nudgeClipVolumeMicroUp", "setClipLabelColor8", "8", "•"],
] as const;

describe.each([
  ["MacIntel", "metaKey"],
  ["Win32", "ctrlKey"],
  ["Linux", "ctrlKey"],
] as const)("fine clip speed shortcuts on %s", (platform, modifier) => {
  it.each(fineClipSpeedShortcuts)("dispatches %s separately from %s", (speedId, labelId, digit, symbol) => {
    const { press, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, { [speedId]: () => run(speedId), [labelId]: () => run(labelId) });

    const keys = platform === "MacIntel" ? [digit, symbol] : [digit];
    for (const key of keys) {
      expect(press({ key, altKey: true, [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    }
    expect(run.mock.calls).toEqual(keys.flatMap(() => [[speedId], [labelId]]));
  });
});

it.each(fineClipSpeedShortcuts)("releases Apple %s repeat ownership when keyup reports the Option symbol", (
  speedId, _labelId, digit, symbol,
) => {
  const { press, release, actions } = setup();
  const adjustSpeed = vi.fn();
  Object.assign(actions, { [speedId]: adjustSpeed });
  const chord = { key: symbol, altKey: true, metaKey: true };

  expect(press(chord).preventDefault).toHaveBeenCalledOnce();
  expect(press({ ...chord, key: digit, repeat: true }).preventDefault).toHaveBeenCalledOnce();
  expect(adjustSpeed).toHaveBeenCalledOnce();
  expect(release(symbol).preventDefault).not.toHaveBeenCalled();
  expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
  expect(press(chord).preventDefault).toHaveBeenCalledOnce();
  expect(adjustSpeed).toHaveBeenCalledTimes(2);
});

const pageSeekShortcuts = [
  ["stepCoarseBackward", { key: "PageUp" }, "5秒戻る", "PgUp", "PgUp"],
  ["stepCoarseForward", { key: "PageDown" }, "5秒進む", "PgDn", "PgDn"],
  ["stepFiveFramesBackward", { key: "PageUp", shiftKey: true }, "5フレーム戻る", "⇧PgUp", "Shift+PgUp"],
  ["stepFiveFramesForward", { key: "PageDown", shiftKey: true }, "5フレーム進む", "⇧PgDn", "Shift+PgDn"],
] as const;

describe.each(["MacIntel", "Win32"])("Page seek shortcuts on %s", platform => {
  it.each(pageSeekShortcuts)("runs %s once per press and leaves modified presses alone", (id, chord) => {
    const { press, release, actions } = setup({ platform });
    const seek = vi.fn();
    Object.assign(actions, { [id]: seek });

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release(chord.key);
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
      expect(press({ ...chord, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(seek).toHaveBeenCalledOnce();
  });
});

const trackSelectionShortcuts = [
  ["selectPrevTrack", "PageUp", "上のトラックを選択", "⌥PgUp", "Alt+PgUp", "stepCoarseBackward", "stepFiveFramesBackward"],
  ["selectNextTrack", "PageDown", "下のトラックを選択", "⌥PgDn", "Alt+PgDn", "stepCoarseForward", "stepFiveFramesForward"],
] as const;

describe("Track selection shortcuts", () => {
  it.each(trackSelectionShortcuts)("lists %s in navigation on both platforms", (id, _key, label, apple, other) => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [apple], keysOther: [other], modifier: false, shift: false, alt: true,
    });
  });

  describe.each(["MacIntel", "Win32"])("on %s", platform => {
    it.each(trackSelectionShortcuts)("runs %s once per press alongside Page seek shortcuts", (
      id, key, _label, _apple, _other, coarseSeekId, frameSeekId,
    ) => {
      const { press, release, actions } = setup({ platform });
      const selectTrack = vi.fn();
      const coarseSeek = vi.fn();
      const frameSeek = vi.fn();
      Object.assign(actions, { [id]: selectTrack, [coarseSeekId]: coarseSeek, [frameSeekId]: frameSeek });
      const chord = { key, altKey: true };

      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(selectTrack).toHaveBeenCalledOnce();
      expect(coarseSeek).not.toHaveBeenCalled();
      expect(frameSeek).not.toHaveBeenCalled();

      expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(selectTrack).toHaveBeenCalledOnce();
      expect(coarseSeek).toHaveBeenCalledOnce();
      expect(frameSeek).toHaveBeenCalledOnce();
    });
  });
});

const edgeTrackSelectionShortcuts = [
  ["selectFirstTrack", "setClipLabelColor3", "3", "£", "最上のトラックを選択"],
  ["selectLastTrack", "setClipLabelColor4", "4", "¢", "最下のトラックを選択"],
] as const;

describe("Edge track selection shortcuts", () => {
  it("lists the first and last track shortcuts after the next track shortcut", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    const nextTrackIndex = navigation?.items.findIndex(item => item.id === "selectNextTrack") ?? -1;
    expect(nextTrackIndex).toBeGreaterThanOrEqual(0);
    expect(navigation?.items.slice(nextTrackIndex + 1, nextTrackIndex + 3)).toMatchObject(
      edgeTrackSelectionShortcuts.map(([id, , digit, , label]) => ({
        id, label, keysApple: [`⌘⌥${digit}`], keysOther: [`Ctrl+Alt+${digit}`],
        modifier: true, shift: false, alt: true,
      })),
    );
  });

  describe.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
    ["Linux", "ctrlKey"],
  ] as const)("on %s", (platform, modifier) => {
    it.each(edgeTrackSelectionShortcuts)("dispatches %s separately from %s", (trackId, labelId, digit, symbol) => {
      const { press, actions } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, { [trackId]: () => run(trackId), [labelId]: () => run(labelId) });

      const keys = platform === "MacIntel" ? [digit, symbol] : [digit];
      for (const key of keys) {
        expect(press({ key, altKey: true, [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
        expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      }
      expect(run.mock.calls).toEqual(keys.flatMap(() => [[trackId], [labelId]]));
    });
  });

  it.each(edgeTrackSelectionShortcuts)("releases Apple %s repeat ownership on Option symbol keyup", (
    trackId, _labelId, digit, symbol,
  ) => {
    const { press, release, actions } = setup();
    const selectTrack = vi.fn();
    Object.assign(actions, { [trackId]: selectTrack });
    const chord = { key: digit, altKey: true, metaKey: true };
    const repeat = { ...chord, key: symbol, repeat: true };

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    expect(selectTrack).toHaveBeenCalledOnce();
    expect(release(symbol).preventDefault).not.toHaveBeenCalled();
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(selectTrack).toHaveBeenCalledTimes(2);
  });
});

const clipFlipShortcuts = [
  ["toggleClipFlipH", { key: "h" }],
  ["toggleClipFlipV", { key: "H", shiftKey: true }],
] as const;

describe.each(["MacIntel", "Win32"])("Clip flip shortcuts on %s", platform => {
  it.each(clipFlipShortcuts)("runs %s once per press and leaves modified presses alone", (id, chord) => {
    const { press, release, actions } = setup({ platform });
    const handlers = { toggleClipFlipH: vi.fn(), toggleClipFlipV: vi.fn() };
    Object.assign(actions, handlers);

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
      expect(press({ ...chord, repeat: true, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }
    release(chord.key);
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
      expect(press({ ...chord, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }

    expect(handlers.toggleClipFlipH).toHaveBeenCalledTimes(id === "toggleClipFlipH" ? 1 : 0);
    expect(handlers.toggleClipFlipV).toHaveBeenCalledTimes(id === "toggleClipFlipV" ? 1 : 0);
  });
});

describe.each([
  ["MacIntel", "metaKey", "ctrlKey", "π", "∏"],
  ["Win32", "ctrlKey", "metaKey", "p", "P"],
] as const)("P shortcuts on %s", (platform, modifier, otherModifier, altCharacter, altShiftCharacter) => {
  it("dispatches each P chord to exactly one action", () => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    const chords = [
      ["toggleFullscreenPreview", { key: "p" }],
      ["toggleTemplatePanel", { key: "P", shiftKey: true }],
      ["cycleSelectedClipNoiseReduction", { key: altCharacter, altKey: true }],
      ["cycleSelectedClipAudioFinishingPreset", { key: altShiftCharacter, altKey: true, shiftKey: true }],
      ["resetClipVolume", { key: "P", [modifier]: true, shiftKey: true }],
      ["selectClipsWithAudioProcessing", { key: altShiftCharacter, [modifier]: true, altKey: true, shiftKey: true }],
    ] as const;
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });

    for (const [, chord] of chords) expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "P", [otherModifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });
});

const shortcuts = [
  ...clipLabelShortcuts.map(([id, key]) => [id, { key, altKey: true }] as const),
  ["goToTimecode", { key: "g", metaKey: true }],
  ["toggleTextPanel", { key: "t" }],
  ["toggleTextPanel", { key: "T" }],
  ["toggleFilterPanel", { key: "C", shiftKey: true }],
  ["toggleSpeedPanel", { key: "e" }],
  ["toggleAudioToolsPanel", { key: "u" }],
  ["toggleMarkersPanel", { key: "K", shiftKey: true }],
  ["toggleAdjustmentPanel", { key: "Y", shiftKey: true }],
  ["toggleMusicPanel", { key: "B", shiftKey: true }],
  ["toggleTrimPanel", { key: "t", altKey: true }],
  ["toggleFramePanel", { key: "f", altKey: true }],
  ["toggleTemplatePanel", { key: "P", shiftKey: true }],
  ["cyclePreviewGuide", { key: "g" }],
  ["cyclePreviewGuide", { key: "G" }],
  ["cycleColorCompare", { key: "\\" }],
  ["cycleColorCompare", { key: "\\", shiftKey: true }],
  ["cycleColorCompare", { key: "¥" }],
  ["cycleProjectFilter", { key: "\\", altKey: true }],
  ["resetProjectLook", { key: "\\", metaKey: true, altKey: true }],
  ["toggleFullscreenPreview", { key: "p" }],
  ["toggleFullscreenPreview", { key: "P" }],
  ["markIn", { key: "i" }],
  ["markOut", { key: "O" }],
  ["jumpWorkAreaIn", { key: "I", shiftKey: true }],
  ["jumpWorkAreaOut", { key: "O", shiftKey: true }],
  ["jumpWorkAreaMidpoint", { key: "W", altKey: true, shiftKey: true }],
  ["jumpWorkAreaMidpoint", { key: "„", altKey: true, shiftKey: true }],
  ["jumpSelectedClipStart", { key: "{" }],
  ["jumpSelectedClipStart", { key: "{", shiftKey: true }],
  ["jumpSelectedClipEnd", { key: "}" }],
  ["jumpSelectedClipEnd", { key: "}", shiftKey: true }],
  ["jumpSelectedClipMidpoint", { key: "÷", code: "Slash", altKey: true }],
  ["clearWorkArea", { key: "x" }],
  ["markSelection", { key: "X", shiftKey: true }],
  ["markBetweenMarkers", { key: "/", code: "Slash", metaKey: true, altKey: true }],
  ["markBetweenMarkers", { key: "÷", code: "Slash", metaKey: true, altKey: true }],
  ["markBetweenMarkers", { key: "/", code: "Slash", ctrlKey: true, altKey: true }],
  ["markEntireTimeline", { key: "0", code: "Digit0", metaKey: true, altKey: true }],
  ["markEntireTimeline", { key: "º", code: "Digit0", metaKey: true, altKey: true }],
  ["markEntireTimeline", { key: "0", code: "Digit0", ctrlKey: true, altKey: true }],
  ["shiftWorkAreaBackward", { key: "Home", altKey: true, shiftKey: true }],
  ["shiftWorkAreaForward", { key: "End", altKey: true, shiftKey: true }],
  ["nudgeWorkAreaFrameBackward", { key: "Home", metaKey: true, altKey: true }],
  ["nudgeWorkAreaFrameForward", { key: "End", metaKey: true, altKey: true }],
  ["nudgeWorkAreaFiveFramesBackward", { key: "Home", metaKey: true, altKey: true, shiftKey: true }],
  ["nudgeWorkAreaFiveFramesForward", { key: "End", metaKey: true, altKey: true, shiftKey: true }],
  ["moveWorkAreaToPlayhead", { key: "x", altKey: true }],
  ["moveWorkAreaToPlayhead", { key: "≈", altKey: true }],
  ["centerWorkAreaAtPlayhead", { key: "¸", altKey: true, shiftKey: true }],
  ["moveWorkAreaEndToPlayhead", { key: "Œ", altKey: true, shiftKey: true }],
  ["copySelectedClips", { key: "c", metaKey: true }],
  ["copySelectedClips", { key: "c", ctrlKey: true }],
  ["cutSelectedClips", { key: "x", metaKey: true }],
  ["cutSelectedClips", { key: "x", ctrlKey: true }],
  ["pasteClipsAtPlayhead", { key: "v", metaKey: true }],
  ["pasteClipsAtPlayhead", { key: "v", ctrlKey: true }],
  ["copyClipAttributes", { key: "C", metaKey: true, shiftKey: true }],
  ["copyClipAttributes", { key: "C", ctrlKey: true, shiftKey: true }],
  ["pasteClipAttributes", { key: "V", metaKey: true, shiftKey: true }],
  ["pasteClipAttributes", { key: "V", ctrlKey: true, shiftKey: true }],
  ["resetClipAttributes", { key: "x", metaKey: true, altKey: true }],
  ["resetClipAttributes", { key: "≈", metaKey: true, altKey: true }],
  ["resetClipAttributes", { key: "x", ctrlKey: true, altKey: true }],
  ["resetClipTransform", { key: "X", altKey: true, shiftKey: true }],
  ["resetClipTransform", { key: "˛", altKey: true, shiftKey: true }],
  ["resetClipCrop", { key: "O", metaKey: true, shiftKey: true }],
  ["resetClipCrop", { key: "O", ctrlKey: true, shiftKey: true }],
  ["resetClipAudio", { key: "A", altKey: true, shiftKey: true }],
  ["resetClipAudio", { key: "Å", altKey: true, shiftKey: true }],
  ["resetClipEffects", { key: "E", altKey: true, shiftKey: true }],
  ["resetClipEffects", { key: "´", altKey: true, shiftKey: true }],
  ["resetClipTransition", { key: "T", altKey: true, shiftKey: true }],
  ["resetClipTransition", { key: "ˇ", altKey: true, shiftKey: true }],
  ["resetClipMasks", { key: "F", altKey: true, shiftKey: true }],
  ["resetClipMasks", { key: "Ï", altKey: true, shiftKey: true }],
  ["shuttleReverse", { key: "j" }],
  ["shuttleStop", { key: "K" }],
  ["shuttleForward", { key: "l" }],
  ["toggleWorkAreaLoop", { key: "L", shiftKey: true }],
  ["playWorkAreaOrSelection", { key: "/", code: "Slash" }],
  ["playWorkAreaOrSelection", { key: "/", code: "Digit7", shiftKey: true }],
  ["applyDefaultTransitionAll", { key: "T", shiftKey: true }],
  ["clearAllTransitions", { key: "X", metaKey: true, shiftKey: true }],
  ["clearAllTransitions", { key: "X", ctrlKey: true, shiftKey: true }],
  ["toggleSelectedClipTransition", { key: "t", metaKey: true, altKey: true }],
  ["toggleSelectedClipTransition", { key: "†", metaKey: true, altKey: true }],
  ["toggleSelectedClipTransition", { key: "t", ctrlKey: true, altKey: true }],
  ["cycleSelectedClipTransitionType", { key: "T", metaKey: true, altKey: true, shiftKey: true }],
  ["cycleSelectedClipTransitionType", { key: "ˇ", metaKey: true, altKey: true, shiftKey: true }],
  ["cycleSelectedClipTransitionType", { key: "T", ctrlKey: true, altKey: true, shiftKey: true }],
  ["cycleSelectedClipTransitionDuration", { key: "D", metaKey: true, shiftKey: true }],
  ["cycleSelectedClipTransitionDuration", { key: "D", ctrlKey: true, shiftKey: true }],
  ["toggleFreezeFrame", { key: "f" }],
  ...clipFlipShortcuts,
  ["toggleClipStabilize", { key: "U", shiftKey: true }],
  ["zoomToSelection", { key: "F", shiftKey: true }],
  ["selectClipAtPlayhead", { key: "v" }],
  ["toggleClipReverse", { key: "R", shiftKey: true }],
  ["resetClipSpeed", { key: "r", altKey: true }],
  ["resetClipSpeed", { key: "®", altKey: true }],
  ["decreaseClipSpeed", { key: "<" }],
  ["decreaseClipSpeed", { key: "<", shiftKey: true }],
  ["increaseClipSpeed", { key: ">" }],
  ["increaseClipSpeed", { key: ">", shiftKey: true }],
  ["decreaseClipSpeedFine", { key: "1", metaKey: true, altKey: true }],
  ["increaseClipSpeedFine", { key: "2", metaKey: true, altKey: true }],
  ["unmuteAllTracks", { key: "m", altKey: true }],
  ["clearAllTrackSolo", { key: "s", altKey: true }],
  ["unlockAllTracks", { key: "l", altKey: true }],
  ["showAllTracks", { key: "v", altKey: true }],
  ["enableAllClips", { key: "d", altKey: true }],
  ["enableAllClips", { key: "∂", altKey: true }],
  ["unmuteAllClips", { key: "U", metaKey: true, shiftKey: true }],
  ["unmuteAllClips", { key: "U", ctrlKey: true, shiftKey: true }],
  ["resetAllClipSpeeds", { key: "E", metaKey: true, shiftKey: true }],
  ["resetAllClipSpeeds", { key: "E", ctrlKey: true, shiftKey: true }],
  ["clearAllClipLabelColors", { key: "Y", metaKey: true, shiftKey: true }],
  ["clearAllClipLabelColors", { key: "Y", ctrlKey: true, shiftKey: true }],
  ["clearAllClipNotes", { key: "l", metaKey: true, altKey: true }],
  ["clearAllClipNotes", { key: "¬", metaKey: true, altKey: true }],
  ["clearAllClipNotes", { key: "L", ctrlKey: true, altKey: true }],
  ["clearAllClipKeyframes", { key: "k", metaKey: true, altKey: true }],
  ["clearAllClipKeyframes", { key: "˚", metaKey: true, altKey: true }],
  ["clearAllClipKeyframes", { key: "K", ctrlKey: true, altKey: true }],
  ["clearAllClipMasks", { key: "o", metaKey: true, altKey: true }],
  ["clearAllClipMasks", { key: "ø", metaKey: true, altKey: true }],
  ["clearAllClipMasks", { key: "O", ctrlKey: true, altKey: true }],
  ["clearAllClipEffects", { key: "b", metaKey: true, altKey: true }],
  ["clearAllClipEffects", { key: "∫", metaKey: true, altKey: true }],
  ["clearAllClipEffects", { key: "B", ctrlKey: true, altKey: true }],
  ["clearAllClipTransforms", { key: "g", metaKey: true, altKey: true }],
  ["clearAllClipTransforms", { key: "©", metaKey: true, altKey: true }],
  ["clearAllClipTransforms", { key: "G", ctrlKey: true, altKey: true }],
  ["clearAllClipAudioProcessing", { key: "p", metaKey: true, altKey: true }],
  ["clearAllClipAttributes", { key: "X", metaKey: true, altKey: true, shiftKey: true }],
  ["addVideoTrack", { key: "v", metaKey: true, altKey: true }],
  ["addVideoTrack", { key: "√", metaKey: true, altKey: true }],
  ["addVideoTrack", { key: "v", ctrlKey: true, altKey: true }],
  ["addAudioTrack", { key: "a", metaKey: true, altKey: true }],
  ["addAudioTrack", { key: "å", metaKey: true, altKey: true }],
  ["addAudioTrack", { key: "a", ctrlKey: true, altKey: true }],
  ["duplicateSelectedTrack", { key: "D", altKey: true, shiftKey: true }],
  ["duplicateSelectedTrack", { key: "Î", altKey: true, shiftKey: true }],
  ["deleteSelectedTrack", { key: "Backspace", altKey: true, shiftKey: true }],
  ["toggleSelectedTrackMute", { key: "M", altKey: true, shiftKey: true }],
  ["toggleSelectedTrackSolo", { key: "S", altKey: true, shiftKey: true }],
  ["panSelectedTrackLeft", { key: ",", altKey: true, shiftKey: true }],
  ["panSelectedTrackRight", { key: ".", altKey: true, shiftKey: true }],
  ["panSelectedTrackFineLeft", { key: "5", altKey: true, metaKey: true }],
  ["panSelectedTrackFineRight", { key: "6", altKey: true, metaKey: true }],
  ["resetSelectedTrackPan", { key: "0", altKey: true, shiftKey: true }],
  ["resetAllTrackPans", { key: "Y", altKey: true, shiftKey: true }],
  ["resetAllTrackVolumes", { key: "Á", metaKey: true, altKey: true, shiftKey: true }],
  ["resetAllTrackVolumes", { key: "Y", metaKey: true, altKey: true, shiftKey: true }],
  ["resetAllTrackVolumes", { key: "Y", ctrlKey: true, altKey: true, shiftKey: true }],
  ["trackVolumeUp", { key: "PageUp", altKey: true, shiftKey: true }],
  ["trackVolumeDown", { key: "PageDown", altKey: true, shiftKey: true }],
  ["trackVolumeFineUp", { key: "PageUp", altKey: true, metaKey: true }],
  ["trackVolumeFineDown", { key: "PageDown", altKey: true, metaKey: true }],
  ["trackVolumeFineUp", { key: "PageUp", altKey: true, ctrlKey: true }],
  ["trackVolumeFineDown", { key: "PageDown", altKey: true, ctrlKey: true }],
  ["resetSelectedTrackMixer", { key: "R", altKey: true, shiftKey: true }],
  ["resetSelectedTrackMixer", { key: "‰", altKey: true, shiftKey: true }],
  ["resetAllTrackMixers", { key: "®", metaKey: true, altKey: true }],
  ["resetAllTrackMixers", { key: "r", ctrlKey: true, altKey: true }],
  ["toggleSelectedTrackLock", { key: "L", altKey: true, shiftKey: true }],
  ["toggleSelectedTrackVisibility", { key: "V", altKey: true, shiftKey: true }],
  ["soloExclusiveSelectedTrack", { key: "ß", metaKey: true, altKey: true }],
  ["soloExclusiveSelectedTrack", { key: "s", ctrlKey: true, altKey: true }],
  ["toggleMuteOtherTracks", { key: "µ", metaKey: true, altKey: true }],
  ["toggleMuteOtherTracks", { key: "m", ctrlKey: true, altKey: true }],
  ["toggleHideOtherTracks", { key: "V", metaKey: true, altKey: true, shiftKey: true }],
  ["toggleHideOtherTracks", { key: "◊", metaKey: true, altKey: true, shiftKey: true }],
  ["toggleHideOtherTracks", { key: "V", ctrlKey: true, altKey: true, shiftKey: true }],
  ["toggleLockOtherTracks", { key: "H", metaKey: true, altKey: true, shiftKey: true }],
  ["toggleLockOtherTracks", { key: "Ó", metaKey: true, altKey: true, shiftKey: true }],
  ["toggleLockOtherTracks", { key: "H", ctrlKey: true, altKey: true, shiftKey: true }],
  ["captureStillFrame", { key: "S", shiftKey: true }],
  ["splitAtPlayhead", { key: "s" }],
  ["splitAllAtPlayhead", { key: "b" }],
  ["splitAllAtPlayhead", { key: "B" }],
  ["joinThroughEdit", { key: "j", metaKey: true }],
  ["joinThroughEdit", { key: "j", ctrlKey: true }],
  ["selectForwardFromPlayhead", { key: "a" }],
  ["selectForwardFromPlayhead", { key: "A" }],
  ["selectBackwardFromPlayhead", { key: "a", altKey: true }],
  ["selectBackwardFromPlayhead", { key: "å", altKey: true }],
  ["selectClipsInWorkArea", { key: "A", shiftKey: true }],
  ["selectAllClips", { key: "a", metaKey: true }],
  ["selectAllClips", { key: "a", ctrlKey: true }],
  ["selectActiveTrackClips", { key: "A", metaKey: true, shiftKey: true }],
  ["selectActiveTrackClips", { key: "A", ctrlKey: true, shiftKey: true }],
  ["invertClipSelection", { key: "I", metaKey: true, shiftKey: true }],
  ["invertClipSelection", { key: "I", ctrlKey: true, shiftKey: true }],
  ["selectSameLabelColorClips", { key: "C", altKey: true, shiftKey: true }],
  ["selectSameLabelColorClips", { key: "Ç", altKey: true, shiftKey: true }],
  ["selectSameSourceClips", { key: "S", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectSameSourceClips", { key: "S", altKey: true, shiftKey: true, metaKey: true }],
  ["selectSameSourceClips", { key: "Í", altKey: true, shiftKey: true, metaKey: true }],
  ["selectDisabledClips", { key: "D", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectDisabledClips", { key: "D", altKey: true, shiftKey: true, metaKey: true }],
  ["selectDisabledClips", { key: "Î", altKey: true, shiftKey: true, metaKey: true }],
  ["selectMutedClips", { key: "A", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectMutedClips", { key: "A", altKey: true, shiftKey: true, metaKey: true }],
  ["selectMutedClips", { key: "Å", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithTransitions", { key: "F", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectClipsWithTransitions", { key: "F", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithTransitions", { key: "Ï", altKey: true, shiftKey: true, metaKey: true }],
  ["selectSpeedModifiedClips", { key: "R", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectSpeedModifiedClips", { key: "R", altKey: true, shiftKey: true, metaKey: true }],
  ["selectSpeedModifiedClips", { key: "‰", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithKeyframes", { key: "K", altKey: true, shiftKey: true, metaKey: true }],
  ["selectCompoundClips", { key: "G", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithEffects", { key: "B", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithEffects", { key: "ı", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithEffects", { key: "B", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectClipsWithMasks", { key: "O", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithMasks", { key: "Ø", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithMasks", { key: "O", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectClipsWithAudioProcessing", { key: "P", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithAudioProcessing", { key: "∏", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithAudioProcessing", { key: "P", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectClipsWithNotes", { key: "L", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithNotes", { key: "Ò", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithNotes", { key: "L", altKey: true, shiftKey: true, ctrlKey: true }],
  ["clearSelectedClipNotes", { key: "L", shiftKey: true, metaKey: true }],
  ["clearSelectedClipNotes", { key: "L", shiftKey: true, ctrlKey: true }],
  ["clearSelectedClipKeyframes", { key: "J", shiftKey: true, metaKey: true }],
  ["clearSelectedClipKeyframes", { key: "J", shiftKey: true, ctrlKey: true }],
  ["selectClipsWithTransform", { key: "J", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithTransform", { key: "Ô", altKey: true, shiftKey: true, metaKey: true }],
  ["selectClipsWithTransform", { key: "J", altKey: true, shiftKey: true, ctrlKey: true }],
  ["selectLabeledClips", { key: "C", altKey: true, shiftKey: true, metaKey: true }],
  ["selectLabeledClips", { key: "Ç", altKey: true, shiftKey: true, metaKey: true }],
  ["selectLabeledClips", { key: "C", altKey: true, shiftKey: true, ctrlKey: true }],
  ["rippleTrimStart", { key: "q" }],
  ["rippleTrimStart", { key: "Q" }],
  ["rippleTrimEnd", { key: "w" }],
  ["rippleTrimEnd", { key: "W" }],
  ["trimStartToPlayhead", { key: "q", altKey: true }],
  ["trimStartToPlayhead", { key: "œ", altKey: true }],
  ["trimEndToPlayhead", { key: "w", altKey: true }],
  ["trimEndToPlayhead", { key: "∑", altKey: true }],
  ["extendClipStartToPlayhead", { key: "Q", shiftKey: true }],
  ["extendClipEndToPlayhead", { key: "W", shiftKey: true }],
  ["toggleClipDisabled", { key: "d" }],
  ["toggleClipDisabled", { key: "D" }],
  ["toggleClipAudioFade", { key: "D", shiftKey: true }],
  ["cycleSelectedClipAudioFadeDuration", { key: "F", metaKey: true, shiftKey: true }],
  ["cycleSelectedClipAudioFadeDuration", { key: "F", ctrlKey: true, shiftKey: true }],
  ["toggleClipAutoDuck", { key: "∫", altKey: true }],
  ["toggleClipAutoDuck", { key: "b", altKey: true }],
  ["cycleSelectedClipAutoDuckAmount", { key: "B", metaKey: true, shiftKey: true }],
  ["cycleSelectedClipAutoDuckAmount", { key: "B", ctrlKey: true, shiftKey: true }],
  ["cycleSelectedClipBlendMode", { key: "ı", altKey: true, shiftKey: true }],
  ["cycleSelectedClipBlendMode", { key: "B", altKey: true, shiftKey: true }],
  ["toggleSelectedClipChromaKey", { key: "ø", altKey: true }],
  ["toggleSelectedClipChromaKey", { key: "o", altKey: true }],
  ["cycleSelectedClipChromaKeyColor", { key: "Ø", altKey: true, shiftKey: true }],
  ["cycleSelectedClipChromaKeyColor", { key: "O", altKey: true, shiftKey: true }],
  ["cycleSelectedClipBlur", { key: "∆", altKey: true }],
  ["cycleSelectedClipBlur", { key: "j", altKey: true }],
  ["cycleSelectedClipBlurIntensity", { key: "Ô", altKey: true, shiftKey: true }],
  ["cycleSelectedClipBlurIntensity", { key: "J", altKey: true, shiftKey: true }],
  ["toggleSelectedClipBlurTarget", { key: "∆", metaKey: true, altKey: true }],
  ["toggleSelectedClipBlurTarget", { key: "j", metaKey: true, altKey: true }],
  ["toggleSelectedClipBlurTarget", { key: "j", ctrlKey: true, altKey: true }],
  ["cycleSelectedClipNoiseReduction", { key: "π", altKey: true }],
  ["cycleSelectedClipNoiseReduction", { key: "p", altKey: true }],
  ["cycleSelectedClipAudioFinishingPreset", { key: "∏", altKey: true, shiftKey: true }],
  ["duplicateSelected", { key: "d", metaKey: true }],
  ["duplicateSelected", { key: "d", ctrlKey: true }],
  ["nestSelectedClips", { key: "©", altKey: true }],
  ["unnestSelectedClip", { key: "˝", altKey: true, shiftKey: true }],
  ["addMarker", { key: "M" }],
  ["deleteMarkerAtPlayhead", { key: "M", metaKey: true, shiftKey: true }],
  ["deleteMarkerAtPlayhead", { key: "M", ctrlKey: true, shiftKey: true }],
  ["deleteMarkersInWorkArea", { key: "Â", metaKey: true, altKey: true, shiftKey: true }],
  ["deleteMarkersInWorkArea", { key: "M", metaKey: true, altKey: true, shiftKey: true }],
  ["deleteMarkersInWorkArea", { key: "M", ctrlKey: true, altKey: true, shiftKey: true }],
  ["deleteMarkersOutsideWorkArea", { key: "Backspace", metaKey: true, altKey: true, shiftKey: true }],
  ["deleteMarkersOutsideWorkArea", { key: "Backspace", ctrlKey: true, altKey: true, shiftKey: true }],
  ["addMarkersAtSelectedClips", { key: "K", metaKey: true, shiftKey: true }],
  ["addMarkersAtSelectedClips", { key: "K", ctrlKey: true, shiftKey: true }],
  ["addMarkersAtWorkArea", { key: "0", code: "Digit0", metaKey: true, altKey: true, shiftKey: true }],
  ["addMarkersAtWorkArea", { key: "‚", code: "Digit0", metaKey: true, altKey: true, shiftKey: true }],
  ["addMarkersAtWorkArea", { key: "0", code: "Digit0", ctrlKey: true, altKey: true, shiftKey: true }],
  ["clearAllMarkers", { key: "G", metaKey: true, shiftKey: true }],
  ["clearAllMarkers", { key: "G", ctrlKey: true, shiftKey: true }],
  ["cycleMarkerColorAtPlayhead", { key: "h", altKey: true }],
  ["cycleMarkerColorAtPlayhead", { key: "˙", altKey: true }],
  ["nudgeMarkerFrameBackward", { key: "ArrowLeft", metaKey: true, altKey: true }],
  ["nudgeMarkerFrameBackward", { key: "ArrowLeft", ctrlKey: true, altKey: true }],
  ["nudgeMarkerFrameForward", { key: "ArrowRight", metaKey: true, altKey: true }],
  ["nudgeMarkerFrameForward", { key: "ArrowRight", ctrlKey: true, altKey: true }],
  ["nudgeMarkerCoarseBackward", { key: "ArrowLeft", metaKey: true, altKey: true, shiftKey: true }],
  ["nudgeMarkerCoarseBackward", { key: "ArrowLeft", ctrlKey: true, altKey: true, shiftKey: true }],
  ["nudgeMarkerCoarseForward", { key: "ArrowRight", metaKey: true, altKey: true, shiftKey: true }],
  ["nudgeMarkerCoarseForward", { key: "ArrowRight", ctrlKey: true, altKey: true, shiftKey: true }],
  ["addAdjustmentLayer", { key: "y" }],
  ["addAdjustmentLayer", { key: "Y" }],
  ["toggleTransformKeyframeAtPlayhead", { key: "k", altKey: true }],
  ["toggleTransformKeyframeAtPlayhead", { key: "˚", altKey: true }],
  ["toggleVolumeKeyframeAtPlayhead", { key: "K", altKey: true, shiftKey: true }],
  ["toggleVolumeKeyframeAtPlayhead", { key: "\uF8FF", altKey: true, shiftKey: true }],
  ["toggleClipMute", { key: "M", shiftKey: true }],
  ["nudgeClipVolumeUp", { key: "≠", altKey: true }],
  ["nudgeClipVolumeDown", { key: "–", altKey: true }],
  ["nudgeClipVolumeCoarseUp", { key: "±", altKey: true, shiftKey: true }],
  ["nudgeClipVolumeCoarseDown", { key: "—", altKey: true, shiftKey: true }],
  ["nudgeClipVolumeMicroDown", { key: "7", metaKey: true, altKey: true }],
  ["nudgeClipVolumeMicroDown", { key: "¶", metaKey: true, altKey: true }],
  ["nudgeClipVolumeMicroDown", { key: "7", ctrlKey: true, altKey: true }],
  ["nudgeClipVolumeMicroUp", { key: "8", metaKey: true, altKey: true }],
  ["nudgeClipVolumeMicroUp", { key: "•", metaKey: true, altKey: true }],
  ["nudgeClipVolumeMicroUp", { key: "8", ctrlKey: true, altKey: true }],
  ["deleteSelected", { key: "Backspace" }],
  ["deleteSelected", { key: "Delete" }],
  ["rippleDeleteSelected", { key: "Backspace", shiftKey: true }],
  ["rippleDeleteSelected", { key: "Delete", shiftKey: true }],
  ["closeAllGaps", { key: "Backspace", altKey: true }],
  ["closeAllGaps", { key: "Delete", altKey: true }],
  ["closeGapAtPlayhead", { key: ";", metaKey: true }],
  ["closeGapAtPlayhead", { key: ";", ctrlKey: true }],
  ["closeSelectedTrackGaps", { key: ";", metaKey: true, altKey: true }],
  ["closeSelectedTrackGaps", { key: "…", metaKey: true, altKey: true }],
  ["closeSelectedTrackGaps", { key: ";", ctrlKey: true, altKey: true }],
  ["closeGapsInWorkArea", { key: "'", metaKey: true, altKey: true }],
  ["closeGapsInWorkArea", { key: "æ", metaKey: true, altKey: true }],
  ["closeGapsInWorkArea", { key: "'", ctrlKey: true, altKey: true }],
  ["closeGapsInWorkArea", { key: "'", code: "Digit7", ctrlKey: true, altKey: true, shiftKey: true }],
  ["cleanEmptyTracks", { key: "Backspace", metaKey: true, altKey: true }],
  ["cleanEmptyTracks", { key: "Backspace", ctrlKey: true, altKey: true }],
  ["liftWorkArea", { key: ";" }],
  ["liftWorkArea", { key: ";", shiftKey: true }],
  ["extractWorkArea", { key: "'" }],
  ["extractWorkArea", { key: "'", shiftKey: true }],
  ["stepBackward", { key: "ArrowLeft" }],
  ["stepForward", { key: "ArrowRight" }],
  ["stepFrameBackward", { key: "ArrowLeft", shiftKey: true }],
  ["stepFrameForward", { key: "ArrowRight", shiftKey: true }],
  ...pageSeekShortcuts.map(([id, chord]) => [id, chord] as const),
  ["moveClipTrackUp", { key: "ArrowUp", altKey: true }],
  ["moveClipTrackDown", { key: "ArrowDown", altKey: true }],
  ["moveClipToTopTrack", { key: "ArrowUp", metaKey: true, altKey: true, shiftKey: true }],
  ["moveClipToTopTrack", { key: "ArrowUp", ctrlKey: true, altKey: true, shiftKey: true }],
  ["moveClipToBottomTrack", { key: "ArrowDown", metaKey: true, altKey: true, shiftKey: true }],
  ["moveClipToBottomTrack", { key: "ArrowDown", ctrlKey: true, altKey: true, shiftKey: true }],
  ["moveSelectedTrackUp", { key: "ArrowUp", metaKey: true, altKey: true }],
  ["moveSelectedTrackUp", { key: "ArrowUp", ctrlKey: true, altKey: true }],
  ["moveSelectedTrackDown", { key: "ArrowDown", metaKey: true, altKey: true }],
  ["moveSelectedTrackDown", { key: "ArrowDown", ctrlKey: true, altKey: true }],
  ["moveSelectedTrackToTop", { key: "PageUp", metaKey: true, altKey: true, shiftKey: true }],
  ["moveSelectedTrackToTop", { key: "PageUp", ctrlKey: true, altKey: true, shiftKey: true }],
  ["moveSelectedTrackToBottom", { key: "PageDown", metaKey: true, altKey: true, shiftKey: true }],
  ["moveSelectedTrackToBottom", { key: "PageDown", ctrlKey: true, altKey: true, shiftKey: true }],
  ["swapClipPrev", { key: ",", altKey: true }],
  ["swapClipNext", { key: ".", altKey: true }],
  ["alignClipStartToPlayhead", { key: "[" }],
  ["alignClipEndToPlayhead", { key: "]" }],
  ["alignClipMidpointToPlayhead", { key: "H", altKey: true, shiftKey: true }],
  ["slipClipFrameBackward", { key: "[", altKey: true }],
  ["slipClipFrameForward", { key: "]", altKey: true }],
  ["slipClipCoarseBackward", { key: "[", altKey: true, shiftKey: true }],
  ["slipClipCoarseForward", { key: "]", altKey: true, shiftKey: true }],
  ["slideClipFrameBackward", { key: "[", metaKey: true, altKey: true }],
  ["slideClipFrameForward", { key: "]", metaKey: true, altKey: true }],
  ["slideClipCoarseBackward", { key: "[", metaKey: true, altKey: true, shiftKey: true }],
  ["slideClipCoarseForward", { key: "]", metaKey: true, altKey: true, shiftKey: true }],
  ["rollEditFrameBackward", { key: ",", metaKey: true, altKey: true }],
  ["rollEditFrameForward", { key: ".", metaKey: true, altKey: true }],
  ["rollEditCoarseBackward", { key: ",", metaKey: true, altKey: true, shiftKey: true }],
  ["rollEditCoarseForward", { key: ".", metaKey: true, altKey: true, shiftKey: true }],
  ["nudgeClipFrameBackward", { key: "ArrowLeft", altKey: true }],
  ["nudgeClipFrameForward", { key: "ArrowRight", altKey: true }],
  ["nudgeClipCoarseBackward", { key: "ArrowLeft", altKey: true, shiftKey: true }],
  ["nudgeClipCoarseForward", { key: "ArrowRight", altKey: true, shiftKey: true }],
  ["jumpPrevEditPoint", { key: "ArrowUp" }],
  ["jumpNextEditPoint", { key: "ArrowDown" }],
  ["jumpPrevGap", { key: ";", altKey: true }],
  ["jumpPrevGap", { key: "…", altKey: true }],
  ["jumpNextGap", { key: "'", altKey: true }],
  ["jumpNextGap", { key: "æ", altKey: true }],
  ["jumpPrevMarker", { key: "ArrowUp", shiftKey: true }],
  ["jumpNextMarker", { key: "ArrowDown", shiftKey: true }],
  ["jumpPrevKeyframe", { key: "ArrowUp", shiftKey: true, altKey: true }],
  ["jumpNextKeyframe", { key: "ArrowDown", shiftKey: true, altKey: true }],
  ["jumpTimelineStart", { key: "Home" }],
  ["jumpTimelineEnd", { key: "End" }],
  ["openTimelineIndex", { key: "k", metaKey: true }],
  ["openTimelineIndex", { key: "K", ctrlKey: true }],
  ["openExport", { key: "e", metaKey: true }],
  ["openExport", { key: "e", ctrlKey: true }],
  ["zoomTimelineIn", { key: "=" }],
  ["zoomTimelineIn", { key: "+" }],
  ["zoomTimelineIn", { key: "+", shiftKey: true }],
  ["zoomTimelineOut", { key: "-" }],
  ["resetTimelineZoom", { key: "0" }],
  ["centerPlayhead", { key: "c" }],
  ["centerPlayhead", { key: "C" }],
  ["selectPrevClip", { key: "," }],
  ["selectNextClip", { key: "." }],
  ["selectFirstClip", { key: "Home", altKey: true }],
  ["selectLastClip", { key: "End", altKey: true }],
  ["selectPrevTrack", { key: "PageUp", altKey: true }],
  ["selectNextTrack", { key: "PageDown", altKey: true }],
  ["selectFirstTrack", { key: "3", metaKey: true, altKey: true }],
  ["selectLastTrack", { key: "4", metaKey: true, altKey: true }],
  ["fitTimelineZoom", { key: "Z", shiftKey: true }],
  ["zoomToWorkArea", { key: "z", altKey: true }],
  ["toggleSnap", { key: "n" }],
  ["dismissOrDeselect", { key: "Escape" }],
  ["toggleShortcutsHelp", { key: "?" }],
  ["toggleShortcutsHelp", { key: "?", shiftKey: true }],
] as const;

describe("extended editor shortcuts", () => {
  it.each([
    ["Win32", "\\", "Backslash"],
    ["Linux", "\\", "Backslash"],
    ["MacIntel", "«", "Backslash"],
    ["Win32", "¥", "IntlYen"],
    ["MacIntel", "¥", "IntlRo"],
  ])("cycles the project filter once per press on %s with %s (%s)", (platform, key, code) => {
    const { actions, press, release } = setup({ platform });
    const cycleProjectFilter = vi.fn();
    const cycleColorCompare = vi.fn();
    Object.assign(actions, { cycleProjectFilter, cycleColorCompare });
    const chord = { key, code, altKey: true };
    const repeat = { ...chord, repeat: true };

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    release(key, code);
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(cycleProjectFilter).toHaveBeenCalledOnce();
    expect(cycleColorCompare).not.toHaveBeenCalled();
  });

  it.each([
    ["Win32", "\\", "Backslash"],
    ["Linux", "\\", "Backslash"],
    ["MacIntel", "\\", "Backslash"],
    ["MacIntel", "«", "Backslash"],
    ["Win32", "¥", "IntlYen"],
    ["Win32", "¥", "IntlRo"],
    ["Linux", "¥", "IntlYen"],
    ["Linux", "¥", "IntlRo"],
    ["MacIntel", "¥", "IntlYen"],
    ["MacIntel", "¥", "IntlRo"],
  ])("distinguishes reset, preset cycling and compare on %s with %s (%s)", (platform, key, code) => {
    const { actions, press, release } = setup({ platform });
    const resetProjectLook = vi.fn();
    const cycleProjectFilter = vi.fn();
    const cycleColorCompare = vi.fn();
    Object.assign(actions, { resetProjectLook, cycleProjectFilter, cycleColorCompare });
    const isApple = platform === "MacIntel";
    const altChord = { key, code, altKey: true };
    const resetChord = { ...altChord, metaKey: isApple, ctrlKey: !isApple };

    expect(press(resetChord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...resetChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release(key, code);
    expect(press({ ...resetChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(resetProjectLook).toHaveBeenCalledOnce();
    expect(cycleProjectFilter).not.toHaveBeenCalled();
    expect(cycleColorCompare).not.toHaveBeenCalled();

    expect(press(altChord).preventDefault).toHaveBeenCalledOnce();
    release(key, code);
    expect(press({ key: key === "«" ? "\\" : key, code }).preventDefault).toHaveBeenCalledOnce();
    expect(resetProjectLook).toHaveBeenCalledOnce();
    expect(cycleProjectFilter).toHaveBeenCalledOnce();
    expect(cycleColorCompare).toHaveBeenCalledOnce();
  });

  it("leaves Option+Y and Cmd+Option+Y unhandled", () => {
    const { actions, press } = setup({ platform: "MacIntel" });
    const resetProjectLook = vi.fn();
    const cycleProjectFilter = vi.fn();
    const cycleColorCompare = vi.fn();
    Object.assign(actions, { resetProjectLook, cycleProjectFilter, cycleColorCompare });

    for (const metaKey of [false, true]) {
      expect(press({ key: "¥", code: "KeyY", altKey: true, metaKey }).preventDefault).not.toHaveBeenCalled();
    }
    expect(resetProjectLook).not.toHaveBeenCalled();
    expect(cycleProjectFilter).not.toHaveBeenCalled();
    expect(cycleColorCompare).not.toHaveBeenCalled();
  });

  it("lists the project filter and reset shortcuts in order in navigation on both platforms", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    const items = navigation?.items ?? [];
    const filterIndex = items.findIndex(item => item.id === "cycleProjectFilter");
    expect(filterIndex).toBeGreaterThanOrEqual(0);
    expect(items.slice(filterIndex, filterIndex + 2)).toMatchObject([
      { id: "cycleProjectFilter", label: "フィルタープリセットを切替", keysApple: ["⌥\\"], keysOther: ["Alt+\\"] },
      { id: "resetProjectLook", label: "フィルター・カラー調整をリセット", keysApple: ["⌘⌥\\"], keysOther: ["Ctrl+Alt+\\"], shift: false },
    ]);
  });

  it.each([
    ["MacIntel", "metaKey", "÷"],
    ["Win32", "ctrlKey", "/"],
    ["Linux", "ctrlKey", "/"],
  ] as const)(
    "keeps slash playback, midpoint seeking, and shortcut help distinct on %s", (platform, modifier, altSlash) => {
      const { press, actions } = setup({ platform });
      const playWorkAreaOrSelection = vi.fn();
      const jumpSelectedClipMidpoint = vi.fn();
      const toggleShortcutsHelp = vi.fn();
      Object.assign(actions, { playWorkAreaOrSelection, jumpSelectedClipMidpoint, toggleShortcutsHelp });

      expect(press({ key: altSlash, code: "Slash", altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "/", code: "Digit7", shiftKey: true, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(jumpSelectedClipMidpoint).toHaveBeenCalledTimes(2);
      expect(playWorkAreaOrSelection).not.toHaveBeenCalled();

      expect(press({ key: "/", code: "Slash" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "/", code: "Digit7", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(toggleShortcutsHelp).not.toHaveBeenCalled();
      expect(press({ key: "?", code: "Slash", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      for (const shiftKey of [false, true]) {
        expect(press({ key: "/", shiftKey, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
      }
      expect(jumpSelectedClipMidpoint).toHaveBeenCalledTimes(2);
      expect(playWorkAreaOrSelection).toHaveBeenCalledTimes(2);
      expect(toggleShortcutsHelp).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["MacIntel", { key: "÷", metaKey: true }, "÷"],
    ["Win32", { key: "/", ctrlKey: true }, "/"],
    ["Linux", { key: "/", ctrlKey: true }, "/"],
  ] as const)("dispatches the mark-between-markers chord separately on %s", (platform, chord, altSlash) => {
    const { press, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      markBetweenMarkers: () => run("markBetweenMarkers"),
      jumpSelectedClipMidpoint: () => run("jumpSelectedClipMidpoint"),
      playWorkAreaOrSelection: () => run("playWorkAreaOrSelection"),
      toggleShortcutsHelp: () => run("toggleShortcutsHelp"),
    });
    expect(press({ ...chord, code: "Slash", altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: altSlash, code: "Slash", altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "/", code: "Slash" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "?", code: "Slash", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual([
      ["markBetweenMarkers"], ["jumpSelectedClipMidpoint"], ["playWorkAreaOrSelection"], ["toggleShortcutsHelp"],
    ]);
  });

  it("clears midpoint key ownership when Option is released before ÷ on macOS", () => {
    const { actions, press, release } = setup({ platform: "MacIntel" });
    const jumpSelectedClipMidpoint = vi.fn();
    Object.assign(actions, { jumpSelectedClipMidpoint });
    const chord = { key: "÷", code: "Slash", altKey: true };

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release("÷", "Slash").preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(jumpSelectedClipMidpoint).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
  ] as const)("lets the browser copy selected text on %s", (platform, modifier) => {
    let selectedText = "selected text";
    const { press, actions } = setup({ platform, getSelection: () => ({ toString: () => selectedText }) });
    const copySelectedClips = vi.fn();
    const copyClipAttributes = vi.fn();
    Object.assign(actions, { copySelectedClips, copyClipAttributes });

    const chord = { key: "c", [modifier]: true };
    expect(press(chord).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(copySelectedClips).not.toHaveBeenCalled();
    expect(press({ ...chord, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(copyClipAttributes).toHaveBeenCalledOnce();

    selectedText = "";
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(copySelectedClips).toHaveBeenCalledOnce();
  });

  it.each([
    ["Home", "selectFirstClip", "先頭のクリップを選択"],
    ["End", "selectLastClip", "末尾のクリップを選択"],
  ] as const)("lists the modified %s chord in navigation", (key, id, label) => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [`⌥${key}`], keysOther: [`Alt+${key}`], modifier: false, shift: false, alt: true,
    });
  });

  it("lists Zoom to Work Area in navigation on both platforms", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === "zoomToWorkArea")).toMatchObject({
      label: "イン／アウト範囲にズームフィット", keysApple: ["⌥Z"], keysOther: ["Alt+Z"],
    });
  });

  it.each([
    ["MacIntel", "Ω", "¸", cmdZ],
    ["MacIntel", "z", "Z", cmdZ],
    ["Win32", "z", "Z", ctrlZ],
  ] as const)("dispatches the five Z shortcuts distinctly on %s (Alt: %s, Alt+Shift: %s)", (platform, key, shiftedKey, undoChord) => {
    const { actions, press, release } = setup({ platform });
    const handlers = {
      undo: actions.undo, redo: actions.redo, fitTimelineZoom: vi.fn(), zoomToWorkArea: vi.fn(),
      centerWorkAreaAtPlayhead: vi.fn(),
    };
    Object.assign(actions, handlers);
    const chords = [
      ["centerWorkAreaAtPlayhead", { key: shiftedKey, altKey: true, shiftKey: true }],
      ["zoomToWorkArea", { key, altKey: true }],
      ["undo", undoChord],
      ["redo", { ...undoChord, key: "Z", shiftKey: true }],
      ["fitTimelineZoom", { key: "Z", shiftKey: true }],
    ] as const;

    for (const [id, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      const repeat = { ...chord, repeat: true };
      expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
      expect(release(chord.key).preventDefault).not.toHaveBeenCalled();
      expect(press(repeat).preventDefault).not.toHaveBeenCalled();
      for (const [name, handler] of Object.entries(handlers)) {
        expect(handler).toHaveBeenCalledTimes(name === id ? 1 : 0);
        handler.mockClear();
      }
    }
  });

  it.each(["MacIntel", "Win32"])("keeps clip boundary selection and timeline jumps distinct on %s", (platform) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      jumpTimelineStart: () => run("start"),
      jumpTimelineEnd: () => run("end"),
      selectFirstClip: () => run("first"),
      selectLastClip: () => run("last"),
    });

    for (const key of ["Home", "End"]) {
      expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key, altKey: true, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
    }
    expect(run.mock.calls.flat()).toEqual(["start", "first", "end", "last"]);
  });

  it("lists Escape as Esc on both platforms", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === "dismissOrDeselect")).toMatchObject({
      label: "全画面・パネルを閉じる／選択解除", keysApple: ["Esc"], keysOther: ["Esc"],
    });
  });

  it.each(["MacIntel", "Win32"])("runs Escape once per press and ignores modifiers on %s", (platform) => {
    const { press, release, actions } = setup({ platform });
    const dismissOrDeselect = vi.fn();
    Object.assign(actions, { dismissOrDeselect });
    const chord = { key: "Escape" };

    for (const modifier of ["metaKey", "ctrlKey", "altKey", "shiftKey"]) {
      expect(press({ ...chord, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(dismissOrDeselect).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(dismissOrDeselect).toHaveBeenCalledOnce();
    release(chord.key);
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(dismissOrDeselect).toHaveBeenCalledTimes(2);
  });

  it("leaves Escape unhandled while a dialog is visible", () => {
    const { press, actions, dialogs } = setup();
    const dismissOrDeselect = vi.fn();
    Object.assign(actions, { dismissOrDeselect });
    dialogs.push({ getClientRects: () => [{}], visibility: "visible" });

    expect(press({ key: "Escape" }).preventDefault).not.toHaveBeenCalled();
    expect(dismissOrDeselect).not.toHaveBeenCalled();
  });

  it("leaves Escape unhandled when dismissOrDeselect is undefined", () => {
    const { press } = setup();
    expect(press({ key: "Escape" }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: "Escape", repeat: true }).preventDefault).not.toHaveBeenCalled();
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
  ])("requires the platform modifier alone to open export on %s", (platform, modifier) => {
    const { press, actions } = setup({ platform });
    const openExport = vi.fn();
    Object.assign(actions, { openExport });
    const chord = { key: "e", [modifier]: true };

    expect(press({ key: "e" }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, key: "E", shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, altKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(openExport).not.toHaveBeenCalled();

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(openExport).toHaveBeenCalledOnce();
  });

  it("lists the platform-specific export shortcut in navigation", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === "openExport")).toMatchObject({
      label: "書き出し画面を開く", keysApple: ["⌘E"], keysOther: ["Ctrl+E"],
    });
  });

  it.each([
    ["MacIntel", "≠", "–", "±", "—"],
    ["Win32", "=", "-", "+", "_"],
    ["Linux", "=", "-", "+", "_"],
  ])("keeps clip volume and timeline zoom shortcuts distinct on %s", (platform, up, down, coarseUp, coarseDown) => {
    const { press, actions, release } = setup({ platform });
    const handlers = {
      nudgeClipVolumeUp: vi.fn(), nudgeClipVolumeDown: vi.fn(),
      nudgeClipVolumeCoarseUp: vi.fn(), nudgeClipVolumeCoarseDown: vi.fn(),
      zoomTimelineIn: vi.fn(), zoomTimelineOut: vi.fn(),
    };
    Object.assign(actions, handlers);
    const chords = [
      ["nudgeClipVolumeUp", { key: up, altKey: true }],
      ["nudgeClipVolumeDown", { key: down, altKey: true }],
      ["nudgeClipVolumeCoarseUp", { key: coarseUp, altKey: true, shiftKey: true }],
      ["nudgeClipVolumeCoarseDown", { key: coarseDown, altKey: true, shiftKey: true }],
      ["zoomTimelineIn", { key: "=" }],
      ["zoomTimelineIn", { key: "+", shiftKey: true }],
      ["zoomTimelineOut", { key: "-" }],
    ] as const;

    for (const [id, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      const repeat = { ...chord, repeat: true };
      expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
      expect(press(repeat).preventDefault).not.toHaveBeenCalled();
      for (const [name, handler] of Object.entries(handlers)) {
        expect(handler).toHaveBeenCalledTimes(name === id ? 1 : 0);
        handler.mockClear();
      }
    }
  });

  it.each(microClipVolumeShortcuts)("keeps Apple %s repeat ownership until Option symbol keyup and preserves Alt-only labels", (id, labelId, digit, symbol) => {
    const { press, release, actions } = setup();
    const adjustVolume = vi.fn();
    const setLabel = vi.fn();
    Object.assign(actions, { [id]: adjustVolume, [labelId]: setLabel });

    const chord = { key: digit, altKey: true, metaKey: true };
    const repeat = { ...chord, key: symbol, repeat: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    expect(release(symbol).preventDefault).not.toHaveBeenCalled();
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(setLabel).not.toHaveBeenCalled();
    expect(press({ key: symbol, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(setLabel).toHaveBeenCalledOnce();
    expect(adjustVolume).toHaveBeenCalledOnce();
  });

  describe.each(["Win32", "Linux"])("micro clip volume shortcuts on %s", platform => {
    it.each(microClipVolumeShortcuts)("dispatches %s separately from %s", (id, labelId, key) => {
      const { press, actions } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, { [id]: () => run(id), [labelId]: () => run(labelId) });

      expect(press({ key, altKey: true, ctrlKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([[id]]);
      expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([[id], [labelId]]);
    });
  });

  it.each(["Win32", "Linux x86_64"])("decreases clip volume for JIS Alt+Shift+Minus on %s", platform => {
    const { press, release, actions } = setup({ platform });
    const nudgeClipVolumeCoarseDown = vi.fn();
    const nudgeClipVolumeCoarseUp = vi.fn();
    Object.assign(actions, { nudgeClipVolumeCoarseDown, nudgeClipVolumeCoarseUp });

    const chord = { key: "=", code: "Minus", altKey: true, shiftKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release("=", "Minus");
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(nudgeClipVolumeCoarseDown).toHaveBeenCalledOnce();
    expect(nudgeClipVolumeCoarseUp).not.toHaveBeenCalled();

    expect(press({ ...chord, code: "Equal" }).preventDefault).toHaveBeenCalledOnce();
    expect(nudgeClipVolumeCoarseUp).toHaveBeenCalledOnce();
  });

  it("disambiguates the Windows minus key only for Alt volume shortcuts", () => {
    const { press, actions } = setup({ platform: "Win32" });
    const nudgeClipVolumeDown = vi.fn();
    const zoomTimelineIn = vi.fn();
    Object.assign(actions, { nudgeClipVolumeDown, zoomTimelineIn });

    const chord = { key: "=", code: "Minus" };
    expect(press({ ...chord, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(nudgeClipVolumeDown).toHaveBeenCalledOnce();
    expect(zoomTimelineIn).toHaveBeenCalledOnce();
  });

  it.each(clipLabelShortcuts)("dispatches %s on macOS and Win32 with Alt only", (id, digit, appleKey) => {
    for (const platform of ["MacIntel", "Win32"]) {
      const { press, actions } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, { [id]: run });
      const key = platform === "MacIntel" ? appleKey : digit;

      expect(press({ key: digit }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: digit, metaKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key, altKey: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: "x", code: `Digit${digit}`, altKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it.each(clipLabelShortcuts)("lists %s in editing shortcuts with the palette label", (id, digit) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const label = digit === "0" ? "選択クリップの色ラベルを解除"
      : `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[Number(digit) - 1].label}`;
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [`⌥${digit}`], keysOther: [`Alt+${digit}`], modifier: false, shift: false, alt: true,
    });
  });

  it("lists the same color label selection shortcut on both platforms", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "selectSameLabelColorClips")).toMatchObject({
      label: "同じ色ラベルのクリップを一括選択", keysApple: ["⌥⇧C"], keysOther: ["Alt+Shift+C"],
    });
  });

  it.each([
    ["MacIntel", "metaKey", "C"],
    ["MacIntel", "metaKey", "Ç"],
    ["Win32", "ctrlKey", "C"],
  ] as const)("keeps the two color label selection shortcuts and other C actions distinct on %s (%s, %s)",
    (platform, modifier, key) => {
      const { press, release, actions } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, {
        centerPlayhead: () => run("center"),
        toggleFilterPanel: () => run("filter"),
        copyClipAttributes: () => run("copy"),
        selectSameLabelColorClips: () => run("select"),
        selectLabeledClips: () => run("selectLabeled"),
      });

      expect(press({ key: "c" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "C", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "C", [modifier]: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      release("C");

      const chord = { key, altKey: true, shiftKey: true };
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      expect(release(key).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      const labeledChord = { ...chord, [modifier]: true };
      expect(press(labeledChord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...labeledChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([["center"], ["filter"], ["copy"], ["select"], ["selectLabeled"]]);
    },
  );

  it.each([
    ["MacIntel", "metaKey", "ctrlKey", "√"],
    ["Win32", "ctrlKey", "metaKey", "v"],
  ] as const)("keeps attribute copy and paste distinct from C, V and Alt+V on %s",
    (platform, modifier, otherModifier, altV) => {
      const { press, actions } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, {
        copyClipAttributes: () => run("copy"),
        pasteClipAttributes: () => run("paste"),
        centerPlayhead: () => run("center"),
        selectClipAtPlayhead: () => run("select"),
        showAllTracks: () => run("show"),
      });

      for (const key of ["C", "V"]) {
        expect(press({ key, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
        expect(press({ key, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
        expect(press({ key, [otherModifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
        expect(press({ key, [modifier]: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      }
      expect(press({ key: "c" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "v" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: altV, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([["copy"], ["paste"], ["center"], ["select"], ["show"]]);
    },
  );

  it("keeps V and Shift+F distinct from Alt+V and F", () => {
    const { press, actions } = setup();
    const calls: string[] = [];
    Object.assign(actions, {
      selectClipAtPlayhead: () => calls.push("select"),
      showAllTracks: () => calls.push("show"),
      zoomToSelection: () => calls.push("zoom"),
      toggleFreezeFrame: () => calls.push("freeze"),
    });
    press({ key: "v" });
    press({ key: "v", altKey: true });
    press({ key: "F", shiftKey: true });
    press({ key: "f" });
    expect(calls).toEqual(["select", "show", "zoom", "freeze"]);
  });

  it.each([["MacIntel", "®"], ["Win32", "r"]])("dispatches clip speed shortcuts on %s", (platform, altKeyValue) => {
    const { press, actions } = setup({ platform });
    const toggleClipReverse = vi.fn();
    const resetClipSpeed = vi.fn();
    Object.assign(actions, { toggleClipReverse, resetClipSpeed });

    expect(press({ key: "R", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(toggleClipReverse).toHaveBeenCalledOnce();
    expect(resetClipSpeed).not.toHaveBeenCalled();

    expect(press({ key: altKeyValue, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(resetClipSpeed).toHaveBeenCalledOnce();

    if (platform === "Win32") {
      expect(press({ key: "®", code: "KeyR", altKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(resetClipSpeed).toHaveBeenCalledOnce();
    }
    expect(toggleClipReverse).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", { metaKey: true }],
    ["Win32", { ctrlKey: true }],
  ] as const)("keeps clip speed, clip selection and roll edit shortcuts distinct on %s", (platform, modifier) => {
    const { press, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      decreaseClipSpeed: () => run("decrease"),
      increaseClipSpeed: () => run("increase"),
      selectPrevClip: () => run("previous"),
      selectNextClip: () => run("next"),
      rollEditCoarseBackward: () => run("roll backward"),
      rollEditCoarseForward: () => run("roll forward"),
    });

    for (const event of [
      { key: "<" }, { key: "<", shiftKey: true },
      { key: ">" }, { key: ">", shiftKey: true },
      { key: "," }, { key: "." },
      { key: "<", ...modifier, altKey: true, shiftKey: true },
      { key: ">", ...modifier, altKey: true, shiftKey: true },
    ]) {
      expect(press(event).preventDefault).toHaveBeenCalledOnce();
    }
    expect(run.mock.calls.flat()).toEqual([
      "decrease", "decrease", "increase", "increase", "previous", "next", "roll backward", "roll forward",
    ]);
  });

  it.each([
    ["I", "markIn", "jumpWorkAreaIn"],
    ["O", "markOut", "jumpWorkAreaOut"],
  ] as const)("keeps marking and jumping distinct for %s", (key, markAction, jumpAction) => {
    const { actions, press } = setup();
    const mark = vi.fn();
    const jump = vi.fn();
    Object.assign(actions, { [markAction]: mark, [jumpAction]: jump });

    expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
    expect(mark).toHaveBeenCalledOnce();
    expect(jump).not.toHaveBeenCalled();

    expect(press({ key, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(mark).toHaveBeenCalledOnce();
    expect(jump).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", "ø", "π", "∏", { metaKey: true }],
    ["MacIntel", "o", "p", "P", { metaKey: true }],
    ["Win32", "o", "p", "P", { ctrlKey: true }],
    ["Linux", "o", "p", "P", { ctrlKey: true }],
  ] as const)("keeps clip processing, audio selection and plain or shifted O/P independent on %s (%s/%s/%s)", (platform, optionO, optionP, optionShiftP, modifier) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      toggleSelectedClipChromaKey: () => run("chroma"),
      cycleSelectedClipNoiseReduction: () => run("noise"),
      cycleSelectedClipAudioFinishingPreset: () => run("finishing preset"),
      selectClipsWithAudioProcessing: () => run("audio selection"),
      markOut: () => run("mark"),
      jumpWorkAreaOut: () => run("jump"),
      toggleFullscreenPreview: () => run("fullscreen"),
      toggleTemplatePanel: () => run("template"),
    });

    for (const event of [
      { key: optionO, altKey: true }, { key: optionP, altKey: true },
      { key: optionShiftP, altKey: true, shiftKey: true },
      { key: optionShiftP, altKey: true, shiftKey: true, ...modifier },
      { key: "o" }, { key: "O", shiftKey: true }, { key: "p" }, { key: "P", shiftKey: true },
    ]) {
      expect(press(event).preventDefault).toHaveBeenCalledOnce();
      release(event.key);
    }
    expect(run.mock.calls.flat()).toEqual(["chroma", "noise", "finishing preset", "audio selection", "mark", "jump", "fullscreen", "template"]);
  });

  it.each([
    ["MacIntel", "ø", "Ø", { metaKey: true }],
    ["MacIntel", "o", "O", { metaKey: true }],
    ["Win32", "o", "O", { ctrlKey: true }],
    ["Linux", "o", "O", { ctrlKey: true }],
  ] as const)("keeps all O shortcuts distinct on %s (%s/%s)", (platform, optionO, optionShiftO, modifier) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      markOut: () => run("mark"),
      jumpWorkAreaOut: () => run("jump"),
      toggleSelectedClipChromaKey: () => run("toggle"),
      cycleSelectedClipChromaKeyColor: () => run("cycle"),
      selectClipsWithMasks: () => run("masks"),
      clearAllClipMasks: () => run("clear masks"),
      resetClipCrop: () => run("crop"),
    });

    for (const event of [{ key: "o" }, { key: "O", shiftKey: true }, { key: optionO, altKey: true }]) {
      expect(press(event).preventDefault).toHaveBeenCalledOnce();
      release(event.key);
    }
    const chord = { key: optionShiftO, altKey: true, shiftKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release(optionShiftO);
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    release(optionShiftO);
    expect(press({ ...chord, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    release(optionShiftO);
    expect(press({ key: optionO, altKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    release(optionO);
    expect(press({ key: "O", shiftKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    release("O");
    expect(run.mock.calls.flat()).toEqual(["mark", "jump", "toggle", "cycle", "cycle", "masks", "clear masks", "crop"]);
  });

  it.each([
    ["MacIntel", "∆", "Ô", { metaKey: true }],
    ["MacIntel", "j", "J", { metaKey: true }],
    ["Win32", "j", "J", { ctrlKey: true }],
    ["Linux", "j", "J", { ctrlKey: true }],
  ] as const)("keeps all J shortcuts distinct on %s (%s/%s)", (platform, optionKey, optionShiftKey, modifier) => {
    const { actions, press, release } = setup({ platform });
    const cycleSelectedClipBlur = vi.fn();
    const cycleSelectedClipBlurIntensity = vi.fn();
    const toggleSelectedClipBlurTarget = vi.fn();
    const shuttleReverse = vi.fn();
    const joinThroughEdit = vi.fn();
    const clearSelectedClipKeyframes = vi.fn();
    const selectClipsWithTransform = vi.fn();
    Object.assign(actions, {
      cycleSelectedClipBlur, cycleSelectedClipBlurIntensity, toggleSelectedClipBlurTarget,
      shuttleReverse, joinThroughEdit, clearSelectedClipKeyframes, selectClipsWithTransform,
    });

    expect(press({ key: "j" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "j", ...modifier }).preventDefault).toHaveBeenCalledOnce();
    expect(shuttleReverse).toHaveBeenCalledOnce();
    expect(joinThroughEdit).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlur).not.toHaveBeenCalled();
    release("j");

    const chord = { key: optionKey, altKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlur).toHaveBeenCalledOnce();
    release(optionKey);
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlur).toHaveBeenCalledTimes(2);
    expect(cycleSelectedClipBlurIntensity).not.toHaveBeenCalled();
    release(optionKey);

    const intensityChord = { key: optionShiftKey, altKey: true, shiftKey: true };
    expect(press(intensityChord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...intensityChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlurIntensity).toHaveBeenCalledOnce();
    release(optionShiftKey);
    expect(press({ ...intensityChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press(intensityChord).preventDefault).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlurIntensity).toHaveBeenCalledTimes(2);
    expect(toggleSelectedClipBlurTarget).not.toHaveBeenCalled();
    release(optionShiftKey);

    expect(press({ ...chord, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    release(optionKey);
    expect(press({ ...intensityChord, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    release(optionShiftKey);
    expect(selectClipsWithTransform).toHaveBeenCalledOnce();
    expect(clearSelectedClipKeyframes).not.toHaveBeenCalled();

    const otherModifier = platform === "MacIntel" ? "ctrlKey" : "metaKey";
    expect(press({ key: "J", shiftKey: true, [otherModifier]: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: "J", shiftKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    expect(clearSelectedClipKeyframes).toHaveBeenCalledOnce();
    expect(selectClipsWithTransform).toHaveBeenCalledOnce();
    expect(toggleSelectedClipBlurTarget).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlur).toHaveBeenCalledTimes(2);
    expect(cycleSelectedClipBlurIntensity).toHaveBeenCalledTimes(2);
    expect(shuttleReverse).toHaveBeenCalledOnce();
    expect(joinThroughEdit).toHaveBeenCalledOnce();
  });

  it("ignores ≈ on Windows even with KeyX and keeps plain X for the work area", () => {
    const { press, actions } = setup({ platform: "Win32" });
    const resetClipAttributes = vi.fn();
    const clearWorkArea = vi.fn();
    const moveWorkAreaToPlayhead = vi.fn();
    Object.assign(actions, { resetClipAttributes, clearWorkArea, moveWorkAreaToPlayhead });
    expect(press({ key: "≈", code: "KeyX", ctrlKey: true, altKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: "≈", code: "KeyX", altKey: true }).preventDefault).not.toHaveBeenCalled();
    press({ key: "x" });
    expect(clearWorkArea).toHaveBeenCalledOnce();
    expect(resetClipAttributes).not.toHaveBeenCalled();
    expect(moveWorkAreaToPlayhead).not.toHaveBeenCalled();
  });

  it.each([
    ["MacIntel", { key: "x", metaKey: true }, "≈", "˛"],
    ["Win32", { key: "x", ctrlKey: true }, "x", "X"],
  ] as const)("dispatches the seven X shortcuts distinctly on %s", (platform, cutChord, altKey, transformKey) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    const ids = [
      "markSelection", "clearWorkArea", "cutSelectedClips", "moveWorkAreaToPlayhead",
      "resetClipAttributes", "clearAllTransitions", "resetClipTransform",
    ];
    for (const id of ids) Object.assign(actions, { [id]: () => run(id) });

    for (const chord of [
      { key: "X", shiftKey: true }, { key: "x" }, cutChord,
      { key: altKey, altKey: true }, { ...cutChord, key: altKey, altKey: true },
      { ...cutChord, key: "X", shiftKey: true },
    ]) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    }
    const transformChord = { key: transformKey, altKey: true, shiftKey: true };
    if (platform === "Win32") {
      expect(press({ ...transformChord, key: "˛", code: "KeyX" }).preventDefault).not.toHaveBeenCalled();
    }
    expect(press(transformChord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...transformChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release(transformKey).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...transformChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(run.mock.calls).toEqual(ids.map(id => [id]));
  });

  it.each([
    ["MacIntel", { metaKey: true }, "¬", "Ò"],
    ["Win32", { ctrlKey: true }, "l", "L"],
  ] as const)("dispatches the L shortcuts distinctly on %s", (platform, modifier, altKey, altShiftKey) => {
    const { actions, press, release } = setup({ platform });
    const chords = [
      ["shuttleForward", { key: "l" }],
      ["toggleWorkAreaLoop", { key: "L", shiftKey: true }],
      ["unlockAllTracks", { key: altKey, altKey: true }],
      ["toggleSelectedTrackLock", { key: altShiftKey, altKey: true, shiftKey: true }],
      ["clearSelectedClipNotes", { key: "L", ...modifier, shiftKey: true }],
      ["selectClipsWithNotes", { key: altShiftKey, ...modifier, altKey: true, shiftKey: true }],
      ["clearAllClipNotes", { key: altKey, ...modifier, altKey: true }],
    ] as const;
    const run = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it.each(["MacIntel", "Win32"])("keeps shifts distinct from Home and End navigation on %s", platform => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    const chords = [
      ["jumpTimelineStart", { key: "Home" }],
      ["jumpTimelineEnd", { key: "End" }],
      ["selectFirstClip", { key: "Home", altKey: true }],
      ["selectLastClip", { key: "End", altKey: true }],
      ["shiftWorkAreaBackward", { key: "Home", altKey: true, shiftKey: true }],
      ["shiftWorkAreaForward", { key: "End", altKey: true, shiftKey: true }],
    ] as const;
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
    ["Linux", "ctrlKey"],
  ])("keeps frame nudges distinct from the other Home and End shortcuts on %s", (platform, modifier) => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    const chords = [
      ["jumpTimelineStart", { key: "Home" }],
      ["jumpTimelineEnd", { key: "End" }],
      ["selectFirstClip", { key: "Home", altKey: true }],
      ["selectLastClip", { key: "End", altKey: true }],
      ["shiftWorkAreaBackward", { key: "Home", altKey: true, shiftKey: true }],
      ["shiftWorkAreaForward", { key: "End", altKey: true, shiftKey: true }],
      ["nudgeWorkAreaFrameBackward", { key: "Home", [modifier]: true, altKey: true }],
      ["nudgeWorkAreaFrameForward", { key: "End", [modifier]: true, altKey: true }],
      ["nudgeWorkAreaFiveFramesBackward", { key: "Home", [modifier]: true, altKey: true, shiftKey: true }],
      ["nudgeWorkAreaFiveFramesForward", { key: "End", [modifier]: true, altKey: true, shiftKey: true }],
    ] as const;
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it("lists the frame nudges after the one-second shifts with both platform labels", () => {
    const playback = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback")?.items ?? [];
    const shiftIndex = playback.findIndex(item => item.id === "shiftWorkAreaForward");
    expect(shiftIndex).toBeGreaterThanOrEqual(0);
    expect(playback[shiftIndex + 1]).toMatchObject({
      id: "nudgeWorkAreaFrameBackward", label: "イン／アウト範囲を1フレーム左へ移動",
      keysApple: ["⌘⌥Home"], keysOther: ["Ctrl+Alt+Home"],
    });
    expect(playback[shiftIndex + 2]).toMatchObject({
      id: "nudgeWorkAreaFrameForward", label: "イン／アウト範囲を1フレーム右へ移動",
      keysApple: ["⌘⌥End"], keysOther: ["Ctrl+Alt+End"],
    });
    expect(playback[shiftIndex + 3]).toMatchObject({
      id: "nudgeWorkAreaFiveFramesBackward", label: "イン／アウト範囲を5フレーム左へ移動",
      keysApple: ["⌘⌥⇧Home"], keysOther: ["Ctrl+Alt+Shift+Home"],
    });
    expect(playback[shiftIndex + 4]).toMatchObject({
      id: "nudgeWorkAreaFiveFramesForward", label: "イン／アウト範囲を5フレーム右へ移動",
      keysApple: ["⌘⌥⇧End"], keysOther: ["Ctrl+Alt+Shift+End"],
    });
  });

  it.each([
    ["shiftWorkAreaBackward", "⌥⇧Home", "Alt+Shift+Home"],
    ["shiftWorkAreaForward", "⌥⇧End", "Alt+Shift+End"],
    ["moveWorkAreaToPlayhead", "⌥X", "Alt+X"],
    ["centerWorkAreaAtPlayhead", "⌥⇧Z", "Alt+Shift+Z"],
    ["moveWorkAreaEndToPlayhead", "⌥⇧Q", "Alt+Shift+Q"],
  ])("lists %s in playback on both platforms", (id, apple, other) => {
    const playback = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback");
    expect(playback?.items.find(item => item.id === id)).toMatchObject({ keysApple: [apple], keysOther: [other] });
  });

  it("shows all tracks on Windows Alt+V and leaves Option's √ unhandled", () => {
    const { actions, press } = setup({ platform: "Win32" });
    const showAllTracks = vi.fn();
    Object.assign(actions, { showAllTracks });

    expect(press({ key: "√", code: "KeyV", altKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(showAllTracks).not.toHaveBeenCalled();
    expect(press({ key: "v", altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(showAllTracks).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", { metaKey: true }, "å", "Å", "Å"],
    ["MacIntel", { metaKey: true }, "å", "Å", "A"],
    ["Win32", { ctrlKey: true }, "a", "A", "A"],
    ["Linux", { ctrlKey: true }, "a", "A", "A"],
  ] as const)(
    "distinguishes all eight A shortcuts on %s (%j, %s/%s, muted selection key %s)",
    (platform, modifier, altKey, altShiftKey, mutedSelectionKey) => {
      const { actions, press, release } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, {
        selectAllClips: () => run("all"),
        selectForwardFromPlayhead: () => run("forward"),
        selectBackwardFromPlayhead: () => run("backward"),
        selectClipsInWorkArea: () => run("work area"),
        selectActiveTrackClips: () => run("active tracks"),
        addAudioTrack: () => run("add audio"),
        resetClipAudio: () => run("reset audio"),
        selectMutedClips: () => run("select muted"),
      });
      expect(press({ key: "a", ...modifier }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "a" }).preventDefault).toHaveBeenCalledOnce();
      const backwardChord = { key: altKey, altKey: true };
      expect(press(backwardChord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...backwardChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      expect(release(altKey).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...backwardChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: "A", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "A", shiftKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: altKey, ...modifier, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      const resetChord = { key: altShiftKey, altKey: true, shiftKey: true };
      if (platform === "Win32") {
        expect(press({ ...resetChord, key: "Å", code: "KeyA" }).preventDefault).not.toHaveBeenCalled();
      }
      expect(press(resetChord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...resetChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      expect(release(altShiftKey).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...resetChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      const mutedSelectionChord = { ...resetChord, ...modifier, key: mutedSelectionKey, code: "KeyA" };
      expect(press(mutedSelectionChord).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([
        ["all"], ["forward"], ["backward"], ["work area"], ["active tracks"], ["add audio"], ["reset audio"],
        ["select muted"],
      ]);
    });

  it("lists backward selection in editing on both platforms", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "selectBackwardFromPlayhead")).toMatchObject({
      label: "再生位置以前を一括選択", keysApple: ["⌥A"], keysOther: ["Alt+A"],
      modifier: false, shift: false, alt: true,
    });
  });

  it.each([
    ["MacIntel", { metaKey: true }, "´"],
    ["Win32", { ctrlKey: true }, "E"],
    ["Linux", { ctrlKey: true }, "E"],
  ] as const)("dispatches the four E shortcuts distinctly on %s", (platform, modifier, resetKey) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      toggleSpeedPanel: () => run("speed"),
      openExport: () => run("export"),
      resetClipEffects: () => run("reset effects"),
      resetAllClipSpeeds: () => run("reset all speeds"),
    });
    expect(press({ key: "e" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "e", ...modifier }).preventDefault).toHaveBeenCalledOnce();
    const resetChord = { key: resetKey, altKey: true, shiftKey: true };
    if (platform !== "MacIntel") {
      expect(press({ ...resetChord, key: "´", code: "KeyE" }).preventDefault).not.toHaveBeenCalled();
    }
    expect(press(resetChord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...resetChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release(resetKey).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...resetChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: "E", ...modifier, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual([["speed"], ["export"], ["reset effects"], ["reset all speeds"]]);
  });

  it.each([
    ["T", "†", "ˇ", "toggleTextPanel", "applyDefaultTransitionAll", "toggleTrimPanel", "resetClipTransition"],
    ["F", "ƒ", "Ï", "toggleFreezeFrame", "zoomToSelection", "toggleFramePanel", "resetClipMasks"],
  ] as const)("dispatches the four %s shortcuts distinctly", (key, optionKey, optionShiftKey, plain, shift, alt, reset) => {
    for (const platform of ["MacIntel", "Win32"]) {
      const { actions, press, release } = setup({ platform });
      const run = vi.fn();
      const ids = [plain, shift, alt, reset];
      for (const id of ids) Object.assign(actions, { [id]: () => run(id) });

      const apple = platform === "MacIntel";
      expect(press({ key: key.toLowerCase() }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: apple ? optionKey : key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      const resetChord = { key: apple ? optionShiftKey : key, altKey: true, shiftKey: true };
      if (!apple) {
        expect(press({ ...resetChord, key: optionShiftKey, code: `Key${key}` }).preventDefault).not.toHaveBeenCalled();
      }
      expect(press(resetChord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...resetChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      expect(release(resetChord.key).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...resetChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(run.mock.calls).toEqual(ids.map(id => [id]));
    }
  });

  it.each([
    ["MacIntel", { metaKey: true }, "ƒ", "Ï", "Ï"],
    ["MacIntel", { metaKey: true }, "ƒ", "Ï", "F"],
    ["Win32", { ctrlKey: true }, "f", "F", "F"],
    ["Linux x86_64", { ctrlKey: true }, "f", "F", "F"],
  ] as const)("distinguishes all F shortcuts on %s (%j, %s, %s, %s)", (platform, modifier, altKey, altShiftKey, selectionKey) => {
    const { actions, press, release } = setup({ platform });
    const chords = [
      ["toggleFreezeFrame", { key: "f" }],
      ["zoomToSelection", { key: "F", shiftKey: true }],
      ["toggleFramePanel", { key: altKey, altKey: true }],
      ["resetClipMasks", { key: altShiftKey, altKey: true, shiftKey: true }],
      ["selectClipsWithTransitions", { key: selectionKey, ...modifier, altKey: true, shiftKey: true }],
    ] as const;
    const run = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it.each([
    ["MacIntel", { metaKey: true }, "†", "ˇ", "ˇ"],
    ["MacIntel", { metaKey: true }, "†", "ˇ", "T"],
    ["Win32", { ctrlKey: true }, "t", "T", "T"],
    ["Linux x86_64", { ctrlKey: true }, "t", "T", "T"],
  ] as const)("distinguishes all T shortcuts on %s (%j, %s, %s, %s)", (platform, modifier, altKey, altShiftKey, cycleKey) => {
    const { actions, press, release } = setup({ platform });
    const chords = [
      ["toggleTextPanel", { key: "t" }],
      ["applyDefaultTransitionAll", { key: "T", shiftKey: true }],
      ["toggleTrimPanel", { key: altKey, altKey: true }],
      ["resetClipTransition", { key: altShiftKey, altKey: true, shiftKey: true }],
      ["toggleSelectedClipTransition", { key: altKey, ...modifier, altKey: true }],
      ["cycleSelectedClipTransitionType", { key: cycleKey, ...modifier, altKey: true, shiftKey: true }],
    ] as const;
    const run = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it.each([
    ["MacIntel", { metaKey: true }, "√", "◊"],
    ["Win32", { ctrlKey: true }, "v", "V"],
  ] as const)("keeps adding a video track distinct from existing V shortcuts on %s", (platform, modifier, alt, altShift) => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      selectClipAtPlayhead: () => run("select"),
      showAllTracks: () => run("show"),
      toggleSelectedTrackVisibility: () => run("toggle"),
      pasteClipAttributes: () => run("paste"),
      addVideoTrack: () => run("add video"),
    });
    for (const chord of [
      { key: "v" },
      { key: alt, altKey: true },
      { key: altShift, altKey: true, shiftKey: true },
      { key: "V", ...modifier, shiftKey: true },
      { key: alt, ...modifier, altKey: true },
    ]) expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual([["select"], ["show"], ["toggle"], ["paste"], ["add video"]]);
  });

  it.each([
    ["MacIntel", { metaKey: true }, "√", "◊"],
    ["Win32", { ctrlKey: true }, "v", "V"],
    ["Linux", { ctrlKey: true }, "v", "V"],
  ] as const)("keeps hiding other video tracks distinct from other V shortcuts on %s", (platform, modifier, alt, altShift) => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    const chords = [
      ["selectClipAtPlayhead", { key: "v" }],
      ["pasteClipsAtPlayhead", { key: "v", ...modifier }],
      ["pasteClipAttributes", { key: "V", ...modifier, shiftKey: true }],
      ["showAllTracks", { key: alt, altKey: true }],
      ["addVideoTrack", { key: alt, ...modifier, altKey: true }],
      ["toggleSelectedTrackVisibility", { key: altShift, altKey: true, shiftKey: true }],
      ["toggleHideOtherTracks", { key: altShift, ...modifier, altKey: true, shiftKey: true }],
    ] as const;
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it("lists the hide-other-video shortcut after mute-other-tracks with both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const index = editing?.items.findIndex(item => item.id === "toggleMuteOtherTracks") ?? -1;
    expect(index).toBeGreaterThanOrEqual(0);
    expect(editing?.items[index + 1]).toMatchObject({
      id: "toggleHideOtherTracks", label: "他ビデオトラックの表示一括切替",
      keysApple: ["⌘⌥⇧V"], keysOther: ["Ctrl+Alt+Shift+V"],
    });
  });

  it.each([
    ["MacIntel", { metaKey: true }, "˙", ["H", "Ó"]],
    ["Win32", { ctrlKey: true }, "h", ["H"]],
    ["Linux", { ctrlKey: true }, "h", ["H"]],
  ] as const)("keeps clip midpoint alignment distinct from other H shortcuts on %s", (platform, modifier, alt, shiftedKeys) => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      toggleClipFlipH: () => run("toggleClipFlipH"),
      toggleClipFlipV: () => run("toggleClipFlipV"),
      cycleMarkerColorAtPlayhead: () => run("cycleMarkerColorAtPlayhead"),
      alignClipMidpointToPlayhead: () => run("alignClipMidpointToPlayhead"),
      toggleLockOtherTracks: () => run("toggleLockOtherTracks"),
    });

    expect(press({ key: "h" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "H", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: alt, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    for (const key of shiftedKeys) {
      expect(press({ key, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key, ...modifier, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    }
    expect(run.mock.calls).toEqual([
      ["toggleClipFlipH"], ["toggleClipFlipV"], ["cycleMarkerColorAtPlayhead"],
      ...shiftedKeys.flatMap(() => [["alignClipMidpointToPlayhead"], ["toggleLockOtherTracks"]]),
    ]);
  });

  it.each(["Ó", "H"])("releases Apple clip midpoint repeat ownership when keyup reports %s", releaseKey => {
    const { actions, press, release } = setup();
    const alignClipMidpointToPlayhead = vi.fn();
    Object.assign(actions, { alignClipMidpointToPlayhead });
    const chord = { key: "Ó", altKey: true, shiftKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release(releaseKey).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(alignClipMidpointToPlayhead).toHaveBeenCalledOnce();
  });

  it("lists the lock-other-tracks shortcut after hide-other-video with both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const index = editing?.items.findIndex(item => item.id === "toggleHideOtherTracks") ?? -1;
    expect(index).toBeGreaterThanOrEqual(0);
    expect(editing?.items[index + 1]).toMatchObject({
      id: "toggleLockOtherTracks", label: "他トラックのロック一括切替",
      keysApple: ["⌘⌥⇧H"], keysOther: ["Ctrl+Alt+Shift+H"], modifier: true, shift: true, alt: true,
    });
  });

  it.each([
    ["addVideoTrack", "ビデオトラックを追加", "V"],
    ["addAudioTrack", "オーディオトラックを追加", "A"],
  ])("lists %s in editing with both platform labels", (id, label, key) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [`⌘⌥${key}`], keysOther: [`Ctrl+Alt+${key}`], modifier: true, shift: false, alt: true,
    });
  });

  it.each([["MacIntel", { metaKey: true }], ["Win32", { ctrlKey: true }]] as const)(
    "distinguishes marking, jumping and inverting selection on %s", (platform, modifier) => {
      const { actions, press } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, {
        markIn: () => run("mark in"),
        jumpWorkAreaIn: () => run("jump to in"),
        invertClipSelection: () => run("invert"),
      });
      expect(press({ key: "i" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "I", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "i", ...modifier }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: "I", shiftKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([["mark in"], ["jump to in"], ["invert"]]);
    });

  it.each([
    ["MacIntel", "metaKey", "ctrlKey", "∂", "Î"],
    ["Win32", "ctrlKey", "metaKey", "d", "D"],
  ] as const)("dispatches each D shortcut only for its own modifiers on %s",
    (platform, modifier, otherModifier, altKey, altShiftKey) => {
      const { actions, press } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, {
        duplicateSelectedTrack: () => run("duplicate track"),
        duplicateSelected: () => run("duplicate clip"),
        toggleClipDisabled: () => run("toggle disabled"),
        toggleClipAudioFade: () => run("toggle fade"),
        enableAllClips: () => run("enable all clips"),
        selectDisabledClips: () => run("select disabled"),
        clearAllClipTransforms: () => run("clear all transforms"),
      });

      expect(press({ key: "d", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "d" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "D", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: altKey, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: altShiftKey, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: altShiftKey, [modifier]: true, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();

      expect(press({ key: "D", [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: "d", [otherModifier]: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: altKey, [modifier]: true, altKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(run.mock.calls).toEqual([
        ["duplicate clip"], ["toggle disabled"], ["toggle fade"], ["enable all clips"], ["duplicate track"],
        ["select disabled"],
      ]);
    },
  );

  it("lists the transform reset after the effects reset on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const effectsIndex = items.findIndex(item => item.id === "clearAllClipEffects");
    expect(items[effectsIndex + 1]).toMatchObject({
      id: "clearAllClipTransforms", label: "全クリップの変形・クロップを一括リセット",
      keysApple: ["⌘⌥G"], keysOther: ["Ctrl+Alt+G"], modifier: true, shift: false, alt: true,
    });
  });

  it.each([
    ["MacIntel", "p", "metaKey"],
    ["MacIntel", "π", "metaKey"],
    ["Win32", "p", "ctrlKey"],
    ["Linux", "p", "ctrlKey"],
  ] as const)("clears all clip audio processing on %s with %s", (platform, key, modifier) => {
    const { actions, press } = setup({ platform });
    const clearAllClipAudioProcessing = vi.fn();
    const selectClipsWithAudioProcessing = vi.fn();
    Object.assign(actions, { clearAllClipAudioProcessing, selectClipsWithAudioProcessing });

    expect(press({ key, [modifier]: true, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(clearAllClipAudioProcessing).toHaveBeenCalledOnce();
    expect(selectClipsWithAudioProcessing).not.toHaveBeenCalled();

    const shiftedKey = platform === "MacIntel" ? "∏" : "P";
    expect(press({ key: shiftedKey, [modifier]: true, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(selectClipsWithAudioProcessing).toHaveBeenCalledOnce();
    expect(clearAllClipAudioProcessing).toHaveBeenCalledOnce();
  });

  it("lists the audio processing reset after the transform reset on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const transformIndex = items.findIndex(item => item.id === "clearAllClipTransforms");
    expect(items[transformIndex + 1]).toMatchObject({
      id: "clearAllClipAudioProcessing", label: "全クリップの音量・音声処理を一括リセット",
      keysApple: ["⌘⌥P"], keysOther: ["Ctrl+Alt+P"], modifier: true, shift: false, alt: true,
    });
  });

  it.each([
    ["MacIntel", "X", "metaKey", "≈", "˛"],
    ["MacIntel", "˛", "metaKey", "≈", "˛"],
    ["Win32", "X", "ctrlKey", "x", "X"],
    ["Linux", "X", "ctrlKey", "x", "X"],
  ] as const)("clears all clip attributes on %s with %s", (platform, key, modifier, altKey, shiftAltKey) => {
    const { actions, press } = setup({ platform });
    const run = vi.fn();
    const ids = ["clearAllClipAttributes", "resetClipAttributes", "resetClipTransform", "clearAllTransitions"];
    for (const id of ids) Object.assign(actions, { [id]: () => run(id) });

    for (const chord of [
      { key, [modifier]: true, altKey: true, shiftKey: true },
      { key: altKey, [modifier]: true, altKey: true },
      { key: shiftAltKey, altKey: true, shiftKey: true },
      { key: "X", [modifier]: true, shiftKey: true },
    ]) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    }
    expect(run.mock.calls).toEqual(ids.map(id => [id]));
  });

  it("lists the all-attribute reset after the audio processing reset on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const audioIndex = items.findIndex(item => item.id === "clearAllClipAudioProcessing");
    expect(items[audioIndex + 1]).toMatchObject({
      id: "clearAllClipAttributes", label: "全クリップの属性を一括リセット",
      keysApple: ["⌘⌥⇧X"], keysOther: ["Ctrl+Alt+Shift+X"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists same-source clip selection right after same color label selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const colorSelectionIndex = items.findIndex(item => item.id === "selectSameLabelColorClips");
    expect(items[colorSelectionIndex + 1]).toMatchObject({
      id: "selectSameSourceClips", label: "同じ素材のクリップを一括選択",
      keysApple: ["⌘⌥⇧S"], keysOther: ["Ctrl+Alt+Shift+S"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists disabled clip selection right after same-source clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const sourceSelectionIndex = items.findIndex(item => item.id === "selectSameSourceClips");
    expect(items[sourceSelectionIndex + 1]).toMatchObject({
      id: "selectDisabledClips", label: "無効化されたクリップを一括選択",
      keysApple: ["⌘⌥⇧D"], keysOther: ["Ctrl+Alt+Shift+D"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists muted clip selection right after disabled clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const disabledSelectionIndex = items.findIndex(item => item.id === "selectDisabledClips");
    expect(items[disabledSelectionIndex + 1]).toMatchObject({
      id: "selectMutedClips", label: "ミュートされたクリップを一括選択",
      keysApple: ["⌘⌥⇧A"], keysOther: ["Ctrl+Alt+Shift+A"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists transition clip selection right after muted clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const mutedSelectionIndex = items.findIndex(item => item.id === "selectMutedClips");
    expect(items[mutedSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithTransitions", label: "トランジション付きクリップを一括選択",
      keysApple: ["⌘⌥⇧F"], keysOther: ["Ctrl+Alt+Shift+F"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists speed-modified clip selection right after transition clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const transitionSelectionIndex = items.findIndex(item => item.id === "selectClipsWithTransitions");
    expect(items[transitionSelectionIndex + 1]).toMatchObject({
      id: "selectSpeedModifiedClips", label: "速度変更・逆再生クリップを一括選択",
      keysApple: ["⌘⌥⇧R"], keysOther: ["Ctrl+Alt+Shift+R"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists keyframed clip selection right after speed-modified clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const speedSelectionIndex = items.findIndex(item => item.id === "selectSpeedModifiedClips");
    expect(items[speedSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithKeyframes", label: "キーフレーム付きクリップを一括選択",
      keysApple: ["⌘⌥⇧K"], keysOther: ["Ctrl+Alt+Shift+K"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists compound clip selection right after keyframed clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const keyframeSelectionIndex = items.findIndex(item => item.id === "selectClipsWithKeyframes");
    expect(items[keyframeSelectionIndex + 1]).toMatchObject({
      id: "selectCompoundClips", label: "複合クリップを一括選択",
      keysApple: ["⌘⌥⇧G"], keysOther: ["Ctrl+Alt+Shift+G"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists effect clip selection right after compound clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const compoundSelectionIndex = items.findIndex(item => item.id === "selectCompoundClips");
    expect(items[compoundSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithEffects", label: "エフェクト・合成付きクリップを一括選択",
      keysApple: ["⌘⌥⇧B"], keysOther: ["Ctrl+Alt+Shift+B"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists masked clip selection right after effect clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const effectSelectionIndex = items.findIndex(item => item.id === "selectClipsWithEffects");
    expect(items[effectSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithMasks", label: "マスク付きクリップを一括選択",
      keysApple: ["⌘⌥⇧O"], keysOther: ["Ctrl+Alt+Shift+O"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists audio processing clip selection right after masked clip selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const maskSelectionIndex = items.findIndex(item => item.id === "selectClipsWithMasks");
    expect(items[maskSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithAudioProcessing", label: "音声処理・音量変更付きクリップを一括選択",
      keysApple: ["⌘⌥⇧P"], keysOther: ["Ctrl+Alt+Shift+P"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists clip selection by note right after audio processing selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const audioSelectionIndex = items.findIndex(item => item.id === "selectClipsWithAudioProcessing");
    expect(items[audioSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithNotes", label: "メモ付きクリップを一括選択",
      keysApple: ["⌘⌥⇧L"], keysOther: ["Ctrl+Alt+Shift+L"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists clearing selected clip notes after clearing label color on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const clearColorIndex = items.findIndex(item => item.id === "clearClipLabelColor");
    expect(clearColorIndex).toBeGreaterThanOrEqual(0);
    expect(items[clearColorIndex + 1]).toMatchObject({
      id: "clearSelectedClipNotes", label: "選択クリップのメモを解除",
      keysApple: ["⌘⇧L"], keysOther: ["Ctrl+Shift+L"], modifier: true, shift: true, alt: false,
    });
  });

  it("lists clip selection by transform right after note selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const noteSelectionIndex = items.findIndex(item => item.id === "selectClipsWithNotes");
    expect(items[noteSelectionIndex + 1]).toMatchObject({
      id: "selectClipsWithTransform", label: "変形・反転・クロップ付きクリップを一括選択",
      keysApple: ["⌘⌥⇧J"], keysOther: ["Ctrl+Alt+Shift+J"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists color-labeled clip selection right after transform selection on both platforms", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing")!.items;
    const transformSelectionIndex = items.findIndex(item => item.id === "selectClipsWithTransform");
    expect(items[transformSelectionIndex + 1]).toMatchObject({
      id: "selectLabeledClips", label: "色ラベル付きクリップを一括選択",
      keysApple: ["⌘⌥⇧C"], keysOther: ["Ctrl+Alt+Shift+C"], modifier: true, shift: true, alt: true,
    });
  });

  it("lists enabling all clips in editing with both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "enableAllClips")).toMatchObject({
      label: "無効化した全クリップを有効に戻す", keysApple: ["⌥D"], keysOther: ["Alt+D"],
      modifier: false, shift: false, alt: true,
    });
  });

  it("lists clip duplication in editing with the platform modifier", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "duplicateSelected")).toMatchObject({
      label: "選択クリップを複製", keysApple: ["⌘D"], keysOther: ["Ctrl+D"],
      modifier: true, shift: false, alt: false,
    });
  });

  it("lists track duplication, deletion and cleanup in editing with both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "duplicateSelectedTrack")).toMatchObject({
      label: "選択トラックを複製", keysApple: ["⌥⇧D"], keysOther: ["Alt+Shift+D"],
      modifier: false, shift: true, alt: true,
    });
    expect(editing?.items.find(item => item.id === "deleteSelectedTrack")).toMatchObject({
      label: "選択トラックを削除", keys: ["backspace"],
      keysApple: ["⌥⇧Backspace"], keysOther: ["Alt+Shift+Backspace"],
      modifier: false, shift: true, alt: true,
    });
    expect(editing?.items.find(item => item.id === "cleanEmptyTracks")).toMatchObject({
      label: "空トラックを一括削除", keys: ["backspace"],
      keysApple: ["⌘⌥Backspace"], keysOther: ["Ctrl+Alt+Backspace"],
      modifier: true, shift: false, alt: true,
    });
  });

  it.each([
    ["MacIntel", "©", "˝", { metaKey: true }],
    ["Win32", "g", "G", { ctrlKey: true }],
    ["Linux x86_64", "g", "G", { ctrlKey: true }],
  ] as const)("keeps all G shortcuts distinct on %s",
    (platform, nestKey, unnestKey, modifier) => {
      const { actions, press, release } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, {
        nestSelectedClips: () => run("nest"),
        unnestSelectedClip: () => run("unnest"),
        selectCompoundClips: () => run("select"),
        cyclePreviewGuide: () => run("guide"),
        goToTimecode: () => run("timecode"),
        clearAllMarkers: () => run("clear markers"),
      });

      for (const chord of [
        { key: nestKey, altKey: true },
        { key: unnestKey, altKey: true, shiftKey: true },
      ]) {
        expect(press(chord).preventDefault).toHaveBeenCalledOnce();
        expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
        expect(release(chord.key).preventDefault).not.toHaveBeenCalled();
        expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      }

      expect(press({ key: nestKey, altKey: true, ...modifier }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: "g" }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "g", ...modifier }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: unnestKey, altKey: true, shiftKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "G", shiftKey: true, ...modifier }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "G", shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(run.mock.calls).toEqual([["nest"], ["unnest"], ["guide"], ["timecode"], ["select"], ["clear markers"]]);
    },
  );

  it("lists compound clip shortcuts in editing for both platform layouts", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "nestSelectedClips")).toMatchObject({
      label: "選択クリップをコンパウンドクリップにまとめる", keysApple: ["⌥G"], keysOther: ["Alt+G"],
    });
    expect(editing?.items.find(item => item.id === "unnestSelectedClip")).toMatchObject({
      label: "選択コンパウンドクリップを展開", keysApple: ["⌥⇧G"], keysOther: ["Alt+Shift+G"],
    });
  });

  it.each(["MacIntel", "Win32"])("toggles the text panel with unmodified T on %s", platform => {
    const { press, release, actions } = setup({ platform });
    const toggleTextPanel = vi.fn();
    const applyDefaultTransitionAll = vi.fn();
    Object.assign(actions, { toggleTextPanel, applyDefaultTransitionAll });

    expect(press({ key: "t" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "t", repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(toggleTextPanel).toHaveBeenCalledOnce();
    release("t");
    expect(press({ key: "T" }).preventDefault).toHaveBeenCalledOnce();
    expect(applyDefaultTransitionAll).not.toHaveBeenCalled();
    release("T");

    expect(press({ key: "T", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(applyDefaultTransitionAll).toHaveBeenCalledOnce();
    release("T");
    for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
      expect(press({ key: "t", [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(toggleTextPanel).toHaveBeenCalledTimes(2);
    expect(applyDefaultTransitionAll).toHaveBeenCalledOnce();
  });

  it("lists the text panel shortcut as T on all platforms", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === "toggleTextPanel")).toMatchObject({
      label: "テキストパネルを開閉", keysApple: ["T"], keysOther: ["T"],
    });
  });

  it.each([
    ["toggleFilterPanel", "フィルターパネルを開閉", "⇧C", "Shift+C"],
    ["toggleSpeedPanel", "速度パネルを開閉", "E", "E"],
    ["toggleAudioToolsPanel", "オーディオツールを開閉", "U", "U"],
    ["toggleMarkersPanel", "マーカーパネルを開閉", "⇧K", "Shift+K"],
    ["toggleAdjustmentPanel", "調整レイヤーパネルを開閉", "⇧Y", "Shift+Y"],
    ["toggleMusicPanel", "BGM・音楽パネルを開閉", "⇧B", "Shift+B"],
    ["toggleTrimPanel", "トリムパネルを開閉", "⌥T", "Alt+T"],
    ["toggleFramePanel", "フレームパネルを開閉", "⌥F", "Alt+F"],
  ] as const)("lists %s in navigation on both platforms", (id, label, apple, other) => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [apple], keysOther: [other],
    });
  });

  it.each([
    ["MacIntel", "metaKey", "˚", "\uF8FF"],
    ["Win32", "ctrlKey", "k", "K"],
  ] as const)("keeps panel toggles distinct from existing shortcuts and View Source on %s", (platform, modifier, altK, altShiftK) => {
    const { press, release, actions } = setup({ platform });
    const run = vi.fn();
    const panelChords = [
      ["toggleFilterPanel", { key: "C", shiftKey: true }],
      ["toggleSpeedPanel", { key: "e" }],
      ["toggleAudioToolsPanel", { key: "u" }],
      ["toggleMarkersPanel", { key: "K", shiftKey: true }],
    ] as const;
    const existingChords = [
      ["centerPlayhead", { key: "c" }],
      ["copyClipAttributes", { key: "C", [modifier]: true, shiftKey: true }],
      ["openExport", { key: "e", [modifier]: true }],
      ["shuttleStop", { key: "k" }],
      ["openTimelineIndex", { key: "k", [modifier]: true }],
      ["addMarkersAtSelectedClips", { key: "K", shiftKey: true, [modifier]: true }],
      ["toggleTransformKeyframeAtPlayhead", { key: altK, altKey: true }],
      ["toggleVolumeKeyframeAtPlayhead", { key: altShiftK, altKey: true, shiftKey: true }],
      ["clearAllClipKeyframes", { key: altK, altKey: true, [modifier]: true }],
      ["selectClipsWithKeyframes", { key: altShiftK, altKey: true, shiftKey: true, [modifier]: true }],
    ] as const;
    const chords = [...panelChords, ...existingChords];
    for (const [id] of chords) {
      Object.assign(actions, { [id]: () => run(id) });
    }
    for (const [id, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(run).toHaveBeenLastCalledWith(id);
      release(chord.key);
    }
    for (const [, chord] of panelChords) {
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    for (const browserModifier of ["metaKey", "ctrlKey"]) {
      const viewSource = { key: "u", [browserModifier]: true };
      expect(press(viewSource).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...viewSource, repeat: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(run.mock.calls).toEqual([...chords, ...panelChords].map(([id]) => [id]));
  });

  it.each([
    ["MacIntel", "†", "ƒ"],
    ["Win32", "t", "f"],
  ] as const)("keeps adjustment, music, trim and frame panel shortcuts distinct on %s", (platform, altT, altF) => {
    const { press, release, actions } = setup({ platform });
    const run = vi.fn();
    const panelChords = [
      ["toggleAdjustmentPanel", { key: "Y", shiftKey: true }],
      ["toggleMusicPanel", { key: "B", shiftKey: true }],
      ["toggleTrimPanel", { key: altT, altKey: true }],
      ["toggleFramePanel", { key: altF, altKey: true }],
    ] as const;
    const existingChords = [
      ["addAdjustmentLayer", { key: "y" }],
      ["splitAllAtPlayhead", { key: "b" }],
      ["toggleTextPanel", { key: "t" }],
      ["applyDefaultTransitionAll", { key: "T", shiftKey: true }],
      ["toggleFreezeFrame", { key: "f" }],
      ["zoomToSelection", { key: "F", shiftKey: true }],
    ] as const;

    for (const [id] of [...panelChords, ...existingChords]) {
      Object.assign(actions, { [id]: () => run(id) });
    }
    for (const [, chord] of panelChords) {
      const repeat = { ...chord, repeat: true };
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
      expect(release(chord.key).preventDefault).not.toHaveBeenCalled();
      expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    }
    for (const [, chord] of existingChords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    for (const key of ["t", "f"]) {
      expect(press({ key, metaKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key, ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(run.mock.calls).toEqual([...panelChords, ...existingChords].map(([id]) => [id]));
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
  ] as const)("keeps track deletion, cleanup and other deletion shortcuts distinct on %s", (platform, modifier) => {
    const { actions, press, release } = setup({ platform });
    const key = "Backspace";
    const deleteSelected = vi.fn();
    const rippleDeleteSelected = vi.fn();
    const closeAllGaps = vi.fn();
    const cleanEmptyTracks = vi.fn();
    const deleteSelectedTrack = vi.fn();
    Object.assign(actions, { deleteSelected, rippleDeleteSelected, closeAllGaps, cleanEmptyTracks, deleteSelectedTrack });
    expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(closeAllGaps).toHaveBeenCalledOnce();
    expect(deleteSelected).not.toHaveBeenCalled();
    expect(rippleDeleteSelected).not.toHaveBeenCalled();
    release(key);
    expect(press({ key, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(rippleDeleteSelected).toHaveBeenCalledOnce();
    expect(deleteSelected).not.toHaveBeenCalled();
    release(key);
    expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
    expect(deleteSelected).toHaveBeenCalledOnce();
    expect(press({ key: "Delete", [modifier]: true, altKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(cleanEmptyTracks).not.toHaveBeenCalled();
    release(key);
    expect(press({ key, [modifier]: true, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(cleanEmptyTracks).toHaveBeenCalledOnce();
    expect(press({ key: "Delete", altKey: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(deleteSelectedTrack).not.toHaveBeenCalled();
    release(key);
    expect(press({ key, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(deleteSelectedTrack).toHaveBeenCalledOnce();
    expect(cleanEmptyTracks).toHaveBeenCalledOnce();
    expect(deleteSelected).toHaveBeenCalledOnce();
    expect(rippleDeleteSelected).toHaveBeenCalledOnce();
    expect(closeAllGaps).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", "Œ", "„", "œ", "∑"],
    ["MacIntel", "Q", "W", "œ", "∑"],
    ["Win32", "Q", "W", "q", "w"],
    ["Linux x86_64", "Q", "W", "q", "w"],
  ])("dispatches Q and W shortcuts separately on %s with Alt+Shift keys %s and %s", (platform, workAreaEndKey, midpointKey, altQ, altW) => {
    const { press, release, actions } = setup({ platform });
    const chords = [
      ["trimStartToPlayhead", { key: altQ, altKey: true }],
      ["trimEndToPlayhead", { key: altW, altKey: true }],
      ["rippleTrimStart", { key: "q" }],
      ["rippleTrimEnd", { key: "w" }],
      ["extendClipStartToPlayhead", { key: "Q", shiftKey: true }],
      ["extendClipEndToPlayhead", { key: "W", shiftKey: true }],
      ["moveWorkAreaEndToPlayhead", { key: workAreaEndKey, altKey: true, shiftKey: true }],
      ["jumpWorkAreaMidpoint", { key: midpointKey, altKey: true, shiftKey: true }],
    ] as const;
    const onShortcut = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => onShortcut(id) });
    for (const [, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    expect(onShortcut.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it.each([
    ["Œ", undefined], ["œ", "Shift"], ["Q", "Alt"],
  ])("releases Apple work area end repeat when Q keyup reports %s", (keyupKey, earlyRelease) => {
    const { press, release, actions } = setup();
    const moveWorkAreaEndToPlayhead = vi.fn();
    Object.assign(actions, { moveWorkAreaEndToPlayhead });
    const chord = { key: "Œ", code: "KeyQ", altKey: true, shiftKey: true };
    const repeat = { ...chord, repeat: true };

    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    if (earlyRelease) release(earlyRelease);
    expect(release(keyupKey, "KeyQ").preventDefault).not.toHaveBeenCalled();
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(moveWorkAreaEndToPlayhead).toHaveBeenCalledOnce();
  });

  it("releases the Apple midpoint repeat when Option goes up before W", () => {
    const { press, release, actions } = setup();
    const jumpWorkAreaMidpoint = vi.fn();
    Object.assign(actions, { jumpWorkAreaMidpoint });
    const chord = { key: "„", altKey: true, shiftKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release("Alt");
    expect(release("„").preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(jumpWorkAreaMidpoint).toHaveBeenCalledOnce();
  });

  it.each(shortcuts)("dispatches %s once for %o only when available", (id, chord) => {
    const { press, actions, release, calls } = setup({ platform: "ctrlKey" in chord ? "Win32" : "MacIntel" });
    expect(press(chord).preventDefault).not.toHaveBeenCalled();
    const run = vi.fn();
    Object.assign(actions, { [id]: run });
    const repeat = { ...chord, repeat: true };
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    release(chord.key);
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    expect(calls()).toEqual([0, 0, 0]);
  });

  it.each(shortcuts)("protects focused controls, dialogs and IME for %s %o", (id, chord) => {
    const { press, actions, dialogs } = setup({ platform: "ctrlKey" in chord ? "Linux" : "iPad" });
    const run = vi.fn();
    Object.assign(actions, { [id]: run });
    for (const guard of [
      { target: { tagName: "INPUT" } }, { target: { isContentEditable: true } },
      { isComposing: true }, { keyCode: 229 }, { altKey: !("altKey" in chord) }, { defaultPrevented: true },
      { ctrlKey: true, metaKey: true },
    ]) expect(press({ ...chord, ...guard }).preventDefault).not.toHaveBeenCalled();
    dialogs.push({ getClientRects: () => [{}], visibility: "visible" });
    expect(press(chord).preventDefault).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([["MacIntel", "metaKey"], ["Win32", "ctrlKey"]])("opens timecode with modified G on %s", (platform, modifier) => {
    const { press, actions } = setup({ platform });
    const goToTimecode = vi.fn();
    const cyclePreviewGuide = vi.fn();
    Object.assign(actions, { goToTimecode, cyclePreviewGuide });
    expect(press({ key: "g", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
    expect(goToTimecode).toHaveBeenCalledOnce();
    expect(cyclePreviewGuide).not.toHaveBeenCalled();
    const playback = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback");
    expect(playback?.items.find(item => item.id === "goToTimecode")).toMatchObject({
      label: "タイムコードへ移動", keysApple: ["⌘G"], keysOther: ["Ctrl+G"],
    });
  });

  it("keeps G separate from navigation commands and modified browser shortcuts", () => {
    const { press, actions } = setup();
    const cyclePreviewGuide = vi.fn();
    const fitTimelineZoom = vi.fn();
    Object.assign(actions, { cyclePreviewGuide, fitTimelineZoom });
    press({ key: "g" });
    expect(fitTimelineZoom).not.toHaveBeenCalled();
    press({ key: "Z", shiftKey: true });
    expect(fitTimelineZoom).toHaveBeenCalledOnce();
    for (const modifier of ["shiftKey", "ctrlKey", "metaKey"]) {
      expect(press({ key: "g", [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(cyclePreviewGuide).toHaveBeenCalledOnce();
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === "cyclePreviewGuide")).toMatchObject({
      label: "プレビューガイドを切替", keysApple: ["G"], keysOther: ["G"],
    });
  });

  it.each([
    ["\\", "\\"],
    ["¥", "¥"],
    ["\\", "¥"],
    ["¥", "\\"],
  ])("consumes color compare repeats for %j until keyup reports %j", (key, releaseKey) => {
    const { press, release, actions } = setup();
    const cycleColorCompare = vi.fn();
    Object.assign(actions, { cycleColorCompare });
    const repeat = { key, repeat: true };

    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    release(releaseKey);
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(cycleColorCompare).toHaveBeenCalledOnce();
  });

  it.each(["MacIntel", "Win32"])("leaves modified yen presses, including macOS Option+Y, unhandled on %s", platform => {
    const { press, actions } = setup({ platform });
    const cycleColorCompare = vi.fn();
    Object.assign(actions, { cycleColorCompare });

    for (const modifier of ["altKey", "ctrlKey", "metaKey"]) {
      const chord = { key: "¥", [modifier]: true };
      expect(press(chord).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(cycleColorCompare).not.toHaveBeenCalled();
  });

  it("displays color compare after the preview guide in navigation help", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items).toBeDefined();
    const items = navigation?.items ?? [];
    const guideIndex = items.findIndex(item => item.id === "cyclePreviewGuide");
    expect(guideIndex).toBeGreaterThanOrEqual(0);
    expect(items[guideIndex + 1]).toMatchObject({
      id: "cycleColorCompare", label: "カラー比較（適用前／分割）を切替", keysApple: ["\\"], keysOther: ["\\"],
    });
  });

  it.each(["MacIntel", "Win32"])("toggles fullscreen preview on each unmodified P press on %s", platform => {
    const { press, release, actions } = setup({ platform });
    const toggleFullscreenPreview = vi.fn();
    Object.assign(actions, { toggleFullscreenPreview });

    expect(press({ key: "p" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "p", repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(toggleFullscreenPreview).toHaveBeenCalledOnce();
    release("p");
    expect(press({ key: "P" }).preventDefault).toHaveBeenCalledOnce();
    expect(toggleFullscreenPreview).toHaveBeenCalledTimes(2);
  });

  it.each(["MacIntel", "Win32"])("leaves modified P presses to the browser on %s", platform => {
    const { press, actions } = setup({ platform });
    const toggleFullscreenPreview = vi.fn();
    Object.assign(actions, { toggleFullscreenPreview });

    for (const modifier of ["metaKey", "ctrlKey", "altKey", "shiftKey"]) {
      const chord = { key: modifier === "shiftKey" ? "P" : "p", [modifier]: true };
      expect(press(chord).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(toggleFullscreenPreview).not.toHaveBeenCalled();
  });

  it("displays P for fullscreen preview on Apple and other platforms", () => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === "toggleFullscreenPreview")).toMatchObject({
      label: "プレビュー全画面を切替", keysApple: ["P"], keysOther: ["P"],
    });
  });

  it.each(["MacIntel", "Win32"])("adds an adjustment layer once per unmodified Y press on %s", platform => {
    const { press, release, actions } = setup({ platform });
    const addAdjustmentLayer = vi.fn();
    Object.assign(actions, { addAdjustmentLayer });

    for (const key of ["y", "Y"]) {
      expect(press({ key, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
    }
    expect(addAdjustmentLayer).toHaveBeenCalledTimes(2);
  });

  it.each(["MacIntel", "Win32"])("leaves modified Y presses to the browser on %s", platform => {
    const { press, actions } = setup({ platform });
    const addAdjustmentLayer = vi.fn();
    Object.assign(actions, { addAdjustmentLayer });

    for (const modifier of ["metaKey", "ctrlKey", "altKey", "shiftKey"]) {
      const chord = { key: modifier === "shiftKey" ? "Y" : "y", [modifier]: true };
      expect(press(chord).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(addAdjustmentLayer).not.toHaveBeenCalled();
  });

  it.each([
    ["MacIntel", "metaKey", "ctrlKey", "Á"],
    ["MacIntel", "metaKey", "ctrlKey", "Y"],
    ["Win32", "ctrlKey", "metaKey", "Y"],
    ["Linux", "ctrlKey", "metaKey", "Y"],
  ])("dispatches Y shortcuts distinctly on %s (%s / %s, reset key %s)", (platform, modifier, otherModifier, resetKey) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      addAdjustmentLayer: () => run("add layer"),
      toggleAdjustmentPanel: () => run("toggle panel"),
      clearAllClipLabelColors: () => run("clear labels"),
      resetAllTrackPans: () => run("reset pans"),
      resetAllTrackVolumes: () => run("reset volumes"),
    });

    for (const chord of [
      { key: "y" },
      { key: "Y", shiftKey: true },
      { key: "Y", shiftKey: true, [modifier]: true },
      { key: resetKey, altKey: true, shiftKey: true },
      { key: resetKey, altKey: true, shiftKey: true, [modifier]: true },
    ]) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
    }
    expect(press({ key: "Y", shiftKey: true, [otherModifier]: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: resetKey, altKey: true, shiftKey: true, [otherModifier]: true }).preventDefault).not.toHaveBeenCalled();
    expect(run.mock.calls).toEqual([["add layer"], ["toggle panel"], ["clear labels"], ["reset pans"], ["reset volumes"]]);
  });

  it.each([
    ["resetAllTrackPans", false, "Á"],
    ["resetAllTrackPans", false, "¥"],
    ["resetAllTrackVolumes", true, "Á"],
    ["resetAllTrackVolumes", true, "¥"],
  ] as const)("consumes Apple %s repeats until keyup (Cmd=%s, key=%s)", (action, metaKey, keyup) => {
    const { actions, press, release } = setup({ platform: "MacIntel" });
    const reset = vi.fn();
    Object.assign(actions, { [action]: reset });
    const chord = { key: "Á", metaKey, altKey: true, shiftKey: true };
    const repeat = { ...chord, repeat: true };

    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
    if (keyup === "¥") release("Shift");
    expect(release(keyup, "KeyY").preventDefault).not.toHaveBeenCalled();
    expect(press(repeat).preventDefault).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledOnce();
  });

  it("displays Y for adding adjustment layers on Apple and other platforms", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "addAdjustmentLayer")).toMatchObject({
      label: "調整レイヤーを追加", keysApple: ["Y"], keysOther: ["Y"],
    });
  });

  it.each([
    ["MacIntel", "˚", "metaKey"], ["Win32", "k", "ctrlKey"], ["Linux", "k", "ctrlKey"],
  ])("keeps the transform keyframe, shuttle stop and timeline index shortcuts distinct on %s", (platform, key, modifier) => {
    const { press, release, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      toggleTransformKeyframeAtPlayhead: () => run("toggle"),
      shuttleStop: () => run("stop"),
      openTimelineIndex: () => run("index"),
    });
    const chord = { key, altKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release(key);
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    if (platform !== "MacIntel") expect(press({ key: "˚", altKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: "k" }).preventDefault).toHaveBeenCalledOnce();
    release("k");
    expect(press({ key: "k", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual([["toggle"], ["stop"], ["index"]]);
  });

  it("displays the transform keyframe shortcut in editing for both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "toggleTransformKeyframeAtPlayhead")).toMatchObject({
      label: "再生位置のキーフレームを追加／削除", keysApple: ["⌥K"], keysOther: ["Alt+K"],
      modifier: false, shift: false, alt: true,
    });
  });

  it.each([
    ["MacIntel", "\uF8FF", "˚", "metaKey"], ["Win32", "K", "k", "ctrlKey"], ["Linux", "K", "k", "ctrlKey"],
  ])("toggles volume once per press and keeps the other K shortcuts distinct on %s", (platform, key, optionKey, modifier) => {
    const { press, release, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      toggleVolumeKeyframeAtPlayhead: () => run("volume"),
      toggleTransformKeyframeAtPlayhead: () => run("transform"),
      shuttleStop: () => run("stop"),
      openTimelineIndex: () => run("index"),
    });
    const chord = { key, altKey: true, shiftKey: true };
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release(key).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    if (platform !== "MacIntel") expect(press({ ...chord, key: "\uF8FF" }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, key: "K" }).preventDefault).toHaveBeenCalledOnce();
    release("K");
    expect(press({ key: "k" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "k", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: optionKey, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual([["volume"], ["volume"], ["stop"], ["index"], ["transform"]]);
  });

  it("displays the volume keyframe shortcut in editing for both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "toggleVolumeKeyframeAtPlayhead")).toMatchObject({
      label: "再生位置の音量キーフレームを追加／削除", keysApple: ["⌥⇧K"], keysOther: ["Alt+Shift+K"],
      modifier: false, shift: true, alt: true,
    });
  });

  it("lists clearing selected keyframes immediately after toggling volume keyframes in editing", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const volumeIndex = editing?.items.findIndex(item => item.id === "toggleVolumeKeyframeAtPlayhead") ?? -1;
    expect(volumeIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[volumeIndex + 1]).toMatchObject({
      id: "clearSelectedClipKeyframes", label: "選択クリップのキーフレームを解除",
      keysApple: ["⌘⇧J"], keysOther: ["Ctrl+Shift+J"],
    });
  });

  it.each([
    ["MacIntel", "¯", "˘", "‚", "≤", "≥", "º"],
    ["Win32", "<", ">", ")", ",", ".", "0"],
  ])("keeps pan shortcuts distinct from swap, speed, label and zoom on %s",
    (platform, panLeft, panRight, panReset, swapPrev, swapNext, clearLabel) => {
      const { actions, press, release } = setup({ platform });
      const handlers = {
        panSelectedTrackLeft: vi.fn(), panSelectedTrackRight: vi.fn(), resetSelectedTrackPan: vi.fn(),
        swapClipPrev: vi.fn(), swapClipNext: vi.fn(), decreaseClipSpeed: vi.fn(), increaseClipSpeed: vi.fn(),
        clearClipLabelColor: vi.fn(), resetTimelineZoom: vi.fn(),
      };
      Object.assign(actions, handlers);
      const chords = [
        ["panSelectedTrackLeft", { key: panLeft, altKey: true, shiftKey: true }],
        ["panSelectedTrackRight", { key: panRight, altKey: true, shiftKey: true }],
        ["resetSelectedTrackPan", { key: panReset, altKey: true, shiftKey: true }],
        ["swapClipPrev", { key: swapPrev, altKey: true }],
        ["swapClipNext", { key: swapNext, altKey: true }],
        ["decreaseClipSpeed", { key: "<", shiftKey: true }],
        ["increaseClipSpeed", { key: ">", shiftKey: true }],
        ["clearClipLabelColor", { key: clearLabel, altKey: true }],
        ["resetTimelineZoom", { key: "0" }],
      ] as const;

      for (const [id, chord] of chords) {
        expect(press(chord).preventDefault).toHaveBeenCalledOnce();
        const repeat = { ...chord, repeat: true };
        expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
        release(chord.key);
        expect(press(repeat).preventDefault).not.toHaveBeenCalled();
        for (const [name, handler] of Object.entries(handlers)) {
          expect(handler).toHaveBeenCalledTimes(name === id ? 1 : 0);
          handler.mockClear();
        }
      }
    });

  it.each([
    ["MacIntel", "metaKey", "∞", "§"],
    ["MacIntel", "metaKey", "5", "6"],
    ["Win32", "ctrlKey", "5", "6"],
    ["Linux", "ctrlKey", "5", "6"],
  ] as const)("dispatches fine pan on %s with %s and keys %s/%s", (platform, modifier, left, right) => {
    const { actions, press, release } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      panSelectedTrackFineLeft: () => run("panSelectedTrackFineLeft"),
      panSelectedTrackFineRight: () => run("panSelectedTrackFineRight"),
      setClipLabelColor5: () => run("setClipLabelColor5"),
      setClipLabelColor6: () => run("setClipLabelColor6"),
    });

    for (const [key, pan, label] of [
      [left, "panSelectedTrackFineLeft", "setClipLabelColor5"],
      [right, "panSelectedTrackFineRight", "setClipLabelColor6"],
    ]) {
      const chord = { key, altKey: true, [modifier]: true };
      const repeat = { ...chord, repeat: true };
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(press(repeat).preventDefault).not.toHaveBeenCalled();
      expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(run.mock.calls).toEqual([[pan], [label]]);
      run.mockClear();
    }
  });

  it.each([
    ["MacIntel", "‰", "®"],
    ["Win32", "R", "r"],
  ])("keeps volume and mixer reset distinct from track selection, frame seek and clip actions on %s",
    (platform, mixerResetKey, speedResetKey) => {
      const { actions, press } = setup({ platform });
      const chords = [
        ["trackVolumeUp", { key: "PageUp", altKey: true, shiftKey: true }],
        ["trackVolumeDown", { key: "PageDown", altKey: true, shiftKey: true }],
        ["resetSelectedTrackMixer", { key: mixerResetKey, altKey: true, shiftKey: true }],
        ["selectPrevTrack", { key: "PageUp", altKey: true }],
        ["selectNextTrack", { key: "PageDown", altKey: true }],
        ["stepFiveFramesBackward", { key: "PageUp", shiftKey: true }],
        ["stepFiveFramesForward", { key: "PageDown", shiftKey: true }],
        ["toggleClipReverse", { key: "R", shiftKey: true }],
        ["resetClipSpeed", { key: speedResetKey, altKey: true }],
      ] as const;
      const run = vi.fn();
      for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });

      for (const [id, chord] of chords) {
        expect(press(chord).preventDefault).toHaveBeenCalledOnce();
        expect(run.mock.calls).toEqual([[id]]);
        run.mockClear();
      }
    });

  it.each([
    ["trackVolumeUp", "選択トラックの音量を10%上げる", "PgUp"],
    ["trackVolumeDown", "選択トラックの音量を10%下げる", "PgDn"],
    ["resetSelectedTrackMixer", "選択トラックのミキサーをリセット", "R"],
  ])("displays %s in editing for both platforms", (id, label, key) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [`⌥⇧${key}`], keysOther: [`Alt+Shift+${key}`],
    });
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
    ["Linux", "ctrlKey"],
  ] as const)("dispatches fine volume and existing Page shortcuts distinctly on %s", (platform, modifier) => {
    const { actions, press } = setup({ platform });
    const chords = [
      ["trackVolumeFineUp", { key: "PageUp", altKey: true, [modifier]: true }],
      ["trackVolumeFineDown", { key: "PageDown", altKey: true, [modifier]: true }],
      ["trackVolumeUp", { key: "PageUp", altKey: true, shiftKey: true }],
      ["trackVolumeDown", { key: "PageDown", altKey: true, shiftKey: true }],
      ["selectPrevTrack", { key: "PageUp", altKey: true }],
      ["selectNextTrack", { key: "PageDown", altKey: true }],
      ["stepFiveFramesBackward", { key: "PageUp", shiftKey: true }],
      ["stepFiveFramesForward", { key: "PageDown", shiftKey: true }],
      ["stepCoarseBackward", { key: "PageUp" }],
      ["stepCoarseForward", { key: "PageDown" }],
    ] as const;
    const run = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });

    for (const [id, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([[id]]);
      run.mockClear();
    }
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
    ["Linux", "ctrlKey"],
  ] as const)("dispatches track edge moves separately from other Page shortcuts on %s", (platform, modifier) => {
    const { actions, press } = setup({ platform });
    const chords = [
      ["moveSelectedTrackToTop", { key: "PageUp", altKey: true, shiftKey: true, [modifier]: true }],
      ["moveSelectedTrackToBottom", { key: "PageDown", altKey: true, shiftKey: true, [modifier]: true }],
      ["trackVolumeFineUp", { key: "PageUp", altKey: true, [modifier]: true }],
      ["trackVolumeFineDown", { key: "PageDown", altKey: true, [modifier]: true }],
      ["trackVolumeUp", { key: "PageUp", altKey: true, shiftKey: true }],
      ["trackVolumeDown", { key: "PageDown", altKey: true, shiftKey: true }],
      ["selectPrevTrack", { key: "PageUp", altKey: true }],
      ["selectNextTrack", { key: "PageDown", altKey: true }],
      ...pageSeekShortcuts.map(([id, chord]) => [id, chord] as const),
    ] as const;
    const run = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });

    for (const [id, chord] of chords) {
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([[id]]);
      run.mockClear();
    }
  });

  it("lists track edge moves immediately after adjacent track moves in editing", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const moveDownIndex = editing?.items.findIndex(item => item.id === "moveSelectedTrackDown") ?? -1;
    expect(moveDownIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items.slice(moveDownIndex + 1, moveDownIndex + 3)).toMatchObject([
      { id: "moveSelectedTrackToTop", label: "選択トラックを最上段へ移動", keysApple: ["⌘⌥⇧PgUp"], keysOther: ["Ctrl+Alt+Shift+PgUp"] },
      { id: "moveSelectedTrackToBottom", label: "選択トラックを最下段へ移動", keysApple: ["⌘⌥⇧PgDn"], keysOther: ["Ctrl+Alt+Shift+PgDn"] },
    ]);
  });

  it("lists fine volume shortcuts after the regular volume shortcuts in editing", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const trackVolumeDownIndex = editing?.items.findIndex(item => item.id === "trackVolumeDown") ?? -1;
    expect(trackVolumeDownIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items.slice(trackVolumeDownIndex + 1, trackVolumeDownIndex + 3)).toMatchObject([
      { id: "trackVolumeFineUp", label: "選択トラックの音量を2%上げる", keysApple: ["⌘⌥PgUp"], keysOther: ["Ctrl+Alt+PgUp"] },
      { id: "trackVolumeFineDown", label: "選択トラックの音量を2%下げる", keysApple: ["⌘⌥PgDn"], keysOther: ["Ctrl+Alt+PgDn"] },
    ]);
  });

  it.each([
    ["MacIntel", "metaKey", "˙", "®", "‰"],
    ["Win32", "ctrlKey", "h", "r", "R"],
  ])("dispatches marker color and each R shortcut distinctly on %s",
    (platform, modifier, colorKey, resetKey, selectedResetKey) => {
      const { actions, press } = setup({ platform });
      const chords = [
        ["cycleMarkerColorAtPlayhead", { key: colorKey, altKey: true }],
        ["resetAllTrackMixers", { key: resetKey, altKey: true, [modifier]: true }],
        ["toggleClipFlipH", { key: "h" }],
        ["toggleClipFlipV", { key: "H", shiftKey: true }],
        ["toggleClipReverse", { key: "R", shiftKey: true }],
        ["resetClipSpeed", { key: resetKey, altKey: true }],
        ["resetSelectedTrackMixer", { key: selectedResetKey, altKey: true, shiftKey: true }],
        ["selectSpeedModifiedClips", { key: selectedResetKey, altKey: true, shiftKey: true, [modifier]: true }],
      ] as const;
      const run = vi.fn();
      for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });

      for (const [id, chord] of chords) {
        expect(press(chord).preventDefault).toHaveBeenCalledOnce();
        expect(run.mock.calls).toEqual([[id]]);
        run.mockClear();
      }
    });

  it.each([
    ["cycleMarkerColorAtPlayhead", "再生位置のマーカー色を切替", "⌥H", "Alt+H"],
    ["resetAllTrackMixers", "全トラックのミキサーをリセット", "⌘⌥R", "Ctrl+Alt+R"],
  ])("displays %s in editing for both platforms", (id, label, apple, other) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [apple], keysOther: [other],
    });
  });

  it.each(["MacIntel", "Win32"])("handles JIS Alt+Shift+Digit0 and its release on %s", platform => {
    const { actions, press, release } = setup({ platform });
    const resetSelectedTrackPan = vi.fn();
    Object.assign(actions, { resetSelectedTrackPan });
    const chord = { key: "Unidentified", code: "Digit0", altKey: true, shiftKey: true };

    expect(press({ ...chord, altKey: false }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, shiftKey: false }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, code: "Digit9" }).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, key: "0" }).preventDefault).toHaveBeenCalledOnce();
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    release(chord.key, chord.code);
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(resetSelectedTrackPan).toHaveBeenCalledTimes(2);
  });

  it("keeps QWERTZ and Nordic Alt+Shift+Digit0 distinct from pan reset on Win32", () => {
    const { actions, press, release } = setup({ platform: "Win32" });
    const nudgeClipVolumeCoarseUp = vi.fn();
    const resetSelectedTrackPan = vi.fn();
    Object.assign(actions, { nudgeClipVolumeCoarseUp, resetSelectedTrackPan });
    const chord = { code: "Digit0", altKey: true, shiftKey: true };

    expect(press({ ...chord, key: "=" }).preventDefault).toHaveBeenCalledOnce();
    expect(nudgeClipVolumeCoarseUp).toHaveBeenCalledOnce();
    expect(resetSelectedTrackPan).not.toHaveBeenCalled();
    release("=", chord.code);

    expect(press({ ...chord, key: "Unidentified" }).preventDefault).toHaveBeenCalledOnce();
    expect(resetSelectedTrackPan).toHaveBeenCalledOnce();
    expect(nudgeClipVolumeCoarseUp).toHaveBeenCalledOnce();
  });

  it.each(["MacIntel", "Win32"])("keeps mixer actions distinct from resets and track toggles on %s", platform => {
    const { actions, press } = setup({ platform });
    const apple = platform === "MacIntel";
    const calls: string[] = [];
    const ids = ["soloExclusiveSelectedTrack", "clearAllTrackSolo", "toggleSelectedTrackSolo",
      "toggleMuteOtherTracks", "unmuteAllTracks", "toggleSelectedTrackMute"];
    for (const id of ids) Object.assign(actions, { [id]: () => calls.push(id) });
    for (const [key, shifted] of apple ? [["ß", "Í"], ["µ", "Â"]] : [["s", "S"], ["m", "M"]]) {
      press({ key, altKey: true, metaKey: apple, ctrlKey: !apple });
      press({ key, altKey: true });
      press({ key: shifted, altKey: true, shiftKey: true });
    }
    expect(calls).toEqual(ids);
  });

  it.each(["MacIntel", "Win32"])("keeps audio resets distinct from marker, split and capture on %s", platform => {
    const { actions, press } = setup({ platform });
    const calls: string[] = [];
    const ids = ["unmuteAllTracks", "clearAllTrackSolo", "addMarker", "toggleClipMute", "splitAtPlayhead", "captureStillFrame", "toggleFreezeFrame"];
    for (const id of ids) Object.assign(actions, { [id]: () => calls.push(id) });
    press({ key: platform === "MacIntel" ? "µ" : "m", code: "KeyM", altKey: true });
    press({ key: platform === "MacIntel" ? "ß" : "s", code: "KeyS", altKey: true });
    press({ key: "m" });
    press({ key: "M", shiftKey: true });
    press({ key: "s" });
    press({ key: "S", shiftKey: true });
    press({ key: "f" });
    expect(calls).toEqual(ids);
  });

  it("lists marker deletion in the editing shortcuts on both platforms", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "deleteMarkerAtPlayhead")).toMatchObject({
      label: "再生位置のマーカーを削除", keysApple: ["⌘⇧M"], keysOther: ["Ctrl+Shift+M"],
    });
    expect(editing?.items.find(item => item.id === "deleteMarkersInWorkArea")).toMatchObject({
      label: "イン／アウト範囲内のマーカーを一括削除", keysApple: ["⌘⌥⇧M"], keysOther: ["Ctrl+Alt+Shift+M"],
    });
  });

  it("lists the marker addition and clearing actions after work-area marker deletion", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const deleteIndex = editing?.items.findIndex(item => item.id === "deleteMarkersInWorkArea") ?? -1;
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[deleteIndex + 1]).toMatchObject({
      id: "deleteMarkersOutsideWorkArea", label: "イン／アウト範囲外のマーカーを一括削除",
      keysApple: ["⌘⌥⇧Backspace"], keysOther: ["Ctrl+Alt+Shift+Backspace"],
    });
    expect(editing?.items[deleteIndex + 2]).toMatchObject({
      id: "addMarkersAtSelectedClips", label: "選択クリップの先頭にマーカーを追加",
      keysApple: ["⌘⇧K"], keysOther: ["Ctrl+Shift+K"],
    });
    expect(editing?.items[deleteIndex + 3]).toMatchObject({
      id: "addMarkersAtWorkArea", label: "イン／アウト点にマーカーを追加",
      keysApple: ["⌘⌥⇧0"], keysOther: ["Ctrl+Alt+Shift+0"],
    });
    expect(editing?.items[deleteIndex + 4]).toMatchObject({
      id: "clearAllMarkers", label: "全マーカーを一括削除",
      keysApple: ["⌘⇧G"], keysOther: ["Ctrl+Shift+G"],
    });
  });

  it.each([
    ["MacIntel", { metaKey: true }], ["Win32", { ctrlKey: true }], ["Linux", { ctrlKey: true }],
  ] as const)("keeps outside marker deletion distinct from other Backspace shortcuts on %s", (platform, modifier) => {
    const { actions, press, release } = setup({ platform });
    const key = "Backspace";
    const chords = [
      ["deleteSelected", {}],
      ["rippleDeleteSelected", { shiftKey: true }],
      ["closeAllGaps", { altKey: true }],
      ["deleteSelectedTrack", { altKey: true, shiftKey: true }],
      ["cleanEmptyTracks", { ...modifier, altKey: true }],
      ["deleteMarkersOutsideWorkArea", { ...modifier, altKey: true, shiftKey: true }],
    ] as const;
    const run = vi.fn();
    for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
    for (const [, chord] of chords) {
      expect(press({ key, ...chord }).preventDefault).toHaveBeenCalledOnce();
      release(key);
    }
    expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
  });

  it.each([
    ["MacIntel", "Â", { metaKey: true }], ["MacIntel", "M", { metaKey: true }],
    ["Win32", "M", { ctrlKey: true }], ["Linux", "M", { ctrlKey: true }],
  ] as const)(
    "keeps marker deletion distinct from other M shortcuts on %s with %s",
    (platform, rangeKey, modifier) => {
      const { actions, press, release } = setup({ platform });
      const calls: string[] = [];
      const ids = [
        "addMarker", "toggleClipMute", "unmuteAllTracks", "toggleSelectedTrackMute",
        "toggleMuteOtherTracks", "deleteMarkerAtPlayhead", "deleteMarkersInWorkArea",
      ];
      for (const id of ids) Object.assign(actions, { [id]: () => calls.push(id) });
      const optionKey = platform === "MacIntel" ? "µ" : "m";
      const shiftedOptionKey = platform === "MacIntel" ? "Â" : "M";
      const chords = [
        { key: "m" },
        { key: "M", shiftKey: true },
        { key: optionKey, altKey: true },
        { key: shiftedOptionKey, altKey: true, shiftKey: true },
        { key: optionKey, altKey: true, ...modifier },
        { key: "M", shiftKey: true, ...modifier },
        { key: rangeKey, altKey: true, shiftKey: true, ...modifier },
      ];
      for (const chord of chords) {
        expect(press({ ...chord, code: "KeyM" }).preventDefault).toHaveBeenCalledOnce();
        release(chord.key, "KeyM");
      }
      expect(calls).toEqual(ids);
    },
  );

  it.each([
    ["M", "Â", "µ", "toggleSelectedTrackMute", "unmuteAllTracks"],
    ["S", "Í", "ß", "toggleSelectedTrackSolo", "clearAllTrackSolo"],
    ["L", "Ò", "¬", "toggleSelectedTrackLock", "unlockAllTracks"],
    ["V", "◊", "√", "toggleSelectedTrackVisibility", "showAllTracks"],
  ] as const)("routes Alt+Shift+%s separately from Alt alone on each platform", (letter, shifted, option, toggleId, resetId) => {
    for (const platform of ["MacIntel", "Win32"]) {
      const { actions, press, release } = setup({ platform });
      const toggle = vi.fn();
      const reset = vi.fn();
      Object.assign(actions, { [toggleId]: toggle, [resetId]: reset });
      const apple = platform === "MacIntel";
      const chord = { key: apple ? shifted : letter, altKey: true, shiftKey: true };
      expect(press({ key: shifted, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ ...chord, key: apple ? "ø" : shifted, code: `Key${letter}` }).preventDefault).not.toHaveBeenCalled();
      expect(toggle).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();

      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(chord.key);
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(toggle).toHaveBeenCalledOnce();
      expect(reset).not.toHaveBeenCalled();

      expect(press({ key: apple ? option : letter, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(reset).toHaveBeenCalledOnce();
      expect(toggle).toHaveBeenCalledOnce();
    }
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === toggleId)).toMatchObject({
      keysApple: [`⌥⇧${letter}`], keysOther: [`Alt+Shift+${letter}`],
    });
  });

  it.each([
    ["¬", "KeyL", ["unlockAllTracks"]],
    ["√", "KeyV", ["showAllTracks"]],
    ["√", "KeyB", ["showAllTracks"]],
    ["ø", "KeyV", []],
    ["ø", "KeyL", []],
    ["o", "KeyS", []],
    ["ø", "KeyS", []],
    ["ß", "Semicolon", ["clearAllTrackSolo"]],
    ["ß", "KeyS", ["clearAllTrackSolo"]],
    ["µ", "KeyM", ["unmuteAllTracks"]],
    ["s", "Semicolon", ["clearAllTrackSolo"]],
  ] as const)("handles macOS Option with key %s and code %s", (key, code, expected) => {
    const { actions, press } = setup({ platform: "MacIntel" });
    const calls: string[] = [];
    Object.assign(actions, {
      unlockAllTracks: () => calls.push("unlockAllTracks"),
      showAllTracks: () => calls.push("showAllTracks"),
      clearAllTrackSolo: () => calls.push("clearAllTrackSolo"),
      unmuteAllTracks: () => calls.push("unmuteAllTracks"),
    });

    const event = press({ key, code, altKey: true });
    expect(calls).toEqual(expected);
    expect(event.preventDefault).toHaveBeenCalledTimes(expected.length);
  });

  it("distinguishes Shift+S from S even with Caps Lock", () => {
    const { press, actions, release } = setup();
    const splitAtPlayhead = vi.fn();
    const captureStillFrame = vi.fn();
    Object.assign(actions, { splitAtPlayhead, captureStillFrame });
    press({ key: "S" });
    expect(splitAtPlayhead).toHaveBeenCalledOnce();
    expect(captureStillFrame).not.toHaveBeenCalled();
    release("S");
    press({ key: "s", shiftKey: true });
    expect(captureStillFrame).toHaveBeenCalledOnce();
    expect(splitAtPlayhead).toHaveBeenCalledOnce();
  });

  it.each([["MacIntel", "metaKey", "ctrlKey"], ["Win32", "ctrlKey", "metaKey"]] as const)(
    "joins through-edits with the platform modifier and keeps plain J for shuttle on %s", (platform, modifier, other) => {
      const { press, actions } = setup({ platform });
      const joinThroughEdit = vi.fn();
      const shuttleReverse = vi.fn();
      Object.assign(actions, { joinThroughEdit, shuttleReverse });

      expect(press({ key: "j", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "j", [other]: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key: "J", [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(shuttleReverse).not.toHaveBeenCalled();
      press({ key: "j" });
      expect(shuttleReverse).toHaveBeenCalledOnce();
      expect(joinThroughEdit).toHaveBeenCalledOnce();
    },
  );

  it("keeps B separate from single split, still capture, and browser chords", () => {
    const { press, actions } = setup();
    const splitAllAtPlayhead = vi.fn();
    const splitAtPlayhead = vi.fn();
    const captureStillFrame = vi.fn();
    Object.assign(actions, { splitAllAtPlayhead, splitAtPlayhead, captureStillFrame });

    expect(press({ key: "b" }).preventDefault).toHaveBeenCalledOnce();
    expect(splitAtPlayhead).not.toHaveBeenCalled();
    expect(captureStillFrame).not.toHaveBeenCalled();
    press({ key: "s" });
    press({ key: "S", shiftKey: true });
    for (const modifier of ["shiftKey", "metaKey", "ctrlKey", "altKey"]) {
      expect(press({ key: "B", [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(splitAtPlayhead).toHaveBeenCalledOnce();
    expect(captureStillFrame).toHaveBeenCalledOnce();
    expect(splitAllAtPlayhead).toHaveBeenCalledOnce();
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === "splitAllAtPlayhead")).toMatchObject({
      label: "全トラックを再生位置で分割", keysApple: ["B"], keysOther: ["B"],
    });
  });

  it.each([["MacIntel", { metaKey: true }], ["Win32", { ctrlKey: true }]] as const)(
    "keeps L, Shift+L, Alt+L, K and modified K independent on %s", (platform, modifier) => {
      const { actions, press } = setup({ platform });
      const unlockAllTracks = vi.fn();
      const shuttleForward = vi.fn();
      const toggleWorkAreaLoop = vi.fn();
      const shuttleStop = vi.fn();
      const openTimelineIndex = vi.fn();
      Object.assign(actions, { unlockAllTracks, shuttleForward, toggleWorkAreaLoop, shuttleStop, openTimelineIndex });
      const counts = () => [shuttleForward, toggleWorkAreaLoop, shuttleStop, openTimelineIndex]
        .map(action => action.mock.calls.length);

      press({ key: "L" });
      expect(counts()).toEqual([1, 0, 0, 0]);
      press({ key: "l", shiftKey: true });
      expect(counts()).toEqual([1, 1, 0, 0]);
      expect(unlockAllTracks).not.toHaveBeenCalled();
      press({ key: platform === "MacIntel" ? "¬" : "l", altKey: true });
      expect(unlockAllTracks).toHaveBeenCalledOnce();
      expect(counts()).toEqual([1, 1, 0, 0]);
      press({ key: "k" });
      expect(counts()).toEqual([1, 1, 1, 0]);
      press({ key: "K", ...modifier });
      expect(counts()).toEqual([1, 1, 1, 1]);
    },
  );

  it.each([
    ["ArrowUp", "jumpPrevEditPoint", "jumpPrevMarker"],
    ["ArrowDown", "jumpNextEditPoint", "jumpNextMarker"],
  ] as const)("uses %s for edit points and Shift for markers", (key, editPointId, markerId) => {
    const { press, actions } = setup();
    const jumpEditPoint = vi.fn();
    const jumpMarker = vi.fn();
    Object.assign(actions, { [editPointId]: jumpEditPoint, [markerId]: jumpMarker });

    expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
    expect(jumpEditPoint).toHaveBeenCalledOnce();
    expect(jumpMarker).not.toHaveBeenCalled();

    expect(press({ key, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(jumpMarker).toHaveBeenCalledOnce();
    expect(jumpEditPoint).toHaveBeenCalledOnce();
  });

  describe.each(["MacIntel", "Win32"])("keyframe shortcuts on %s", (platform) => {
    it.each([
      ["ArrowUp", "jumpPrevKeyframe", "jumpPrevEditPoint", "jumpPrevMarker", "moveClipTrackUp", "前", "↑"],
      ["ArrowDown", "jumpNextKeyframe", "jumpNextEditPoint", "jumpNextMarker", "moveClipTrackDown", "次", "↓"],
    ] as const)("uses Alt+Shift+%s once per press and preserves the other arrow shortcuts", (key, id, editId, markerId, moveId, label, arrow) => {
      const { press, release, actions } = setup({ platform });
      const jumpKeyframe = vi.fn();
      const jumpEditPoint = vi.fn();
      const jumpMarker = vi.fn();
      const moveClip = vi.fn();
      Object.assign(actions, { [id]: jumpKeyframe, [editId]: jumpEditPoint, [markerId]: jumpMarker, [moveId]: moveClip });

      const chord = { key, shiftKey: true, altKey: true };
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();

      for (const [modifiers, handler] of [
        [{}, jumpEditPoint], [{ shiftKey: true }, jumpMarker], [{ altKey: true }, moveClip],
      ] as const) {
        expect(handler).not.toHaveBeenCalled();
        expect(press({ key, ...modifiers }).preventDefault).toHaveBeenCalledOnce();
        expect(handler).toHaveBeenCalledOnce();
      }
      expect(jumpKeyframe).toHaveBeenCalledOnce();
      const playback = EDITOR_SHORTCUT_GROUPS.find((group) => group.id === "playback");
      expect(playback?.items.find((item) => item.id === id)).toMatchObject({
        label: `${label}のキーフレームへ移動`, keysApple: [`⌥⇧${arrow}`], keysOther: [`Alt+Shift+${arrow}`],
      });
    });
  });

  it.each([
    ["ArrowUp", "moveClipTrackUp", "jumpPrevEditPoint", "↑"],
    ["ArrowDown", "moveClipTrackDown", "jumpNextEditPoint", "↓"],
  ] as const)("reserves Alt+%s for track moves", (key, moveId, jumpId, arrow) => {
    const { press, actions } = setup({ platform: "Win32" });
    const move = vi.fn();
    const jump = vi.fn();
    Object.assign(actions, { [moveId]: move, [jumpId]: jump });
    press({ key, altKey: true });
    expect(jump).not.toHaveBeenCalled();
    press({ key });
    press({ key, altKey: true, shiftKey: true });
    expect(move).toHaveBeenCalledOnce();
    expect(jump).toHaveBeenCalledOnce();
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === moveId)).toMatchObject({
      keysApple: ["⌥" + arrow], keysOther: ["Alt+" + arrow],
    });
  });

  describe.each([
    ["MacIntel", { metaKey: true }],
    ["Win32", { ctrlKey: true }],
  ] as const)("track reorder shortcuts on %s", (platform, modifier) => {
    it.each([
      ["ArrowUp", "moveSelectedTrackUp", "jumpPrevEditPoint", "jumpPrevMarker", "moveClipTrackUp", "jumpPrevKeyframe", "moveClipToTopTrack", "上", "↑"],
      ["ArrowDown", "moveSelectedTrackDown", "jumpNextEditPoint", "jumpNextMarker", "moveClipTrackDown", "jumpNextKeyframe", "moveClipToBottomTrack", "下", "↓"],
    ] as const)("keeps the track and clip move chords for %s distinct from arrow navigation", (key, id, editId, markerId, clipMoveId, keyframeId, edgeMoveId, direction, arrow) => {
      const { press, release, actions } = setup({ platform });
      const reorder = vi.fn();
      const otherShortcuts = [
        { shortcutId: editId, modifiers: {}, handler: vi.fn() },
        { shortcutId: markerId, modifiers: { shiftKey: true }, handler: vi.fn() },
        { shortcutId: clipMoveId, modifiers: { altKey: true }, handler: vi.fn() },
        { shortcutId: keyframeId, modifiers: { shiftKey: true, altKey: true }, handler: vi.fn() },
        { shortcutId: edgeMoveId, modifiers: { ...modifier, altKey: true, shiftKey: true }, handler: vi.fn() },
      ];
      Object.assign(actions, Object.fromEntries(otherShortcuts.map(({ shortcutId, handler }) => [shortcutId, handler])), { [id]: reorder });

      const chord = { key, ...modifier, altKey: true };
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();

      for (const { modifiers, handler } of otherShortcuts) {
        expect(handler).not.toHaveBeenCalled();
        expect(press({ key, ...modifiers }).preventDefault).toHaveBeenCalledOnce();
        expect(handler).toHaveBeenCalledOnce();
      }
      expect(reorder).toHaveBeenCalledOnce();
      for (const { handler } of otherShortcuts) expect(handler).toHaveBeenCalledOnce();

      const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
      expect(editing?.items.find(item => item.id === id)).toMatchObject({
        label: `選択トラックを${direction}へ移動`, keysApple: [`⌘⌥${arrow}`], keysOther: [`Ctrl+Alt+${arrow}`],
      });
      expect(editing?.items.find(item => item.id === edgeMoveId)).toMatchObject({
        label: `選択クリップを最${direction}トラックへ移動`,
        keysApple: [`⌘⌥⇧${arrow}`], keysOther: [`Ctrl+Alt+Shift+${arrow}`],
      });
    });
  });

  it.each([
    [",", "≤", "swapClipPrev", "selectPrevClip"],
    [".", "≥", "swapClipNext", "selectNextClip"],
  ] as const)("keeps swapping and selection distinct for %s (Option produces %s)", (key, appleKey, swapId, selectId) => {
    for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
      const { press, actions } = setup({ platform });
      const swap = vi.fn();
      const select = vi.fn();
      Object.assign(actions, { [swapId]: swap, [selectId]: select });

      const altEvent = press({ key: platform === "MacIntel" ? appleKey : key, altKey: true });
      expect(altEvent.preventDefault).toHaveBeenCalledOnce();
      expect(swap).toHaveBeenCalledOnce();
      expect(select).not.toHaveBeenCalled();

      if (platform !== "MacIntel") {
        expect(press({ key: appleKey, altKey: true }).preventDefault).not.toHaveBeenCalled();
      }
      expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
      expect(select).toHaveBeenCalledOnce();
      expect(swap).toHaveBeenCalledOnce();
    }

    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === swapId)).toMatchObject({
      keysApple: [`⌥${key}`], keysOther: [`Alt+${key}`],
    });
  });

  describe.each([
    ["MacIntel", { metaKey: true }],
    ["Win32", { ctrlKey: true }],
  ] as const)("horizontal arrow shortcuts on %s", (platform, modifier) => {
    it.each([
      ["ArrowLeft", "←", "Backward", "stepBackward", "stepFrameBackward"],
      ["ArrowRight", "→", "Forward", "stepForward", "stepFrameForward"],
    ] as const)("keeps seek, clip nudge, and marker nudge distinct for %s", (key, arrow, direction, seek, step) => {
      const { press, release, actions } = setup({ platform });
      const run = vi.fn();
      const chords = [
        [seek, {}],
        [step, { shiftKey: true }],
        [`nudgeClipFrame${direction}`, { altKey: true }],
        [`nudgeClipCoarse${direction}`, { altKey: true, shiftKey: true }],
        [`nudgeMarkerFrame${direction}`, { ...modifier, altKey: true }],
        [`nudgeMarkerCoarse${direction}`, { ...modifier, altKey: true, shiftKey: true }],
      ] as const;
      for (const [id] of chords) Object.assign(actions, { [id]: () => run(id) });
      for (const [, modifiers] of chords) {
        expect(press({ key, ...modifiers }).preventDefault).toHaveBeenCalledOnce();
        release(key);
      }
      expect(run.mock.calls).toEqual(chords.map(([id]) => [id]));
      const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
      for (const [id, apple, other] of [
        [`nudgeClipFrame${direction}`, "⌥", "Alt+"],
        [`nudgeClipCoarse${direction}`, "⌥⇧", "Alt+Shift+"],
        [`nudgeMarkerFrame${direction}`, "⌘⌥", "Ctrl+Alt+"],
        [`nudgeMarkerCoarse${direction}`, "⌘⌥⇧", "Ctrl+Alt+Shift+"],
      ]) {
        expect(editing?.items.find(item => item.id === id)).toMatchObject({
          keysApple: [apple + arrow], keysOther: [other + arrow],
        });
      }
    });
  });

  it.each(["MacIntel", "Win32"])("preserves modified timeline keys on %s", platform => {
    const { press, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, { zoomTimelineIn: run, zoomTimelineOut: run, centerPlayhead: run, toggleSnap: run });
    for (const key of ["=", "+", "-", "c", "C", "n", "N"]) {
      for (const modifier of ["altKey", "metaKey", "ctrlKey"]) {
        expect(press({ key, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
        expect(press({ key, [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      }
      if (key !== "+") expect(press({ key, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["MacIntel", "º"],
    ["Win32", "0"],
  ])("resets timeline zoom once per plain 0 press on %s", (platform, altKeyValue) => {
    const { press, release, actions } = setup({ platform });
    const resetTimelineZoom = vi.fn();
    const clearClipLabelColor = vi.fn();
    Object.assign(actions, { resetTimelineZoom, clearClipLabelColor });

    expect(press({ key: "0" }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "0", repeat: true }).preventDefault).toHaveBeenCalledOnce();
    for (const modifier of ["metaKey", "ctrlKey", "shiftKey"]) {
      expect(press({ key: "0", [modifier]: true, repeat: true }).preventDefault).not.toHaveBeenCalled();
    }
    release("0");
    expect(press({ key: "0", repeat: true }).preventDefault).not.toHaveBeenCalled();
    for (const modifier of ["metaKey", "ctrlKey", "shiftKey"]) {
      expect(press({ key: "0", [modifier]: true }).preventDefault).not.toHaveBeenCalled();
    }

    expect(clearClipLabelColor).not.toHaveBeenCalled();
    expect(press({ key: altKeyValue, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(clearClipLabelColor).toHaveBeenCalledOnce();
    expect(resetTimelineZoom).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", "metaKey", "ctrlKey", "º", "‚"],
    ["Win32", "ctrlKey", "metaKey", "0", ")"],
    ["Linux", "ctrlKey", "metaKey", "0", ")"],
  ] as const)("dispatches the 0 shortcuts separately on %s", (platform, modifier, otherModifier, altKeyValue, shiftedKeyValue) => {
    const { press, actions } = setup({ platform });
    const run = vi.fn();
    Object.assign(actions, {
      markEntireTimeline: () => run("markEntireTimeline"),
      resetTimelineZoom: () => run("resetTimelineZoom"),
      clearClipLabelColor: () => run("clearClipLabelColor"),
      resetSelectedTrackPan: () => run("resetSelectedTrackPan"),
    });
    const altChord = { key: altKeyValue, code: "Digit0", altKey: true };
    const markChord = { ...altChord, [modifier]: true };
    const addChord = { ...markChord, key: shiftedKeyValue, shiftKey: true };
    expect(press({ ...altChord, [otherModifier]: true }).preventDefault).not.toHaveBeenCalled();
    expect(press(addChord).preventDefault).not.toHaveBeenCalled();
    Object.assign(actions, { addMarkersAtWorkArea: () => run("addMarkersAtWorkArea") });
    expect(press(addChord).preventDefault).toHaveBeenCalledOnce();
    expect(press(markChord).preventDefault).toHaveBeenCalledOnce();
    expect(press(altChord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...altChord, key: shiftedKeyValue, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "0", code: "Digit0" }).preventDefault).toHaveBeenCalledOnce();
    expect(run.mock.calls).toEqual([
      ["addMarkersAtWorkArea"], ["markEntireTimeline"], ["clearClipLabelColor"], ["resetSelectedTrackPan"], ["resetTimelineZoom"],
    ]);
  });

  it.each([["MacIntel", "metaKey"], ["Win32", "ctrlKey"], ["Linux", "ctrlKey"]] as const)(
    "adds work-area markers with JIS Digit0 on %s and releases the key by code",
    (platform, modifier) => {
      const { press, actions, release } = setup({ platform });
      const addMarkersAtWorkArea = vi.fn();
      Object.assign(actions, { addMarkersAtWorkArea });
      const chord = { key: "Unidentified", code: "Digit0", [modifier]: true, altKey: true, shiftKey: true };
      const repeat = { ...chord, repeat: true };

      expect(press({ ...chord, code: "Digit9" }).preventDefault).not.toHaveBeenCalled();
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press(repeat).preventDefault).toHaveBeenCalledOnce();
      release(chord.key, chord.code);
      expect(press(repeat).preventDefault).not.toHaveBeenCalled();
      expect(addMarkersAtWorkArea).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["zoomTimelineIn", "タイムラインを拡大", ["=", "+"]],
    ["zoomTimelineOut", "タイムラインを縮小", ["-"]],
    ["resetTimelineZoom", "タイムラインのズームを標準に戻す", ["0"]],
    ["centerPlayhead", "再生位置を中央に表示", ["C"]],
    ["selectPrevClip", "前のクリップを選択", [","]],
    ["selectNextClip", "次のクリップを選択", ["."]],
    ["toggleSnap", "スナップを切替", ["N"]],
  ] as const)("lists %s in navigation on both platforms", (id, label, keys) => {
    const navigation = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "navigation");
    expect(navigation?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: keys, keysOther: keys, modifier: false, shift: false, alt: false,
    });
  });

  it.each([
    ["{", "[", "jumpSelectedClipStart", "alignClipStartToPlayhead"],
    ["}", "]", "jumpSelectedClipEnd", "alignClipEndToPlayhead"],
  ] as const)("uses %s for seeking and %s for alignment", (brace, bracket, jumpId, alignId) => {
    for (const platform of ["MacIntel", "Win32"]) {
      const { actions, press } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, { [jumpId]: () => run(jumpId), [alignId]: () => run(alignId) });

      expect(press({ key: brace }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: brace, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: bracket }).preventDefault).toHaveBeenCalledOnce();
      for (const modifier of ["altKey", "metaKey", "ctrlKey"]) {
        expect(press({ key: brace, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
        expect(press({ key: brace, [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      }
      expect(run.mock.calls).toEqual([[jumpId], [jumpId], [alignId]]);
    }
  });

  it.each([
    ["[", "{", "“", "”", "slipClipFrameBackward", "slipClipCoarseBackward",
      "alignClipStartToPlayhead", "jumpSelectedClipStart", "slideClipFrameBackward", "slideClipCoarseBackward"],
    ["]", "}", "‘", "’", "slipClipFrameForward", "slipClipCoarseForward",
      "alignClipEndToPlayhead", "jumpSelectedClipEnd", "slideClipFrameForward", "slideClipCoarseForward"],
  ] as const)("keeps %s chords for alignment, seeking, slip and slide distinct", (
    bracket, brace, fineQuote, coarseQuote, fineId, coarseId, alignId, jumpId, slideFineId, slideCoarseId,
  ) => {
    for (const [platform, fineKey, coarseKey] of [["MacIntel", fineQuote, coarseQuote], ["Win32", bracket, brace], ["Linux", bracket, brace]]) {
      const { actions, press, release } = setup({ platform });
      const run = vi.fn();
      for (const id of [fineId, coarseId, alignId, jumpId, slideFineId, slideCoarseId]) {
        Object.assign(actions, { [id]: () => run(id) });
      }

      expect(press({ key: bracket }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: brace }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: brace, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: fineKey, altKey: true }).preventDefault).toHaveBeenCalledOnce();
      const coarseChord = { key: coarseKey, altKey: true, shiftKey: true };
      expect(press(coarseChord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...coarseChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(coarseKey);
      expect(press({ ...coarseChord, repeat: true }).preventDefault).not.toHaveBeenCalled();

      const modifier = platform === "MacIntel" ? "metaKey" : "ctrlKey";
      expect(press({ key: fineKey, altKey: true, [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...coarseChord, [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
      expect(run.mock.calls).toEqual([[alignId], [jumpId], [jumpId], [fineId], [coarseId], [slideFineId], [slideCoarseId]]);
    }
  });

  it.each([
    ["MacIntel", "∫", "ı"],
    ["MacIntel", "b", "B"],
    ["Win32", "b", "B"],
    ["Linux", "b", "B"],
  ])("keeps all B shortcuts independent on %s (%s/%s)", (platform, key, blendKey) => {
    const { actions, press, release } = setup({ platform });
    const toggleClipAutoDuck = vi.fn();
    const cycleSelectedClipAutoDuckAmount = vi.fn();
    const splitAllAtPlayhead = vi.fn();
    const toggleMusicPanel = vi.fn();
    const cycleSelectedClipBlendMode = vi.fn();
    const selectClipsWithEffects = vi.fn();
    const clearAllClipEffects = vi.fn();
    Object.assign(actions, {
      toggleClipAutoDuck, cycleSelectedClipAutoDuckAmount, splitAllAtPlayhead,
      toggleMusicPanel, cycleSelectedClipBlendMode, selectClipsWithEffects, clearAllClipEffects,
    });

    const blendChord = { key: blendKey, altKey: true, shiftKey: true };
    expect(press(blendChord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...blendChord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release(blendKey).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...blendChord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(cycleSelectedClipBlendMode).toHaveBeenCalledOnce();
    expect(toggleClipAutoDuck).not.toHaveBeenCalled();
    expect(splitAllAtPlayhead).not.toHaveBeenCalled();
    expect(toggleMusicPanel).not.toHaveBeenCalled();

    const chord = { key, altKey: true };
    expect(press(chord).preventDefault).toHaveBeenCalledOnce();
    expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
    expect(release(key).preventDefault).not.toHaveBeenCalled();
    expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
    expect(toggleClipAutoDuck).toHaveBeenCalledOnce();
    expect(splitAllAtPlayhead).not.toHaveBeenCalled();
    expect(toggleMusicPanel).not.toHaveBeenCalled();

    expect(press({ key: "b" }).preventDefault).toHaveBeenCalledOnce();
    release("b");
    expect(press({ key: "B", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    release("B");
    const modifier = platform === "MacIntel" ? { metaKey: true } : { ctrlKey: true };
    const cycleChord = { key: "B", shiftKey: true, ...modifier };
    expect(cycleSelectedClipAutoDuckAmount).not.toHaveBeenCalled();
    expect(press(cycleChord).preventDefault).toHaveBeenCalledOnce();
    release("B");
    expect(press({ ...cycleChord, key: blendKey, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    release(blendKey);
    expect(clearAllClipEffects).not.toHaveBeenCalled();
    expect(press({ ...chord, ...modifier }).preventDefault).toHaveBeenCalledOnce();
    release(key);
    expect(splitAllAtPlayhead).toHaveBeenCalledOnce();
    expect(toggleMusicPanel).toHaveBeenCalledOnce();
    expect(toggleClipAutoDuck).toHaveBeenCalledOnce();
    expect(cycleSelectedClipAutoDuckAmount).toHaveBeenCalledOnce();
    expect(cycleSelectedClipBlendMode).toHaveBeenCalledOnce();
    expect(selectClipsWithEffects).toHaveBeenCalledOnce();
    expect(clearAllClipEffects).toHaveBeenCalledOnce();
  });

  it.each([
    ["rollEditFrameBackward", "≤", ",", false],
    ["rollEditFrameForward", "≥", ".", false],
    ["rollEditCoarseBackward", "¯", "<", true],
    ["rollEditCoarseForward", "˘", ">", true],
  ] as const)("runs %s once per press and clears ownership on keyup", (id, appleKey, otherKey, shiftKey) => {
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      const { actions, press, release } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, { [id]: run });
      const apple = platform === "MacIntel";
      const key = apple ? appleKey : otherKey;
      const chord = { key, shiftKey, altKey: true, metaKey: apple, ctrlKey: !apple };
      expect(press(chord).preventDefault).toHaveBeenCalledOnce();
      expect(press({ ...chord, repeat: true }).preventDefault).toHaveBeenCalledOnce();
      release(key);
      expect(press({ ...chord, repeat: true }).preventDefault).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["slideClipFrameBackward", "選択クリップを1フレーム左へスライド", "[", false],
    ["slideClipFrameForward", "選択クリップを1フレーム右へスライド", "]", false],
    ["slideClipCoarseBackward", "選択クリップを0.5秒左へスライド", "[", true],
    ["slideClipCoarseForward", "選択クリップを0.5秒右へスライド", "]", true],
    ["rollEditFrameBackward", "選択クリップの編集点を1フレーム左へロール", ",", false],
    ["rollEditFrameForward", "選択クリップの編集点を1フレーム右へロール", ".", false],
    ["rollEditCoarseBackward", "選択クリップの編集点を0.5秒左へロール", ",", true],
    ["rollEditCoarseForward", "選択クリップの編集点を0.5秒右へロール", ".", true],
  ] as const)("lists %s in editing with both platform labels", (id, label, key, shift) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [`⌘⌥${shift ? "⇧" : ""}${key}`], keysOther: [`Ctrl+Alt+${shift ? "Shift+" : ""}${key}`],
      modifier: true, shift, alt: true,
    });
  });

  it.each([
    ["slipClipFrameBackward", "選択クリップを1フレーム前へスリップ", "[", false],
    ["slipClipFrameForward", "選択クリップを1フレーム後へスリップ", "]", false],
    ["slipClipCoarseBackward", "選択クリップを0.5秒前へスリップ", "[", true],
    ["slipClipCoarseForward", "選択クリップを0.5秒後へスリップ", "]", true],
  ] as const)("lists %s in editing with both platform labels", (id, label, key, shift) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [`⌥${shift ? "⇧" : ""}${key}`], keysOther: [`Alt+${shift ? "Shift+" : ""}${key}`],
      modifier: false, shift, alt: true,
    });
  });

  it.each([
    ["alignClipStartToPlayhead", "[", "選択クリップの先頭を再生位置へ"],
    ["alignClipEndToPlayhead", "]", "選択クリップの末尾を再生位置へ"],
  ] as const)("lists and dispatches only plain %s on both platforms", (id, key, label) => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    expect(editing?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [key], keysOther: [key], modifier: false, shift: false, alt: false,
    });
    for (const platform of ["MacIntel", "Win32"]) {
      const { actions, press } = setup({ platform });
      const run = vi.fn();
      Object.assign(actions, { [id]: run });
      for (const modifier of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) {
        expect(press({ key, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
      }
      expect(run).not.toHaveBeenCalled();
      expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it.each(["MacIntel", "Win32"])("leaves modified work-area edit chords unhandled on %s", (platform) => {
    const { actions, press } = setup({ platform });
    const liftWorkArea = vi.fn();
    const extractWorkArea = vi.fn();
    Object.assign(actions, { liftWorkArea, extractWorkArea });
    for (const key of [";", "'"]) {
      for (const modifier of ["altKey", "metaKey", "ctrlKey"]) {
        expect(press({ key, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
        expect(press({ key, [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
      }
    }
    expect(liftWorkArea).not.toHaveBeenCalled();
    expect(extractWorkArea).not.toHaveBeenCalled();
  });

  it.each([
    ["MacIntel", "metaKey", [";", "…"], ["'", "æ"]],
    ["Win32", "ctrlKey", [";"], ["'"]],
  ] as const)("dispatches gap shortcuts with their assigned modifiers on %s", (platform, modifier, prevKeys, nextKeys) => {
    const { actions, press } = setup({ platform });
    const jumpPrevGap = vi.fn();
    const jumpNextGap = vi.fn();
    const closeGapAtPlayhead = vi.fn();
    const liftWorkArea = vi.fn();
    const extractWorkArea = vi.fn();
    Object.assign(actions, { jumpPrevGap, jumpNextGap, closeGapAtPlayhead, liftWorkArea, extractWorkArea });

    for (const key of [...prevKeys, ...nextKeys]) {
      expect(press({ key, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    }
    expect(press({ key: ";", [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: ";", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
    expect(jumpPrevGap).toHaveBeenCalledTimes(prevKeys.length);
    expect(jumpNextGap).toHaveBeenCalledTimes(nextKeys.length);
    expect(closeGapAtPlayhead).toHaveBeenCalledOnce();
    expect(liftWorkArea).not.toHaveBeenCalled();
    expect(extractWorkArea).not.toHaveBeenCalled();
    for (const shiftKey of [false, true]) {
      expect(press({ key: ";", shiftKey }).preventDefault).toHaveBeenCalledOnce();
      expect(press({ key: "'", shiftKey }).preventDefault).toHaveBeenCalledOnce();
    }
    expect(liftWorkArea).toHaveBeenCalledTimes(2);
    expect(extractWorkArea).toHaveBeenCalledTimes(2);
    expect(jumpPrevGap).toHaveBeenCalledTimes(prevKeys.length);
    expect(jumpNextGap).toHaveBeenCalledTimes(nextKeys.length);
    expect(closeGapAtPlayhead).toHaveBeenCalledOnce();
  });

  it.each([
    ["MacIntel", "metaKey", "…"],
    ["Win32", "ctrlKey", ";"],
    ["Linux", "ctrlKey", ";"],
  ])("distinguishes the selected-track shortcut from other semicolon shortcuts on %s", (platform, modifier, altKeyOutput) => {
    const { actions, press } = setup({ platform });
    const called = vi.fn();
    Object.assign(actions, {
      closeSelectedTrackGaps: () => called("closeSelectedTrackGaps"),
      closeGapAtPlayhead: () => called("closeGapAtPlayhead"),
      jumpPrevGap: () => called("jumpPrevGap"),
      liftWorkArea: () => called("liftWorkArea"),
    });

    expect(press({ key: altKeyOutput, [modifier]: true, altKey: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(press({ key: altKeyOutput, [modifier]: true, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: ";", [modifier]: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: altKeyOutput, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: ";" }).preventDefault).toHaveBeenCalledOnce();
    expect(called.mock.calls).toEqual([
      ["closeSelectedTrackGaps"], ["closeGapAtPlayhead"], ["jumpPrevGap"], ["liftWorkArea"],
    ]);
  });

  it("lists the selected-track shortcut after the playhead shortcut with both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const playheadIndex = editing?.items.findIndex(item => item.id === "closeGapAtPlayhead") ?? -1;
    expect(playheadIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[playheadIndex + 1]).toMatchObject({
      id: "closeSelectedTrackGaps", label: "選択トラックの空白をすべて詰める",
      keysApple: ["⌘⌥;"], keysOther: ["Ctrl+Alt+;"], modifier: true, shift: false, alt: true,
    });
  });

  it.each([
    ["MacIntel", "metaKey", "æ"],
    ["Win32", "ctrlKey", "'"],
    ["Linux", "ctrlKey", "'"],
  ])("distinguishes the work-area gap shortcut from other apostrophe shortcuts on %s", (platform, modifier, altKeyOutput) => {
    const { actions, press } = setup({ platform });
    const called = vi.fn();
    Object.assign(actions, {
      closeGapsInWorkArea: () => called("closeGapsInWorkArea"),
      jumpNextGap: () => called("jumpNextGap"),
      extractWorkArea: () => called("extractWorkArea"),
    });

    expect(press({ key: altKeyOutput, [modifier]: true, altKey: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: altKeyOutput, [modifier]: true, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: altKeyOutput, altKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "'" }).preventDefault).toHaveBeenCalledOnce();
    expect(called.mock.calls).toEqual([
      ["closeGapsInWorkArea"], ["closeGapsInWorkArea"], ["jumpNextGap"], ["extractWorkArea"],
    ]);
  });

  it("lists the work-area gap shortcut after the selected-track shortcut with both platform labels", () => {
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const selectedIndex = editing?.items.findIndex(item => item.id === "closeSelectedTrackGaps") ?? -1;
    expect(selectedIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[selectedIndex + 1]).toMatchObject({
      id: "closeGapsInWorkArea", label: "イン／アウト範囲内の空白をすべて詰める",
      keysApple: ["⌘⌥'"], keysOther: ["Ctrl+Alt+'"], modifier: true, shift: false, alt: true,
    });
  });

  it("jumps to the next gap for JIS Alt+Shift+7 on Windows", () => {
    const { actions, press } = setup({ platform: "Win32" });
    const jumpNextGap = vi.fn();
    const jumpPrevGap = vi.fn();
    Object.assign(actions, { jumpNextGap, jumpPrevGap });

    const event = press({ key: "'", code: "Digit7", altKey: true, shiftKey: true });

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(jumpNextGap).toHaveBeenCalledOnce();
    expect(jumpPrevGap).not.toHaveBeenCalled();
  });

  it.each([
    ["Win32", ":", "Semicolon"],
    ["Win32", '"', "Quote"],
    ["MacIntel", "Ú", "Semicolon"],
    ["MacIntel", "Æ", "Quote"],
  ])("ignores US Alt+Shift output %s %s for gap shortcuts", (platform, key, code) => {
    const { actions, press } = setup({ platform });
    const jumpNextGap = vi.fn();
    const jumpPrevGap = vi.fn();
    Object.assign(actions, { jumpNextGap, jumpPrevGap });

    expect(press({ key, code, altKey: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(jumpNextGap).not.toHaveBeenCalled();
    expect(jumpPrevGap).not.toHaveBeenCalled();
  });

  it.each([
    ["MacIntel", "metaKey"],
    ["Win32", "ctrlKey"],
  ])("distinguishes plain, shifted, and modifier shortcuts for U and P on %s", (platform, modifier) => {
    const { press, actions } = setup({ platform });
    const toggleClipStabilize = vi.fn();
    const toggleTemplatePanel = vi.fn();
    const toggleAudioToolsPanel = vi.fn();
    const toggleFullscreenPreview = vi.fn();
    const unmuteAllClips = vi.fn();
    for (const [id] of shortcuts) Object.assign(actions, { [id]: vi.fn() });
    Object.assign(actions, {
      toggleClipStabilize, toggleTemplatePanel, toggleAudioToolsPanel, toggleFullscreenPreview, unmuteAllClips,
    });

    for (const key of ["u", "p"]) {
      expect(press({ key, [modifier]: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key }).preventDefault).toHaveBeenCalledOnce();
    }
    expect(press({ key: "P", [modifier]: true, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    expect(unmuteAllClips).not.toHaveBeenCalled();
    expect(press({ key: "U", [modifier]: true, shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(toggleClipStabilize).not.toHaveBeenCalled();
    expect(toggleTemplatePanel).not.toHaveBeenCalled();

    expect(press({ key: "U", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(press({ key: "P", shiftKey: true }).preventDefault).toHaveBeenCalledOnce();
    expect(toggleClipStabilize).toHaveBeenCalledOnce();
    expect(toggleTemplatePanel).toHaveBeenCalledOnce();
    expect(toggleAudioToolsPanel).toHaveBeenCalledOnce();
    expect(toggleFullscreenPreview).toHaveBeenCalledOnce();
    expect(unmuteAllClips).toHaveBeenCalledOnce();
  });

  it("leaves unrelated modifier combinations to the browser", () => {
    const { press, actions } = setup();
    const run = vi.fn();
    for (const [id] of shortcuts) Object.assign(actions, { [id]: run });
    const editJumpKeys = ["ArrowUp", "ArrowDown", "Home", "End"];
    for (const key of ["l", "s", "m", "Delete", "Backspace", "ArrowLeft", "ArrowRight", "?", ...editJumpKeys]) {
      expect(press({ key, metaKey: true }).preventDefault).not.toHaveBeenCalled();
      expect(press({ key, ctrlKey: true }).preventDefault).not.toHaveBeenCalled();
    }
    // Unavailable actions still belong to the browser.
    Object.assign(actions, {
      captureStillFrame: undefined, toggleClipMute: undefined, shuttleStop: undefined, rippleDeleteSelected: undefined,
      toggleMarkersPanel: undefined, joinThroughEdit: undefined, addMarkersAtSelectedClips: undefined,
    });
    expect(press({ key: "j", metaKey: true }).preventDefault).not.toHaveBeenCalled();
    for (const key of ["S", "M", "Delete", "Backspace", "k", "Home", "End"]) {
      expect(press({ key, shiftKey: true }).preventDefault).not.toHaveBeenCalled();
    }
    for (const chord of [{ key: "k" }, { key: "k", ctrlKey: true }, { key: "k", metaKey: true, shiftKey: true }]) {
      expect(press(chord).preventDefault).not.toHaveBeenCalled();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("lists each action exactly once with Japanese headings and both platform labels", () => {
    expect(EDITOR_SHORTCUT_GROUPS.map(g => g.title)).toEqual(["再生・シーク", "編集・履歴", "ナビゲーション"]);
    const items = EDITOR_SHORTCUT_GROUPS.flatMap(group => {
      expect(group.id.trim()).toBeTruthy();
      expect(group.items.length).toBeGreaterThan(0);
      return group.items;
    });
    const chords = items.flatMap(item => item.keys.flatMap(key => {
      const shifts = ["?", "+", "{", "}", ";", "'", "/", "\\"].includes(key) ? [false, true] : [item.shift];
      return shifts.map(shift => JSON.stringify([key, item.modifier, shift, item.alt]));
    }));
    expect(new Set(chords).size).toBe(chords.length);
    const ids = new Set(["togglePlay", "undo", "redo", "resetClipVolume", ...shortcuts.map(([id]) => id)]);
    expect(items.map(item => item.id).sort()).toEqual([...ids].sort());
    for (const { label, keysApple, keysOther } of items) {
      expect(label.trim()).toBeTruthy();
      expect(keysApple.length).toBeGreaterThan(0);
      expect(keysOther).toHaveLength(keysApple.length);
      for (const key of [...keysApple, ...keysOther]) expect(key.trim()).toBeTruthy();
    }
    expect(items.find(item => item.id === "rippleDeleteSelected")).toMatchObject({
      keysApple: ["⇧Backspace", "⇧Delete"], keysOther: ["Shift+Backspace", "Shift+Delete"],
    });
    expect(items.find(item => item.id === "toggleFreezeFrame")).toMatchObject({ keysApple: ["F"], keysOther: ["F"] });
    expect(items.find(item => item.id === "toggleClipFlipH")).toMatchObject({
      label: "選択クリップを左右反転", keysApple: ["H"], keysOther: ["H"],
    });
    expect(items.find(item => item.id === "toggleClipFlipV")).toMatchObject({
      label: "選択クリップを上下反転", keysApple: ["⇧H"], keysOther: ["Shift+H"],
    });
    expect(items.find(item => item.id === "toggleClipStabilize")).toMatchObject({
      label: "選択クリップの手ブレ補正を切替", keysApple: ["⇧U"], keysOther: ["Shift+U"],
    });
    const editing = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "editing");
    const enableAllClipsIndex = editing?.items.findIndex(item => item.id === "enableAllClips") ?? -1;
    expect(enableAllClipsIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[enableAllClipsIndex + 1]).toMatchObject({
      id: "unmuteAllClips", label: "ミュートした全クリップのミュートを解除",
      keysApple: ["⌘⇧U"], keysOther: ["Ctrl+Shift+U"],
    });
    expect(editing?.items[enableAllClipsIndex + 2]).toMatchObject({
      id: "resetAllClipSpeeds", label: "全クリップの速度を1.0xにリセット",
      keysApple: ["⌘⇧E"], keysOther: ["Ctrl+Shift+E"],
    });
    expect(editing?.items[enableAllClipsIndex + 3]).toMatchObject({
      id: "clearAllClipLabelColors", label: "全クリップの色ラベルを一括解除",
      keysApple: ["⌘⇧Y"], keysOther: ["Ctrl+Shift+Y"],
    });
    expect(editing?.items[enableAllClipsIndex + 4]).toMatchObject({
      id: "clearAllClipNotes", label: "全クリップのメモを一括削除",
      keysApple: ["⌘⌥L"], keysOther: ["Ctrl+Alt+L"],
    });
    expect(editing?.items[enableAllClipsIndex + 5]).toMatchObject({
      id: "clearAllClipKeyframes", label: "全クリップのキーフレームを一括解除",
      keysApple: ["⌘⌥K"], keysOther: ["Ctrl+Alt+K"],
    });
    expect(editing?.items[enableAllClipsIndex + 6]).toMatchObject({
      id: "clearAllClipMasks", label: "全クリップのマスクを一括解除",
      keysApple: ["⌘⌥O"], keysOther: ["Ctrl+Alt+O"],
    });
    expect(editing?.items[enableAllClipsIndex + 7]).toMatchObject({
      id: "clearAllClipEffects", label: "全クリップのエフェクト・合成を一括リセット",
      keysApple: ["⌘⌥B"], keysOther: ["Ctrl+Alt+B"],
    });
    expect(items.find(item => item.id === "toggleTemplatePanel")).toMatchObject({
      label: "テンプレートパネルを開閉", keysApple: ["⇧P"], keysOther: ["Shift+P"],
    });
    expect(items.find(item => item.id === "toggleClipReverse")).toMatchObject({
      label: "選択クリップの逆再生を切替", keysApple: ["⇧R"], keysOther: ["Shift+R"],
    });
    expect(items.find(item => item.id === "resetClipSpeed")).toMatchObject({
      label: "選択クリップの速度を1.0xにリセット", keysApple: ["⌥R"], keysOther: ["Alt+R"],
    });
    expect(items.find(item => item.id === "toggleClipMute")).toMatchObject({ keysApple: ["⇧M"], keysOther: ["Shift+M"] });
    expect(items.find(item => item.id === "toggleClipAudioFade")).toMatchObject({
      label: "選択クリップの音声フェードを切替", keysApple: ["⇧D"], keysOther: ["Shift+D"],
    });
    const toggleClipAudioFadeIndex = editing?.items.findIndex(item => item.id === "toggleClipAudioFade") ?? -1;
    expect(toggleClipAudioFadeIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[toggleClipAudioFadeIndex + 1]).toMatchObject({
      id: "cycleSelectedClipAudioFadeDuration", label: "選択クリップの音声フェード長を切替",
      keysApple: ["⌘⇧F"], keysOther: ["Ctrl+Shift+F"],
    });
    expect(items.find(item => item.id === "toggleClipAutoDuck")).toMatchObject({
      label: "選択クリップのオートダッキングを切替", keysApple: ["⌥B"], keysOther: ["Alt+B"],
    });
    const toggleClipAutoDuckIndex = editing?.items.findIndex(item => item.id === "toggleClipAutoDuck") ?? -1;
    expect(toggleClipAutoDuckIndex).toBeGreaterThanOrEqual(0);
    expect(editing?.items[toggleClipAutoDuckIndex + 1]).toMatchObject({
      id: "cycleSelectedClipAutoDuckAmount", label: "選択クリップのオートダッキング量を切替",
      keysApple: ["⌘⇧B"], keysOther: ["Ctrl+Shift+B"],
    });
    expect(items.find(item => item.id === "cycleSelectedClipBlendMode")).toMatchObject({
      label: "選択クリップの合成モードを切替", keysApple: ["⌥⇧B"], keysOther: ["Alt+Shift+B"],
    });
    expect(items.find(item => item.id === "cycleSelectedClipBlur")).toMatchObject({
      label: "選択クリップのぼかし・モザイクを切替", keysApple: ["⌥J"], keysOther: ["Alt+J"],
    });
    expect(items.find(item => item.id === "cycleSelectedClipBlurIntensity")).toMatchObject({
      label: "選択クリップのぼかし・モザイク強度を切替", keysApple: ["⌥⇧J"], keysOther: ["Alt+Shift+J"],
    });
    expect(items.find(item => item.id === "toggleSelectedClipBlurTarget")).toMatchObject({
      label: "選択クリップのぼかし範囲（全体／マスク）を切替", keysApple: ["⌘⌥J"], keysOther: ["Ctrl+Alt+J"],
    });
    expect(items.find(item => item.id === "unmuteAllTracks")).toMatchObject({ keysApple: ["⌥M"], keysOther: ["Alt+M"] });
    expect(items.find(item => item.id === "unlockAllTracks")).toMatchObject({
      label: "全トラックのロックを解除", keysApple: ["⌥L"], keysOther: ["Alt+L"],
    });
    expect(items.find(item => item.id === "showAllTracks")).toMatchObject({ keysApple: ["⌥V"], keysOther: ["Alt+V"] });
    expect(items.find(item => item.id === "copyClipAttributes")).toMatchObject({
      label: "選択クリップの属性をコピー", keysApple: ["⌘⇧C"], keysOther: ["Ctrl+Shift+C"],
    });
    expect(items.find(item => item.id === "pasteClipAttributes")).toMatchObject({
      label: "コピーした属性をペースト", keysApple: ["⌘⇧V"], keysOther: ["Ctrl+Shift+V"],
    });
    expect(items.find(item => item.id === "resetClipTransform")).toMatchObject({
      label: "選択クリップの変形・反転・クロップをリセット", keysApple: ["⌥⇧X"], keysOther: ["Alt+Shift+X"],
    });
    expect(items.find(item => item.id === "resetClipAudio")).toMatchObject({
      label: "選択クリップの音声属性をリセット", keysApple: ["⌥⇧A"], keysOther: ["Alt+Shift+A"],
    });
    expect(items.find(item => item.id === "resetClipEffects")).toMatchObject({
      label: "選択クリップのエフェクト・合成をリセット", keysApple: ["⌥⇧E"], keysOther: ["Alt+Shift+E"],
    });
    expect(items.find(item => item.id === "resetClipTransition")).toMatchObject({
      label: "選択クリップのトランジションをリセット", keysApple: ["⌥⇧T"], keysOther: ["Alt+Shift+T"],
    });
    expect(items.find(item => item.id === "resetClipMasks")).toMatchObject({
      label: "選択クリップのマスクをリセット", keysApple: ["⌥⇧F"], keysOther: ["Alt+Shift+F"],
    });
    expect(items.find(item => item.id === "jumpWorkAreaIn")).toMatchObject({ keysApple: ["⇧I"], keysOther: ["Shift+I"] });
    expect(items.find(item => item.id === "jumpWorkAreaOut")).toMatchObject({ keysApple: ["⇧O"], keysOther: ["Shift+O"] });
    expect(items.find(item => item.id === "selectClipsInWorkArea")).toMatchObject({ keysApple: ["⇧A"], keysOther: ["Shift+A"] });
    expect(items.find(item => item.id === "selectActiveTrackClips")).toMatchObject({
      label: "選択中トラックのクリップを全選択", keysApple: ["⌘⇧A"], keysOther: ["Ctrl+Shift+A"],
    });
    expect(items.find(item => item.id === "invertClipSelection")).toMatchObject({
      label: "クリップの選択を反転", keysApple: ["⌘⇧I"], keysOther: ["Ctrl+Shift+I"],
    });
    expect(items.find(item => item.id === "clearAllTrackSolo")).toMatchObject({ keysApple: ["⌥S"], keysOther: ["Alt+S"] });
    expect(items.find(item => item.id === "openTimelineIndex")).toMatchObject({ keysApple: ["⌘K"], keysOther: ["Ctrl+K"] });
    expect(items.find(item => item.id === "toggleWorkAreaLoop")).toMatchObject({ keysApple: ["⇧L"], keysOther: ["Shift+L"] });
  });

  it.each(pageSeekShortcuts)("lists %s with its playback label and platform keys", (id, _chord, label, apple, other) => {
    const playback = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback");
    expect(playback?.items.find(item => item.id === id)).toMatchObject({
      label, keysApple: [apple], keysOther: [other],
    });
  });

  it.each([
    ["jumpPrevEditPoint", "↑"], ["jumpNextEditPoint", "↓"],
    ["jumpTimelineStart", "Home"], ["jumpTimelineEnd", "End"],
    ["jumpSelectedClipStart", "{"], ["jumpSelectedClipEnd", "}"],
  ])("lists %s in playback shortcuts with label %s", (id, key) => {
    const playback = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback");
    expect(playback?.items.find(item => item.id === id)).toMatchObject({ keysApple: [key], keysOther: [key] });
  });

  it("lists the midpoint shortcut in playback with both platform labels", () => {
    const playback = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback");
    expect(playback?.items.find(item => item.id === "jumpSelectedClipMidpoint")).toMatchObject({
      label: "選択クリップの中央へ移動", keysApple: ["⌥/"], keysOther: ["Alt+/"],
    });
  });

  it("lists the marker interval shortcut after mark selection with both platform labels", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback")?.items ?? [];
    const selectionIndex = items.findIndex(item => item.id === "markSelection");
    expect(selectionIndex).toBeGreaterThanOrEqual(0);
    expect(items[selectionIndex + 1]).toMatchObject({
      id: "markBetweenMarkers",
      label: "前後のマーカー間をイン／アウトに設定",
      keysApple: ["⌘⌥/"],
      keysOther: ["Ctrl+Alt+/"],
    });
  });

  it("lists the entire timeline shortcut after the marker interval shortcut", () => {
    const items = EDITOR_SHORTCUT_GROUPS.find(group => group.id === "playback")?.items ?? [];
    const markerIndex = items.findIndex(item => item.id === "markBetweenMarkers");
    expect(markerIndex).toBeGreaterThanOrEqual(0);
    expect(items[markerIndex + 1]).toMatchObject({
      id: "markEntireTimeline",
      label: "タイムライン全体をイン／アウトに設定",
      keysApple: ["⌘⌥0"],
      keysOther: ["Ctrl+Alt+0"],
    });
  });
});
