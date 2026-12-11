// Web keyboard shortcuts of the editor screen: Space = play/pause,
// Cmd+Z / Cmd+Shift+Z (Apple) or Ctrl+Z / Ctrl+Shift+Z (others) = undo / redo.

export interface EditorShortcutActions {
  togglePlay: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}

const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

function hasVisibleDialog(win: Window): boolean {
  return Array.from(win.document.querySelectorAll(DIALOG_SELECTOR)).some(
    (el) => el.getClientRects().length > 0 && win.getComputedStyle(el).visibility !== "hidden",
  );
}

/**
 * Listens in the bubble phase, so element handlers run first and can claim a key with
 * preventDefault. `getActions` returns null while there is nothing to edit.
 * Returns the unsubscribe function.
 */
export function listenForEditorShortcuts(win: Window, getActions: () => EditorShortcutActions | null): () => void {
  const isApple = /^(Mac|iPhone|iPad|iPod)/.test(win.navigator.platform);
  // Keys whose current press ran a shortcut. Only their repeats are consumed.
  const ownedKeys = new Set<string>();

  const onKeyDown = (event: KeyboardEvent) => {
    const key = event.key.toLowerCase();
    // A new press starts unowned, even if the previous keyup never arrived (macOS drops it
    // while Cmd is held).
    if (!event.repeat) ownedKeys.delete(key);

    // keyCode 229: some browsers report IME keys this way without setting isComposing.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey) return;

    const isSpace = event.key === " " && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    const isHistory =
      key === "z" &&
      (isApple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
    if (!isSpace && !isHistory) return;

    // A focused element owns its keys (inputs, editable content, pressables with or without
    // a role, dialog controls), so only act when the page itself is the target.
    const target = event.target as HTMLElement | null;
    if (target !== win.document.body && target !== win.document.documentElement) return;
    if (target?.isContentEditable || hasVisibleDialog(win)) return;

    const actions = getActions();
    if (!actions) return;

    // Repeats never run an action. An owned press stays consumed so that holding it neither
    // scrolls the page nor reaches the browser's own undo once history runs out.
    if (event.repeat) {
      if (ownedKeys.has(key)) event.preventDefault();
      return;
    }

    if (isHistory && !(event.shiftKey ? actions.canRedo : actions.canUndo)) return;
    ownedKeys.add(key);
    event.preventDefault();
    if (isSpace) actions.togglePlay();
    else if (event.shiftKey) actions.redo();
    else actions.undo();
  };

  // Ownership follows the physical key, so releasing only Cmd/Ctrl keeps a held Z owned.
  const onKeyUp = (event: KeyboardEvent) => {
    ownedKeys.delete(event.key.toLowerCase());
  };
  // Keys released while the window is in the background send no keyup.
  const onBlur = () => ownedKeys.clear();

  win.addEventListener("keydown", onKeyDown);
  // Capture phase: see the release even if an element stops propagation.
  win.addEventListener("keyup", onKeyUp, true);
  win.addEventListener("blur", onBlur);
  return () => {
    win.removeEventListener("keydown", onKeyDown);
    win.removeEventListener("keyup", onKeyUp, true);
    win.removeEventListener("blur", onBlur);
  };
}
