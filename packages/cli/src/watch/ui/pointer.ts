import type {
  CliRenderer,
  MouseEvent,
  RenderContext,
  Renderable,
  ViewportBounds,
} from "@opentui/core";

import type { OpenTui } from "./styled";

interface Press {
  target: Renderable;
  x: number;
  y: number;
}

export interface SelectionScope {
  bounds: () => ViewportBounds;
  container: Renderable;
}

interface ActiveSelection {
  scope: SelectionScope;
  selection: NonNullable<ReturnType<RenderContext["getSelection"]>>;
}

const presses = new WeakMap<RenderContext, Press>();
const activeSelections = new WeakMap<RenderContext, ActiveSelection>();
const constrained = new WeakSet<CliRenderer>();

function modified(event: MouseEvent): boolean {
  return event.modifiers.shift || event.modifiers.alt || event.modifiers.ctrl;
}

/** OpenTUI expands a drag's selection container as it crosses renderables. Keep it in its pane. */
export function constrainPaneSelections(tui: OpenTui, renderer: CliRenderer): void {
  if (constrained.has(renderer)) return;

  constrained.add(renderer);

  const clamp = (event: MouseEvent): void => {
    if (event.button !== tui.MouseButton.LEFT) return;

    const active = activeSelections.get(renderer);

    if (active === undefined || renderer.getSelection() !== active.selection) return;

    const { x, y, width, height } = active.scope.bounds();

    if (width < 1 || height < 1) return;

    const col = Math.min(x + width - 1, Math.max(x, event.x));
    const row = Math.min(y + height - 1, Math.max(y, event.y));

    if (col !== event.x || row !== event.y) {
      for (let target = event.target; target !== null; target = target.parent) {
        if (!(target instanceof tui.ScrollBoxRenderable)) continue;

        if (target !== active.scope.container) target.stopAutoScroll();
        break;
      }

      renderer.updateSelection(active.scope.container, col, row);
    }
  };

  renderer.root.onMouseDrag = clamp;
  renderer.root.onMouseUp = (event) => {
    clamp(event);

    if (event.button === tui.MouseButton.LEFT) activeSelections.delete(renderer);
  };
}

/** Defer activation to a plain left release and leave native text drags alone. */
export function bindClick(
  tui: OpenTui,
  renderer: RenderContext,
  target: Renderable,
  activate: (event: MouseEvent) => void,
  scope?: SelectionScope,
): void {
  const left = tui.MouseButton.LEFT;

  target.onMouseDown = (event) => {
    if (event.button !== left) return;

    event.stopPropagation();
    event.preventDefault();

    const selection = renderer.getSelection();
    activeSelections.delete(renderer);

    if (
      scope !== undefined &&
      selection?.isStart &&
      selection.anchor.x === event.x &&
      selection.anchor.y === event.y
    ) {
      activeSelections.set(renderer, { scope, selection });
    }

    if (modified(event)) presses.delete(renderer);
    else presses.set(renderer, { target, x: event.x, y: event.y });
  };

  target.onMouseDrag = (event) => {
    if (event.button === left) presses.delete(renderer);
  };

  target.onMouseUp = (event) => {
    if (event.button !== left) return;

    const press = presses.get(renderer);
    presses.delete(renderer);

    const dragged = activeSelections.get(renderer)?.selection.isStart === false;

    if (
      modified(event) ||
      press?.target !== target ||
      press.x !== event.x ||
      press.y !== event.y ||
      dragged
    ) {
      return;
    }

    event.stopPropagation();
    activeSelections.delete(renderer);
    renderer.clearSelection();
    activate(event);
  };
}
