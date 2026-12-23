import { describe, expect, test } from "bun:test";
import { type PopoverSide, placePopover } from "../src/ui/popover-placement.ts";

const place = (
  triggerTop: number,
  height: number,
  { side = null, windowHeight = 860 }: { side?: PopoverSide | null; windowHeight?: number } = {},
) => {
  const trigger = { top: triggerTop, bottom: triggerTop + 26 };
  const placed = placePopover({ height, side, trigger, windowHeight });
  const bottom = placed.top + Math.min(height, placed.maxHeight);
  return {
    ...placed,
    bottom,
    covers: placed.top < trigger.bottom && bottom > trigger.top,
    onScreen: placed.top >= 0 && bottom <= windowHeight,
  };
};

describe("placePopover", () => {
  test("opens below when there is room, and grows down without moving", () => {
    const closed = place(400, 130);
    const opened = place(400, 330, { side: closed.side });
    expect(closed).toMatchObject({ side: "below", top: 434 });
    expect(opened).toMatchObject({ side: "below", top: 434, covers: false });
  });

  test("opens above near the bottom of the window, and grows up", () => {
    const closed = place(760, 130);
    const opened = place(760, 330, { side: closed.side });
    expect(closed).toMatchObject({ side: "above", bottom: 752 });
    expect(opened).toMatchObject({ side: "above", bottom: 752, covers: false });
  });

  test("scrolls inside its side of the badge when it outgrows it", () => {
    for (const windowHeight of [360, 500, 860]) {
      for (let triggerTop = 0; triggerTop <= windowHeight - 26; triggerTop += 10) {
        const { side } = place(triggerTop, 130, { windowHeight });
        const opened = place(triggerTop, 2_000, { side, windowHeight });
        expect(opened).toMatchObject({ covers: false, onScreen: true });
        expect(opened.maxHeight).toBeGreaterThanOrEqual(120);
      }
    }
  });

  test("uses the whole window when neither side has room", () => {
    expect(place(80, 2_000, { windowHeight: 200 })).toMatchObject({
      maxHeight: 176,
      onScreen: true,
      top: 12,
    });
  });

  test("stays on screen when its badge has scrolled away", () => {
    expect(place(-300, 200).onScreen).toBe(true);
    expect(place(1_200, 200).onScreen).toBe(true);
  });
});
