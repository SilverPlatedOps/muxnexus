import { expect, test } from "bun:test";
import { placeMenu } from "../src/client/popover";

test("placeMenu: below, flips up at the bottom, shifts in from the right", () => {
  const view = { w: 1440, h: 900 }, size = { w: 260, h: 300 };
  expect(placeMenu({ x: 100, y: 100, w: 30, h: 30 }, size, view)).toEqual({ x: 100, y: 130 });
  expect(placeMenu({ x: 100, y: 800, w: 30, h: 30 }, size, view)).toEqual({ x: 100, y: 500 });
  expect(placeMenu({ x: 1400, y: 100, w: 30, h: 30 }, size, view)).toEqual({ x: 1172, y: 130 });
});

test("placeMenu: a pointer is a zero-size anchor; never off the top or left", () => {
  const view = { w: 800, h: 400 };
  expect(placeMenu({ x: 50, y: 60, w: 0, h: 0 }, { w: 200, h: 100 }, view)).toEqual({ x: 50, y: 60 });
  expect(placeMenu({ x: 0, y: 200, w: 10, h: 10 }, { w: 200, h: 390 }, view)).toEqual({ x: 8, y: 8 });
});

test("placeMenu: clear of a phone's status bar and home indicator, a menu too tall for the room above starting under the bar", () => {
  const view = { w: 390, h: 844 }, safe = { top: 59, right: 0, bottom: 34, left: 0 };
  // The ⋯ in the title bar, a menu taller than the room above and below it: flipped up, held under the status bar.
  expect(placeMenu({ x: 330, y: 70, w: 40, h: 40 }, { w: 276, h: 735 }, view, safe)).toEqual({ x: 106, y: 67 });
  // Near the bottom it flips up before reaching the home indicator.
  expect(placeMenu({ x: 20, y: 700, w: 40, h: 40 }, { w: 230, h: 100 }, view, safe)).toEqual({ x: 20, y: 600 });
  expect(placeMenu({ x: 20, y: 640, w: 40, h: 40 }, { w: 230, h: 100 }, view, safe)).toEqual({ x: 20, y: 680 });
});
