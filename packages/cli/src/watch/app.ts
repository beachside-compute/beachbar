import type { CliRenderer } from "@opentui/core";

import { safeText } from "./cells";
import type { KeyResult, WatchController, WatchIntent } from "./controller";
import type { StatusReporter } from "./program-status";
import { BUILT_IN_THEMES, loadTheme, terminalTheme, type Theme } from "./theme";
import type { ThemePicker } from "./ui/presentation";
import { constrainPaneSelections } from "./ui/pointer";
import { themeColor } from "./ui/styled";
import { WatchWorkspace } from "./ui/workspace";

/** OpenTUI, loaded only when `beachbar watch` runs. */
export type OpenTui = typeof import("@opentui/core");

export interface Mounted {
  redraw(): void;
}

interface MountOptions {
  copy?: (text: string) => boolean;
  onControllerChange?: () => void;
  followTerminalPalette?: boolean;
}

export function mount(
  tui: OpenTui,
  renderer: CliRenderer,
  controller: WatchController,
  startupTheme: Theme,
  status: StatusReporter | null,
  onQuit: () => void,
  options: MountOptions = {},
): Mounted {
  let theme = startupTheme;
  let picker: ThemePicker | undefined;
  let closed = false;

  const names = BUILT_IN_THEMES.includes(startupTheme.name)
    ? BUILT_IN_THEMES
    : [...BUILT_IN_THEMES, startupTheme.name];

  const watchIntent = (intent: WatchIntent): void => {
    if (
      picker !== undefined &&
      (intent.kind === "overlay-dismiss" ||
        (intent.kind === "command" && intent.command.kind === "escape"))
    ) {
      picker = undefined;
      redraw();

      return;
    }

    void Promise.resolve(controller.dispatch(intent)).then(handleKeyResult);
  };

  if (renderer.useMouse) constrainPaneSelections(tui, renderer);

  const workspace = new WatchWorkspace(
    tui,
    renderer,
    controller,
    (value) => {
      controller.updateInput(value);

      if (workspace.editor?.kind === "jump") redraw();
    },
    watchIntent,
  );

  const applyTheme = (next: Theme): void => {
    theme = next;
    renderer.setBackgroundColor(themeColor(tui, next.styles.text.bg, true));
    renderer.setSelectionColors(
      themeColor(tui, next.styles.selected.bg, true),
      themeColor(tui, next.styles.selected.fg),
    );
  };

  applyTheme(startupTheme);

  const redraw = (): void => {
    if (closed || renderer.isDestroyed) return;

    if (controller.signedOut) picker = undefined;

    workspace.update(theme, picker);
    const tab = controller.tabStatus();

    status?.(tab.state, tab.message, tab.board, tab.title);
  };

  const handleKeyResult = (result: KeyResult): void => {
    if (result === "quit") {
      closed = true;
      onQuit();
    } else if (result === "redraw") {
      redraw();
    }
  };

  const onPalette = (colors: Awaited<ReturnType<CliRenderer["getPalette"]>>): void => {
    if (closed || renderer.isDestroyed || theme.name !== "terminal") return;

    const resolved = terminalTheme(colors);

    if (resolved === null) return;

    applyTheme(resolved);
    redraw();
  };

  const readPalette = (): void => {
    if (!options.followTerminalPalette) return;

    renderer.clearPaletteCache();
    void renderer.getPalette({ size: 16, timeout: 650 }).then(onPalette, () => {
      // The indexed terminal theme remains usable when palette queries aren't supported.
    });
  };

  const themeKey = (name: string, toggle: boolean): void => {
    if (picker === undefined) {
      const editor = workspace.editor;

      if (editor !== undefined) controller.updateInput(editor.widget.plainText);

      picker = { names, active: theme.name, index: names.indexOf(theme.name) };
    } else if (toggle || name === "escape") {
      picker = undefined;
    } else if (name === "return") {
      const choice = names[picker.index];

      if (choice !== undefined && choice !== theme.name)
        applyTheme(choice === startupTheme.name ? startupTheme : loadTheme(choice, {}));

      if (choice === "terminal") readPalette();

      picker = undefined;
    } else if (name === "up" || name === "k") {
      picker.index = Math.max(0, picker.index - 1);
    } else if (name === "down" || name === "j") {
      picker.index = Math.min(names.length - 1, picker.index + 1);
    } else {
      return;
    }

    redraw();
  };

  renderer.keyInput.on("keypress", (key) => {
    if (closed) return;

    let name = key.sequence === "?" || (key.name === "/" && key.shift) ? "?" : key.name;

    if (name === "enter" || name === "kpenter") name = "return";

    if (key.shift && !key.ctrl && /^[a-z]$/.test(name)) name = name.toUpperCase();

    const themeShortcut = key.ctrl && !key.shift && !key.meta && name === "t";

    if (!controller.signedOut && (picker !== undefined || themeShortcut)) {
      key.preventDefault();

      if (key.ctrl && name === "c") handleKeyResult("quit");
      else themeKey(name, themeShortcut);

      return;
    }

    const editor = workspace.editor;
    const selected = renderer.getSelection()?.getSelectedText();
    const { state } = controller;

    const modal =
      state.confirmation !== null ||
      state.helpScroll !== null ||
      state.action !== null ||
      state.assign !== null ||
      state.jump !== null;

    const copyKey = editor === undefined && !key.ctrl && !key.meta && name === "y";
    const copySelection = selected && name.toLowerCase() === "c" && (key.ctrl || key.meta);

    if (!controller.signedOut && !modal && (copyKey || copySelection)) {
      const text = selected || controller.copyText();
      key.preventDefault();

      if (
        text &&
        (options.copy ?? ((value) => renderer.copyToClipboardOSC52(value)))(safeText(text))
      ) {
        controller.state.notice = "copied";
        redraw();
      }

      return;
    }

    if (editor !== undefined) {
      const common = name === "escape" || name === "tab" || (key.ctrl && name === "c");

      const jumpKey =
        editor.kind === "jump" &&
        (name === "up" ||
          name === "down" ||
          name === "pageup" ||
          name === "pagedown" ||
          name === "return" ||
          (name === "t" &&
            !key.ctrl &&
            !key.shift &&
            !key.meta &&
            controller.state.jump?.resultsFocused));

      const send = editor.kind === "composer" && name === "return" && !key.shift;

      if (!common && !jumpKey && !send) return;

      if (send) {
        key.preventDefault();
        void controller.submit(editor.widget.plainText).then(handleKeyResult);

        return;
      }
    }

    key.preventDefault();
    void controller.key(name, key.ctrl, key.shift).then(handleKeyResult);
  });

  const previousChange = controller.onChange;

  const controllerChanged = () => {
    options.onControllerChange?.();
    redraw();
  };

  controller.onChange = controllerChanged;
  renderer.on("resize", redraw);

  if (options.followTerminalPalette) renderer.on("palette", onPalette);

  renderer.once("destroy", () => {
    closed = true;
    renderer.off("resize", redraw);
    renderer.off("palette", onPalette);

    if (controller.onChange === controllerChanged) controller.onChange = previousChange;
  });
  redraw();

  if (startupTheme.name === "terminal") readPalette();

  return { redraw };
}
