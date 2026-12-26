import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

const pageScript = new URL("../pion/app/assets/preview/page.js", import.meta.url);

async function preview() {
  const script = await readFile(pageScript, "utf8");
  class Button {
    localName = "button";
    clip = { left: 0, right: 390 };
    classList = [];
    getRootNode() { return page.document; }
    get isConnected() { return buttons.includes(this); }
    rect = { x: 20, y: 40, width: 100, height: 30 };
    closest() { return null; }
    getAttribute() { return null; }
    hasAttribute() { return false; }
    getBoundingClientRect() {
      if (!this.isConnected) return { x: 0, y: 0, width: 0, height: 0, left: 0, right: 0, top: 0 };
      const { x, y, width } = this.rect;
      return { ...this.rect, left: x, right: x + width, top: y };
    }
  }
  let click!: (event: object) => void;
  const page = {
    EventTarget, addEventListener() {}, __stillfailBodies: true, location: new URL("https://service.example/"),
    StillFailPreviewNative: { marked() {} }, requestAnimationFrame: () => 1,
    Element: Button, HTMLInputElement: class {}, HTMLTextAreaElement: class {}, HTMLImageElement: class {},
    DOMRect: class {}, innerWidth: 390, innerHeight: 600, scrollX: 0, scrollY: 0,
    IntersectionObserver: class {
      callback: (entries: object[]) => void;
      constructor(callback: (entries: object[]) => void) { this.callback = callback; }
      observe(el: Button) {
        const r = el.getBoundingClientRect();
        const left = Math.max(r.left, el.clip.left);
        const width = Math.max(0, Math.min(r.right, el.clip.right) - left);
        this.callback([{ boundingClientRect: r, intersectionRect: { left, width, height: r.height } }]);
      }
      disconnect() {}
    },
    document: { addEventListener(type: string, fn: typeof click) { if (type === "click") click = fn; } },
  };
  const context = Object.assign(page, { window: page, self: page, top: page });
  const marks = runInNewContext(script + "\nwindow.__stillfailMarks", context);
  marks.on(true);
  const buttons: Button[] = [];
  function render(index = buttons.length) {
    const button = new Button();
    buttons[index] = button;
    return button;
  }
  function pick(button = render()) {
    click({ type: "click", target: button, preventDefault() {}, stopImmediatePropagation() {} });
    return button;
  }
  return { pick, marks, render };
}

const panel = { left: 60, right: 200 };

test("a preview screenshot keeps the current button width separate from the viewport", async () => {
  const { pick, marks } = await preview();
  const { rect } = pick();
  rect.width = 120;
  const shot = JSON.parse(await marks.place(1, false));
  assert.equal(shot.width, 390);
  assert.deepEqual(shot.rect, rect);
  rect.x = 360;
  assert.equal(JSON.parse(await marks.place(1, false)).rect.width, 30);
});

test("a preview screenshot keeps the marked button's width after an in-place replacement", async () => {
  const { pick, marks, render } = await preview();
  const original = render(0);
  original.rect.width = 100.5;
  pick(original);
  const replacement = render(0);
  replacement.rect = { ...original.rect };
  assert.equal(original.isConnected, false);
  const shot = JSON.parse(await marks.place(1, false));
  assert.equal(shot.width, 390);
  assert.deepEqual(shot.rect, replacement.rect);
});

test("a preview screenshot boxes only the part still inside the scroller", async () => {
  const { pick, marks } = await preview();
  const button = pick();
  button.clip = panel;
  for (const [x, left, width] of [
    [-39.625, 60, 0.375], [-39, 60, 1], [20, 60, 60], [160, 160, 40], [199.625, 199.625, 0.375],
  ] as const) {
    button.rect.x = x;
    assert.deepEqual(JSON.parse(await marks.place(1, false)).rect, { x: left, y: 40, width, height: 30 });
  }
});

