import { describe, expect, it } from "vite-plus/test";

import { surfaceShortcutActionForKey } from "./RightPanelTabs";

function shortcutEvent(
  key: string,
  overrides: Partial<Parameters<typeof surfaceShortcutActionForKey>[1]> = {},
): Parameters<typeof surfaceShortcutActionForKey>[1] {
  return {
    key,
    altKey: false,
    ctrlKey: false,
    defaultPrevented: false,
    isComposing: false,
    metaKey: false,
    ...overrides,
  };
}

describe("surface shortcuts", () => {
  const actions = [
    { shortcut: "B", available: true, label: "Browser" },
    { shortcut: "D", available: false, label: "Diff" },
    { shortcut: "T", available: true, label: "Terminal" },
    { shortcut: "M", available: true, label: "Device" },
  ] as const;

  it("matches available surface shortcuts only with Alt", () => {
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("b", { altKey: true }))).toBe(
      actions[0],
    );
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("B", { altKey: true }))).toBe(
      actions[0],
    );
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("b"))).toBeNull();
  });

  it("does not activate unavailable surfaces", () => {
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("d", { altKey: true }))).toBeNull();
  });

  it("leaves modified, composing, and already-handled key events alone", () => {
    expect(
      surfaceShortcutActionForKey(actions, shortcutEvent("b", { altKey: true, metaKey: true })),
    ).toBeNull();
    expect(
      surfaceShortcutActionForKey(actions, shortcutEvent("b", { altKey: true, isComposing: true })),
    ).toBeNull();
    expect(
      surfaceShortcutActionForKey(
        actions,
        shortcutEvent("b", { altKey: true, defaultPrevented: true }),
      ),
    ).toBeNull();
  });
});
