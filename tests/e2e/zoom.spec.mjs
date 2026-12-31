// Zoom on the mixer waveforms: Ctrl/Cmd + wheel, a trackpad pinch, and the
// minus, plus and Fit control over the ruler (#1164).
//
// The thing worth guarding here is not that a number changes: it is that the
// bars keep their width. The overview is an SVG whose viewBox width is the bar
// COUNT, so widening it without redrawing stretches every bar by the zoom
// factor. That looks like a zoom at a glance and is really just a fatter
// version of the same picture, which is exactly the failure this feature exists
// to avoid. Every assertion about "art" below is measuring that.
//
// A plain wheel no longer zooms: it scrolls the lanes, or pans when they fit
// (static/js/wheelIntent.js, and tests/js/wheel-intent.test.mjs for every row
// of the rule). The last describe block checks that in the real page.

import { test, expect } from "@playwright/test";
import { openStudio, JOB_ID } from "./helpers.mjs";

// The zoom is applied once per animation frame (transport.js queueZoom), so
// wait two frames before reading anything it changes.
const frames = (page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// Ctrl + wheel, the zoom gesture. Playwright sends the held modifier with the
// wheel event, as a real keyboard does.
const wheel = async (page, dy, x = 900, y = 400) => {
  await page.mouse.move(x, y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, dy);
  await page.keyboard.up("Control");
  await frames(page);
};

async function zoomState(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector(".wave-scroll");
    const canvas = document.querySelector(".wave-canvas");
    const svg = document.querySelector(".stem-waveform-row[data-stem] .stem-waveform-svg");
    // The bar COUNT is the viewBox width. Only the bars on screen (plus a
    // margin) are drawn as rects (static/js/waveBars.js barWindow), so counting
    // rects would count the window, not the lane.
    const barTotal = svg ? svg.viewBox.baseVal.width : 0;
    const box = svg ? svg.getBoundingClientRect() : null;
    return {
      zoomVar: parseFloat(
        getComputedStyle(document.getElementById("lanes")).getPropertyValue("--zoom"),
      ) || 1,
      viewport: Math.round(scroller.clientWidth),
      content: Math.round(canvas.getBoundingClientRect().width),
      scrollLeft: Math.round(scroller.scrollLeft),
      bars: barTotal,
      // One bar occupies one viewBox unit, so its on-screen width is the
      // rendered svg width divided by the bar count. That is the number that
      // must not move when the zoom does.
      barSlotPx: box && barTotal ? +(box.width / barTotal).toFixed(3) : null,
      ticks: document.querySelectorAll("#ruler-time .tick").length,
      tickLabels: [...document.querySelectorAll("#ruler-time .tick-label")].slice(0, 3).map((e) => e.textContent),
      loopDisabled: document.getElementById("t-loop").disabled,
      loopStartDisabled: document.getElementById("t-loop-start").disabled,
    };
  });
}

// The loop bounds as the app holds them, not as they are drawn: the region is
// positioned in percentages, so reading the element back would only prove the
// percentages agree with themselves.
// The lane body is under the wave-loading overlay until the waveforms have
// rendered, and a drag that lands on the overlay is swallowed. Measured on the
// fixture: without this wait a 1x lane drag arms the loop 3 times in 6. Nothing
// to do with zoom, but every test that drags on the lanes has to wait for it.
const lanesReady = (page) =>
  page.waitForFunction(
    () => document.getElementById("waveLoadingOverlay")?.classList.contains("hidden") !== false,
    null,
    { timeout: 20000 },
  );

const loopBounds = (page) =>
  page.evaluate(() => {
    const el = document.getElementById("loop-region");
    const parent = el.parentElement.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return {
      start: +((box.left - parent.left) / parent.width).toFixed(4),
      end: +((box.right - parent.left) / parent.width).toFixed(4),
    };
  });

// Every canvas WaveSurfer has drawn, reached through the shadow roots it renders
// into. `#multitrack-container.querySelectorAll("canvas")` returns nothing --
// not because the streaming path draws nothing, but because querySelectorAll
// does not cross a shadow boundary. That blind spot is the reason this path
// looked broken and went uncovered.
const waveSurferCanvases = (page) =>
  page.evaluate(() => {
    const out = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll("*")) {
        if (!el.shadowRoot) continue;
        for (const c of el.shadowRoot.querySelectorAll("canvas")) {
          out.push({ backing: c.width, css: Math.round(c.getBoundingClientRect().width) });
        }
        walk(el.shadowRoot);
      }
    };
    walk(document.querySelector("#multitrack-container"));
    return out;
  });