test("fully clipped and touching marks keep their old placement alongside a visible mark", async () => {
  const { pick, marks } = await preview();
  const first = pick();
  const second = pick();
  first.clip = panel;
  first.rect.width = 430;
  for (const x of [-400, -370, 200, 210]) {
    first.rect.x = x;
    assert.deepEqual(JSON.parse(await marks.place(1, false)), { x, y: 40, width: 390, height: 30, scrollY: 0 });
    assert.deepEqual(JSON.parse(await marks.place(2, false)).rect, second.rect);
  }
  assert.equal(await marks.place(3, false), null);
});

type Preview = typeof window & {
  __stillfailMarks: {
    on(value: boolean): void;
    place(n: number, center: boolean): Promise<string | null>;
  };
};

const button = '<button type="button" id="build">Build</button>';
for (const fixture of [
  {
    name: "a transformed horizontal scroller clips a fixed preview mark",
    css: `#jobs { margin-left:60px; width:140px; height:100px; transform:translateZ(0); overflow-x:auto; overflow-y:hidden }
          #jobs::before { content:""; display:block; width:300px; height:1px }
          button { position:fixed; left:0; top:0 }`,
    html: `<section id="jobs">${button}</section>`,
    scroll: 40, x: 60, width: 140,
  },
  {
    name: "body overflow propagated to the viewport leaves the whole preview mark visible",
    css: `body { margin-left:60px; width:140px; overflow-x:hidden }
          button { position:relative; left:-40px }`,
    html: button,
    scroll: 0, x: 20, width: 300,
  },
]) {
  test(fixture.name, { skip: !process.env.CHROMIUM_PATH }, async (t) => {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 600 }, offline: true, serviceWorkers: "block" });
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.setContent(`<!doctype html><style>
      body { margin:0; padding-top:156px }
      button { appearance:none; display:block; box-sizing:border-box; width:300px; height:60px; padding:0; border:0 }
      ${fixture.css}
    </style><body>${fixture.html}</body>`);
    const picks = await page.evaluateHandle(() => {
      const marks: { n: number; selector: string; rect: DOMRectInit }[] = [];
      const marked = (json: string) => {
        const message = JSON.parse(json);
        if (message.event === "picked") marks.push(message.mark);
      };
      Object.assign(window, { StillFailPreviewNative: { marked } });
      return marks;
    });
    await page.addScriptTag({ content: await readFile(pageScript, "utf8") });
    if (fixture.scroll) await page.locator("#jobs").evaluate((el, x) => { el.scrollLeft = x; }, fixture.scroll);
    await page.evaluate(() => (window as Preview).__stillfailMarks.on(true));
    await page.mouse.click(130, 186);
    const selected = await picks.jsonValue();
    assert.equal(selected.length, 1);
    const mark = selected[0]!;
    assert.equal(mark.selector, "#build");
    assert.deepEqual(mark.rect, { x: 20, y: 156, width: 300, height: 60 });

    // Sample the first and last visible pixels and their neighbors independently of place().
    const edges = await page.evaluate(({ x, width }) => [x - 1, x, x + width - 1, x + width].map(
      (left) => document.elementFromPoint(left, 186)?.id === "build",
    ), { x: fixture.x, width: fixture.width });
    assert.deepEqual(edges, [false, true, true, false]);
    const raw = await page.evaluate((n) => (window as Preview).__stillfailMarks.place(n, false), mark.n);
    assert.ok(raw);
    const shot = JSON.parse(raw);
    assert.equal(shot.width, 390);
    assert.deepEqual(shot.rect, { x: fixture.x, y: 156, width: fixture.width, height: 60 });
    assert.deepEqual(errors, []);
  });
}

async function markBuild(t: TestContext) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH! });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 600 }, offline: true, serviceWorkers: "block" });
  await page.setContent(`<!doctype html><style>
    body { margin:0; padding:140px 20px; height:1200px }
    button { display:block; width:118px; height:36px; margin-bottom:12px }
  </style><div>${button}</div><button type="button" id="reset">Reset</button>`);
  const events = await page.evaluateHandle(() => {
    const seen = { y: 0, focused: [] as number[] };
    const marked = (json: string) => {
      const message = JSON.parse(json);
      if (message.event === "at" && message.at.length) seen.y = message.at[0].y;
      if (message.event === "focus") seen.focused.push(message.n);
    };
    Object.assign(window, { StillFailPreviewNative: { marked } });
    return seen;
  });
  await page.addScriptTag({ content: await readFile(pageScript, "utf8") });
  await page.evaluate(() => (window as Preview).__stillfailMarks.on(true));
  await page.mouse.click(70, 158);
  return { page, events };
}

