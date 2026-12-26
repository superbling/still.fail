import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("preview marks report a shorter viewport once without scrolling the page", async () => {
  const script = await readFile(new URL("../pion/app/assets/preview/page.js", import.meta.url), "utf8");
  const rect = { x: 80, y: 160, width: 520, height: 40 };
  class Button {
    localName = "button";
    classList = [];
    isConnected = true;
    getRootNode() { return page.document; }
    closest() { return null; }
    getAttribute() { return null; }
    hasAttribute() { return false; }
    getBoundingClientRect() { return rect; }
  }
  const reports: unknown[] = [];
  const frames: (() => void)[] = [];
  function frame() {
    assert.equal(frames.length, 1);
    frames.shift()!();
  }
  let click!: (event: object) => void;
  const page = {
    EventTarget, addEventListener() {}, __stillfailBodies: true, location: new URL("https://service.example/"),
    Element: Button, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLImageElement: class {},
    DOMRect: class {}, innerWidth: 480, innerHeight: 337, scrollX: 0, scrollY: 0,
    scrollTo() { assert.fail("resizing must not scroll the page"); },
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    document: { addEventListener(type: string, fn: typeof click) { if (type === "click") click = fn; } },
    StillFailPreviewNative: {
      marked(json: string) {
        const message = JSON.parse(json);
        if (message.event === "at") reports.push(message);
      },
    },
  };
  const context = Object.assign(page, { window: page, self: page, top: page });
  runInNewContext(script + "\nwindow.__stillfailMarks.on(true)", context);
  click({ type: "click", target: new Button(), preventDefault() {}, stopImmediatePropagation() {} });
  frame();
  page.innerHeight = 147;
  frame();
  const at = [{ n: 1, ...rect }];
  assert.deepEqual(reports, [
    { event: "at", at, width: 480, height: 337 },
    { event: "at", at, width: 480, height: 147 },
  ]);
  frame();
  assert.equal(reports.length, 2);

  // Restore the viewport, then shrink from one visible pixel to contact and farther offscreen.
  for (const height of [337, rect.y + 1, rect.y, rect.y - 1, 147]) {
    const start: number = reports.length;
    page.innerHeight = height;
    frame();
    assert.deepEqual(reports.slice(start), [{ event: "at", at, width: 480, height }]);
    frame();
    assert.equal(reports.length, start + 1, `duplicate at for height ${height}`);
  }
});