// Deliberately wide: the bar-count maths only has room to prove itself when the
// panel can hold a few hundred bars.
test.use({ viewport: { width: 1600, height: 900 } });

test.describe("waveform zoom", () => {
  test("a track opens fitted, with the loop tools available", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const s = await zoomState(page);
    expect(s.zoomVar).toBeCloseTo(1, 2);
    expect(s.content).toBe(s.viewport);
    expect(s.loopDisabled).toBe(false);
    expect(s.loopStartDisabled).toBe(false);
  });

  test("Ctrl + scrolling up zooms in and Ctrl + scrolling down comes back", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const start = await zoomState(page);

    await wheel(page, -300);
    const zoomed = await zoomState(page);
    expect(zoomed.zoomVar).toBeGreaterThan(start.zoomVar);
    expect(zoomed.content).toBeGreaterThan(start.content);

    await wheel(page, 300);
    const back = await zoomState(page);
    expect(back.zoomVar).toBeCloseTo(start.zoomVar, 2);
    expect(back.content).toBe(start.content);
  });

  test("the bars keep their width; zooming buys detail, not fatter bars", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const base = await zoomState(page);
    expect(base.bars).toBeGreaterThan(50);

    for (let i = 0; i < 12; i++) await wheel(page, -240);
    const zoomed = await zoomState(page);

    // The proof: same pixels per bar, more bars, wider content.
    expect(zoomed.barSlotPx).toBeCloseTo(base.barSlotPx, 1);
    expect(zoomed.bars).toBeGreaterThan(base.bars * 2);
    expect(zoomed.content).toBeGreaterThan(base.content * 2);
    // Bar count tracks content width, which is what "same art" means here.
    expect(zoomed.bars / base.bars).toBeCloseTo(zoomed.content / base.content, 1);
  });

  test("zoom stops at 10x and never goes below the fitted view", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const fitted = await zoomState(page);

    for (let i = 0; i < 40; i++) await wheel(page, -240);
    const maxed = await zoomState(page);
    expect(maxed.content / fitted.content).toBeCloseTo(10, 1);

    for (let i = 0; i < 60; i++) await wheel(page, 240);
    const floored = await zoomState(page);
    expect(floored.content).toBe(fitted.content);
    expect(floored.scrollLeft).toBe(0);
  });

  test("the pointer stays over the same moment in the track", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const rect = await page.locator(".wave-scroll").boundingBox();
    const anchorX = rect.x + rect.width * 0.75;

    const before = await zoomState(page);
    const timeUnderPointer = (before.scrollLeft + (anchorX - rect.x)) / before.content;

    for (let i = 0; i < 8; i++) await wheel(page, -240, anchorX, rect.y + 60);
    const after = await zoomState(page);
    const nowUnderPointer = (after.scrollLeft + (anchorX - rect.x)) / after.content;

    // Within half a percent of the track: the anchor holds, so zooming toward a
    // bar does not turn into chasing the scrollbar.
    expect(Math.abs(nowUnderPointer - timeUnderPointer)).toBeLessThan(0.005);
  });

  test("a loop survives zooming in and out untouched", async ({ page }) => {
    await openStudio(page, { tauri: true });

    // The ruler, not the lane body: the fixture keeps its loading overlay over
    // the lanes, which would swallow the drag and pass this test for the wrong
    // reason. The ruler is the canonical loop surface anyway.
    const ruler = await page.locator("#ruler-time").boundingBox();
    const dragRuler = async (fromFrac, toFrac) => {
      const y = ruler.y + ruler.height / 2;
      await page.mouse.move(ruler.x + ruler.width * fromFrac, y);
      await page.mouse.down();
      await page.mouse.move(ruler.x + ruler.width * toFrac, y, { steps: 8 });
      await page.mouse.up();
    };

    await dragRuler(0.2, 0.6);
    await expect(page.locator("#t-loop")).toHaveClass(/active/);
    const armed = await page.locator("#loop-region").getAttribute("style");
    const bounds = await loopBounds(page);
    expect(bounds.end).toBeGreaterThan(bounds.start);

    // Zoom is a view change, not an edit. Nothing about the loop may move.
    for (let i = 0; i < 12; i++) await wheel(page, -240);
    await expect(page.locator("#t-loop")).toHaveClass(/active/);
    await expect(page.locator("#loop-region")).not.toHaveClass(/hidden/);
    expect(await loopBounds(page)).toEqual(bounds);
    expect((await zoomState(page)).loopDisabled).toBe(false);

    for (let i = 0; i < 30; i++) await wheel(page, 240);
    expect(await loopBounds(page)).toEqual(bounds);
    // Same percentages, so the region lands back on exactly the same span.
    expect(await page.locator("#loop-region").getAttribute("style")).toBe(armed);
    await expect(page.locator("#t-loop")).toHaveClass(/active/);
  });

  test("a loop can be marked while zoomed in", async ({ page }) => {
    await openStudio(page, { tauri: true });
    await lanesReady(page);
    for (let i = 0; i < 12; i++) await wheel(page, -240);
    const zoomed = await zoomState(page);
    expect(zoomed.content).toBeGreaterThan(zoomed.viewport);
    expect(zoomed.loopDisabled).toBe(false);
    expect(zoomed.loopStartDisabled).toBe(false);

    // Drag across the visible slice. The ruler is translated by scrollLeft, so
    // its box is the whole zoomed timeline and a drag inside the viewport marks
    // the times actually under the pointer -- which is the thing that has to
    // hold once loops can be made at any zoom.
    const ruler = await page.locator("#ruler-time").boundingBox();
    const view = await page.locator(".wave-scroll").boundingBox();
    const y = view.y + 10;
    const fromX = view.x + view.width * 0.3;
    const toX = view.x + view.width * 0.7;
    await page.mouse.move(fromX, y);
    await page.mouse.down();
    await page.mouse.move(toX, y, { steps: 10 });
    await page.mouse.up();

    await expect(page.locator("#t-loop")).toHaveClass(/active/);
    const bounds = await loopBounds(page);

    // Where the pointer actually was, as a fraction of the whole timeline,
    // taken from the ruler's own box: it is translated by scrollLeft, so its
    // left edge is off screen and this is the only honest reference.
    const expectStart = (fromX - ruler.x) / ruler.width;
    const expectEnd = (toX - ruler.x) / ruler.width;
    expect(bounds.start).toBeCloseTo(expectStart, 2);
    expect(bounds.end).toBeCloseTo(expectEnd, 2);
    // A drag across part of a zoomed view marks a slice, not the whole track.
    expect(bounds.end - bounds.start).toBeLessThan(0.2);
  });

  // WAVE_MIN_WIDTH floors the content width at 720px, so on a narrow window the
  // first zoom step can widen the content by less than its own factor, or not at
  // all. Deriving the scroll correction from the zoom ratio rather than the
  // measured width slides the anchor out from under the pointer exactly here.
  // 1150px leaves the wave area 460px wide, where the floor is active.
  test("the anchor holds where the minimum wave width floors the growth", async ({ page }) => {
    await page.setViewportSize({ width: 1150, height: 800 });
    await openStudio(page, { tauri: true });
    const rect = await page.locator(".wave-scroll").boundingBox();
    const anchorX = rect.x + rect.width * 0.6;

    const before = await zoomState(page);
    // The floor is genuinely in play: the content is already wider than the
    // viewport at 1x, so the first notch cannot widen it proportionally.
    expect(before.content).toBeGreaterThan(before.viewport);

    const held = (s) => (s.scrollLeft + (anchorX - rect.x)) / s.content;
    const target = held(before);

    for (let i = 0; i < 3; i++) await wheel(page, -240, anchorX, rect.y + 40);
    const after = await zoomState(page);

    expect(after.content).toBeGreaterThan(before.content);
    expect(Math.abs(held(after) - target)).toBeLessThan(0.01);
  });

  test("the ruler gets finer as you zoom", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const base = await zoomState(page);

    for (let i = 0; i < 40; i++) await wheel(page, -240);
    const zoomed = await zoomState(page);

    // Same ticks spread over five screen widths would be a worse ruler the
    // further in you went. More of them, at a finer step.
    expect(zoomed.ticks).toBeGreaterThan(base.ticks);
    expect(zoomed.tickLabels[1]).not.toBe(base.tickLabels[1]);
  });

  // Shift + wheel is left to the browser, which turns it sideways. Where that
  // happens differs: Windows and macOS turn it into deltaX before the page sees
  // it, which is the event sent here. What must hold everywhere is that Shift
  // and a sideways wheel move along the song and never zoom.
  test("shift-scroll and a sideways wheel pan instead of zooming", async ({ page }) => {
    await openStudio(page, { tauri: true });
    for (let i = 0; i < 10; i++) await wheel(page, -240);
    const zoomed = await zoomState(page);

    await page.mouse.move(900, 400);
    await page.keyboard.down("Shift");
    await page.mouse.wheel(200, 0);
    await page.keyboard.up("Shift");
    await expect.poll(async () => (await zoomState(page)).scrollLeft).not.toBe(zoomed.scrollLeft);
    const panned = await zoomState(page);
    expect(panned.content).toBe(zoomed.content);

    await page.mouse.wheel(-150, 0);
    await expect.poll(async () => (await zoomState(page)).scrollLeft).not.toBe(panned.scrollLeft);
    expect((await zoomState(page)).content).toBe(zoomed.content);
  });

  // The SVG overview is only the visible waveform when the Web Audio engine owns
  // playback. On the streaming path WaveSurfer draws the lanes into canvases
  // instead and gets its own zoom call, so the "bars keep their width" promise
  // rests on a completely different mechanism there: its bars are configured in
  // pixels (barWidth 3, barGap 2), which holds only if it re-renders rather than
  // letting a fixed-size canvas stretch.
  test("the streaming path re-renders its canvases instead of stretching them", async ({ page }) => {
    await page.addInitScript(() => window.localStorage.setItem("stemdeck.audioEngine", "0"));
    await openStudio(page, { tauri: true });
    await page.waitForFunction(
      () => {
        let n = 0;
        const walk = (root) => {
          for (const el of root.querySelectorAll("*")) {
            if (!el.shadowRoot) continue;
            n += el.shadowRoot.querySelectorAll("canvas").length;
            walk(el.shadowRoot);
          }
        };
        walk(document.querySelector("#multitrack-container"));
        return n > 0;
      },
      null,
      { timeout: 20000 },
    );

    const before = await zoomState(page);
    const canvasesBefore = await waveSurferCanvases(page);
    expect(canvasesBefore.length).toBeGreaterThan(0);

    for (let i = 0; i < 40; i++) await wheel(page, -240);
    await page.waitForTimeout(1200);

    const after = await zoomState(page);
    const canvasesAfter = await waveSurferCanvases(page);
    expect(after.content).toBeGreaterThan(before.content * 4);

    // A canvas whose backing store matches its CSS width was drawn at that
    // width. A stretched one keeps its original pixel width while its box grows,
    // which is the failure the SVG path had to be fixed for.
    for (const c of canvasesAfter) expect(c.backing).toBe(c.css);
    // And something actually got wider, rather than the lanes being re-cut into
    // more canvases of the same size. WaveSurfer chunks at 4000px, so the widest
    // is the one to look at.
    const widest = (list) => Math.max(...list.map((c) => c.backing));
    expect(widest(canvasesAfter)).toBeGreaterThan(widest(canvasesBefore) * 2);
  });

  test("opening another track returns to the fitted view", async ({ page }) => {
    await openStudio(page, { tauri: true });
    for (let i = 0; i < 10; i++) await wheel(page, -240);
    expect((await zoomState(page)).zoomVar).toBeGreaterThan(1);

    await page.locator(`.cat-item[data-id="${JOB_ID}"]`).first().click();
    await page.waitForTimeout(1500);
    const reopened = await zoomState(page);
    expect(reopened.zoomVar).toBeCloseTo(1, 2);
    expect(reopened.loopDisabled).toBe(false);
  });
});

