export type PopoverSide = "above" | "below";

export const WINDOW_MARGIN = 12;
export const TRIGGER_GAP = 8;
const ROOM_TO_GROW = 160;
const LEAST_HEIGHT = 120;

/** Puts a popover beside its trigger, never over it unless neither side can
 * hold a usable one. `side` keeps an open popover where it is as it grows. */
export function placePopover({
  height,
  side: kept,
  trigger,
  windowHeight,
}: {
  height: number;
  side: PopoverSide | null;
  trigger: { top: number; bottom: number };
  windowHeight: number;
}): { maxHeight: number; side: PopoverSide; top: number } {
  const below = windowHeight - WINDOW_MARGIN - (trigger.bottom + TRIGGER_GAP);
  const above = trigger.top - TRIGGER_GAP - WINDOW_MARGIN;
  const side = kept ?? (below >= height + ROOM_TO_GROW || below >= above ? "below" : "above");
  const windowRoom = Math.max(0, windowHeight - 2 * WINDOW_MARGIN);
  const room = side === "below" ? below : above;
  const maxHeight = Math.min(windowRoom, room < LEAST_HEIGHT ? windowRoom : room);
  const shown = Math.min(height, maxHeight);
  const top = side === "below" ? trigger.bottom + TRIGGER_GAP : trigger.top - TRIGGER_GAP - shown;
  const lowest = windowHeight - WINDOW_MARGIN - shown;
  return { maxHeight, side, top: Math.max(WINDOW_MARGIN, Math.min(top, lowest)) };
}