const browserOnly = { skip: !process.env.CHROMIUM_PATH };
for (const when of ["before", "during"]) {
  test(`a preview mark follows an identical replacement ${when} measurement`, browserOnly, async (t) => {
    const { page, events } = await markBuild(t);
    const shot = await page.evaluate(async (when) => {
      const marks = (window as Preview).__stillfailMarks;
      marks.on(false);
      const build = document.getElementById("build")!;
      if (when === "before") build.replaceWith(build.cloneNode(true));
      scrollTo(0, 48);
      const placing = marks.place(1, false);
      if (when === "during") build.replaceWith(build.cloneNode(true));
      return JSON.parse((await placing)!);
    }, when);
    assert.equal(shot.scrollY, 48);
    assert.equal(await page.evaluate(({ x, y, width, height }) =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.id, shot.rect), "build");
    assert.deepEqual(shot.rect, { x: 20, y: 92, width: 118, height: 36 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    assert.equal((await events.jsonValue()).y, 92);
  });
}

test("a preview mark cannot take another marked button when its ID changes", browserOnly, async (t) => {
  const { page, events } = await markBuild(t);
  await page.locator("#reset").evaluate(el => { el.textContent = "Build"; });
  await page.mouse.click(70, 206);
  const tops = await page.evaluate(async () => {
    const build = document.getElementById("build")!;
    build.parentElement!.style.height = "48px";
    build.remove();
    document.getElementById("reset")!.id = "build";
    const marks = (window as Preview).__stillfailMarks;
    return Promise.all([1, 2].map(async n => JSON.parse((await marks.place(n, false))!).y));
  });
  assert.deepEqual(tops, [140, 188]);
  await page.mouse.click(70, 206);
  assert.deepEqual((await events.jsonValue()).focused, [2]);
});

test("a preview mark returns to the original button when it comes back", browserOnly, async (t) => {
  const { page, events } = await markBuild(t);
  const raw = await page.evaluate(async () => {
    const marks = (window as Preview).__stillfailMarks;
    const build = document.getElementById("build")!;
    const copy = build.cloneNode(true) as HTMLElement;
    build.replaceWith(copy);
    await marks.place(1, false);
    copy.id = "other";
    copy.before(build);
    return marks.place(1, false);
  });
  assert.equal(JSON.parse(raw!).y, 140);
  await page.mouse.click(70, 158);
  assert.deepEqual((await events.jsonValue()).focused, [1]);

  // The previous copy now has a mark of its own.
  await page.mouse.click(70, 206);
  await page.evaluate(() => {
    document.getElementById("build")!.replaceWith(document.createElement("button"));
    document.getElementById("other")!.id = "build";
  });
  await page.mouse.click(70, 206);
  assert.deepEqual((await events.jsonValue()).focused, [1, 2]);
});

for (const redraw of ["another copy", "original returns", "original reused", "clipped copy", "every measurement"]) {
  test(`a preview screenshot checks the button again on a second redraw: ${redraw}`, browserOnly, async (t) => {
    const { page, events } = await markBuild(t);
    const { raw, measured } = await page.evaluate(async (redraw) => {
      const build = document.getElementById("build")!;
      const marks = (window as Preview).__stillfailMarks;
      marks.on(false);
      scrollTo(0, redraw.startsWith("original") ? 0 : 48);
      let measured = 0;
      // Replace the target after observation starts, before the browser reports its bounds.
      window.IntersectionObserver = class extends IntersectionObserver {
        override observe(el: Element) {
          super.observe(el);
          measured++;
          if (measured === 2 && redraw === "original returns") {
            document.getElementById("reset")!.remove();
            el.id = "reset";
            el.textContent = "Reset";
            el.before(build);
          } else if (measured === 2 && redraw === "original reused") {
            build.id = "reset";
            build.textContent = "Reset";
            document.getElementById("reset")!.replaceWith(build);
          } else if (measured === 2 && redraw === "clipped copy") {
            el.parentElement!.style.cssText = "width:60px;height:48px;overflow:hidden";
            el.replaceWith(el.cloneNode(true));
          } else if (measured <= (redraw === "every measurement" ? 3 : 2)) {
            el.replaceWith(el.cloneNode(true));
          }
        }
      };
      return { raw: await marks.place(1, false), measured };
    }, redraw);
    if (redraw === "every measurement") {
      assert.equal(raw, null);
      assert.equal(measured, 3);
      return;
    }
    const { rect } = JSON.parse(raw!);
    assert.equal(rect.y, redraw.startsWith("original") ? 140 : 92);
    assert.equal(rect.width, redraw === "clipped copy" ? 60 : 118);
    assert.equal(await page.evaluate(({ x, y, width, height }) =>
      document.elementFromPoint(x + width / 2, y + height / 2)?.id, rect), "build");
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    assert.equal((await events.jsonValue()).y, rect.y);
    if (redraw === "original reused") {
      await page.evaluate(() => (window as Preview).__stillfailMarks.on(true));
      await page.mouse.click(70, 158);
      assert.deepEqual((await events.jsonValue()).focused, [1]);

      // Restore the original button in the second row. Both nodes stay connected.
      const restored = await page.evaluate(async () => {
        const copy = document.getElementById("build")!;
        const original = document.getElementById("reset")!;
        copy.removeAttribute("id");
        original.id = "build";
        original.textContent = "Build";
        copy.id = "reset";
        copy.textContent = "Reset";
        return (window as Preview).__stillfailMarks.place(1, false);
      });
      assert.equal(JSON.parse(restored!).rect.y, 188);
      await page.mouse.click(70, 206);
      assert.deepEqual((await events.jsonValue()).focused, [1, 1]);
    }
  });
}

for (const first of [1, 2]) {
  test(`a discarded copy can replace another marked button: check mark ${first} first`, browserOnly, async (t) => {
    const { page, events } = await markBuild(t);
    await page.locator("#reset").evaluate(el => { el.textContent = "Build"; });
    await page.mouse.click(70, 206);
    const raw = await page.evaluate(async (first) => {
      const marks = (window as Preview).__stillfailMarks;
      const build = document.getElementById("build")!;
      build.parentElement!.style.height = "48px";
      const copy = build.cloneNode(true) as HTMLElement;
      build.replaceWith(copy);
      await marks.place(1, false);
      document.getElementById("reset")!.replaceWith(copy);
      copy.id = "reset";
      if (first === 1) await marks.place(1, false);
      scrollTo(0, 48);
      return marks.place(2, false);
    }, first);
    assert.equal(JSON.parse(raw!).rect.y, 140);
    await page.mouse.click(70, 158);
    assert.deepEqual((await events.jsonValue()).focused, [2]);
  });
}

for (const target of ["original", "copy"]) {
  test(`a preview mark ignores the ${target} moved into a frame`, browserOnly, async (t) => {
    const { page } = await markBuild(t);
    const raw = await page.evaluate(async (target) => {
      const marks = (window as Preview).__stillfailMarks;
      const frame = document.body.appendChild(document.createElement("iframe"));
      const build = document.getElementById("build")!;
      const moved = target === "original" ? build : build.cloneNode(true) as HTMLElement;
      if (moved !== build) {
        build.replaceWith(moved);
        await marks.place(1, false);
      }
      moved.replaceWith(moved.cloneNode(true));
      frame.contentDocument!.body.append(moved);
      return marks.place(1, false);
    }, target);
    assert.deepEqual(JSON.parse(raw!).rect, { x: 20, y: 140, width: 118, height: 36 });
  });
}