// What a wheel over the lanes does (#1164). A trackpad swipe used to zoom, and
// a slow pinch slammed from 1x to 10x; now only a pinch or Ctrl/Cmd zooms.
test.describe("the wheel over the lanes", () => {
  // The page's own zoom. A Ctrl + wheel the page does not cancel zooms the
  // whole page in a browser, which would read here as a changed ratio.
  const pageZoom = (page) =>
    page.evaluate(() => ({
      dpr: window.devicePixelRatio,
      scale: window.visualViewport ? window.visualViewport.scale : 1,
      inner: window.innerWidth,
    }));

  // A wheel event as a trackpad pinch delivers it in Chromium and Firefox:
  // ctrlKey with a small pixel delta. Returns whether the page cancelled it.
  const pinch = (page, deltaY, frac = 0.5) =>
    page.evaluate(
      ([dy, f]) => {
        const s = document.getElementById("wave-scroll");
        const r = s.getBoundingClientRect();
        const ev = new WheelEvent("wheel", {
          deltaY: dy, deltaMode: 0, ctrlKey: true,
          clientX: r.left + r.width * f, clientY: r.top + r.height / 2,
          bubbles: true, cancelable: true,
        });
        return !s.dispatchEvent(ev);
      },
      [deltaY, frac],
    );

  test("a plain vertical wheel scrolls the lanes when they overflow, and never zooms", async ({ page }) => {
    // Short enough that the lanes cannot all fit at their minimum height.
    await page.setViewportSize({ width: 1600, height: 600 });
    await openStudio(page, { tauri: true });
    const box = await page.locator("#wave-scroll").boundingBox();
    const overflow = await page.evaluate(() => {
      const s = document.getElementById("wave-scroll");
      return s.scrollHeight - s.clientHeight;
    });
    expect(overflow, "the lanes must overflow, or nothing is being tested").toBeGreaterThan(10);
    const before = await zoomState(page);

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => page.evaluate(() => document.getElementById("wave-scroll").scrollTop)).toBeGreaterThan(0);
    await frames(page);

    const after = await zoomState(page);
    expect(after.zoomVar).toBeCloseTo(before.zoomVar, 5);
    expect(after.content).toBe(before.content);
    // The mixer column follows, so each name stays beside its lane.
    await expect.poll(() => page.evaluate(() =>
      document.getElementById("mixer").scrollTop === document.getElementById("wave-scroll").scrollTop,
    )).toBe(true);
  });

  test("a plain vertical wheel pans along the song when the lanes fit", async ({ page }) => {
    await openStudio(page, { tauri: true });
    for (let i = 0; i < 6; i++) await wheel(page, -240);
    const zoomed = await zoomState(page);
    expect(zoomed.content).toBeGreaterThan(zoomed.viewport);
    // Measured as transport.js does: against the whole box, since the
    // horizontal scrollbar the zoom adds is not a lane that overflows.
    const fits = await page.evaluate(() => {
      const s = document.getElementById("wave-scroll");
      return s.scrollHeight <= s.offsetHeight - 2 * s.clientTop;
    });
    expect(fits, "the lanes must fit, or this is the overflow case").toBe(true);

    await page.mouse.move(900, 400);
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => (await zoomState(page)).scrollLeft).toBeGreaterThan(zoomed.scrollLeft);
    const panned = await zoomState(page);
    expect(panned.content).toBe(zoomed.content);
  });

  test("Ctrl + wheel zooms the timeline, never the page", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const before = await pageZoom(page);
    const start = await zoomState(page);

    await wheel(page, -240);
    const zoomed = await zoomState(page);
    expect(zoomed.zoomVar).toBeGreaterThan(start.zoomVar);

    // At either end of the range too: a Ctrl + wheel there still belongs to
    // the timeline, so the page does not zoom instead.
    for (let i = 0; i < 30; i++) await wheel(page, 240);
    expect((await zoomState(page)).zoomVar).toBeCloseTo(1, 5);
    await wheel(page, 240);
    expect(await pageZoom(page)).toEqual(before);
  });

  test("a pinch zooms in proportion, cancelled so the page never zooms", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const before = await pageZoom(page);
    const start = await zoomState(page);

    // About a second of a slow pinch: 60 small steps. The old handler made
    // each one a whole 1.18x notch and hit the 10x cap within 14.
    let cancelled = 0;
    for (let i = 0; i < 60; i++) if (await pinch(page, -2)) cancelled++;
    await frames(page);
    expect(cancelled).toBe(60);
    const after = await zoomState(page);
    expect(after.zoomVar).toBeGreaterThan(start.zoomVar);
    // exp(120 * ln(1.18) / 100) is about 1.22x.
    expect(after.zoomVar).toBeLessThan(1.5);
    expect(await pageZoom(page)).toEqual(before);
  });

  test("minus, plus and Fit zoom the timeline, and Fit returns to the whole song", async ({ page }) => {
    await openStudio(page, { tauri: true });
    const out = page.locator("#waveZoomOut");
    const inn = page.locator("#waveZoomIn");
    const fit = page.locator("#waveZoomFit");
    // At the fitted view there is nothing to zoom out to.
    await expect(out).toBeDisabled();
    await expect(fit).toBeDisabled();
    await expect(inn).toBeEnabled();
    const start = await zoomState(page);

    await inn.click();
    await frames(page);
    const one = await zoomState(page);
    expect(one.zoomVar).toBeGreaterThan(start.zoomVar);
    await expect(out).toBeEnabled();
    await expect(fit).toBeEnabled();

    await inn.click();
    await out.click();
    await frames(page);
    expect((await zoomState(page)).zoomVar).toBeCloseTo(one.zoomVar, 3);

    // Seven presses reach the 10x cap, where plus has nothing left to do.
    for (let i = 0; i < 8; i++) if (await inn.isEnabled()) await inn.click();
    await frames(page);
    await expect(inn).toBeDisabled();
    const maxed = await zoomState(page);
    expect(maxed.content / start.content).toBeCloseTo(10, 1);

    await fit.click();
    await frames(page);
    const back = await zoomState(page);
    expect(back.zoomVar).toBeCloseTo(1, 5);
    expect(back.content).toBe(start.content);
    expect(back.scrollLeft).toBe(0);
    await expect(fit).toBeDisabled();
  });
});
