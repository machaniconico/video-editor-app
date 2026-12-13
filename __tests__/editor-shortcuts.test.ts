import { describe, it, expect, vi } from "vitest";
import { listenForEditorShortcuts, type EditorShortcutActions } from "../lib/editor-shortcuts";

function setup({ platform = "MacIntel", canUndo = true, canRedo = true } = {}) {
  const body = { isContentEditable: false };
  const documentElement = { isContentEditable: false };
  const dialogs: { getClientRects: () => unknown[]; visibility: string }[] = [];
  const listeners = new Map<string, (e: KeyboardEvent) => void>();
  const win = {
    navigator: { platform },
    document: { body, documentElement, querySelectorAll: () => dialogs },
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
  const release = (key: string) => {
    const event = { key, preventDefault: vi.fn() };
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
