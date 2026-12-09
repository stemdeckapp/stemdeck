// What a wheel event over the Studio timeline asks for (#1164).
//
// Pure: no DOM, no state, so node can test every row of the table below with
// synthetic events. transport.js applies the answer.
//
//   gesture                                   answer
//   trackpad pinch (Chromium, Firefox)        zoom    (they send ctrlKey + wheel)
//   Ctrl + wheel, Cmd + wheel                 zoom
//   Shift + wheel                             native  (the browser pans)
//   sideways or diagonal swipe                native  (the browser scrolls both axes)
//   vertical wheel, lanes overflow            scroll  (the lanes down, the mixer with them)
//   vertical wheel, lanes fit                 pan     (nothing to scroll down to)
//
// The old handler zoomed on every event where deltaY won, and a trackpad swipe
// always has some (its start, end and momentum), so a sideways swipe also
// zoomed. It also made every event at least one full 1.18x notch, and a
// trackpad sends 60 or more small events a second, so the zoom slammed from 1x
// to 10x. Zoom now needs an explicit modifier and is proportional to distance.

// One mouse notch is about 100 px of deltaY and has always been a 1.18x step
// (transport.js WAVE_ZOOM_STEP). exp(-deltaY * K) keeps that notch exactly and
// makes a small trackpad delta a small zoom.
export const NOTCH_PX = 100;
export const NOTCH_FACTOR = 1.18;
export const ZOOM_PER_PX = Math.log(NOTCH_FACTOR) / NOTCH_PX;

// WheelEvent.deltaMode: 0 pixels, 1 lines, 2 pages. Firefox with a mouse sends
// lines (about 3 per notch), so an unscaled line count would barely zoom.
export const LINE_PX = 16;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

/** A wheel delta in CSS pixels, whatever unit the browser sent it in. */
export function deltaPx(delta, deltaMode, pageHeight) {
  const d = Number(delta) || 0;
  if (deltaMode === DOM_DELTA_LINE) return d * LINE_PX;
  if (deltaMode === DOM_DELTA_PAGE) return d * (pageHeight > 0 ? pageHeight : 800);
  return d;
}

/** The zoom factor for a vertical distance in pixels: up (negative) zooms in. */
export function zoomFactor(dyPx) {
  return Math.exp(-dyPx * ZOOM_PER_PX);
}

/**
 * What one wheel event over the timeline asks for.
 *
 * @param {{deltaX:number, deltaY:number, deltaMode?:number, ctrlKey?:boolean,
 *          metaKey?:boolean, shiftKey?:boolean, clientX?:number}} e
 * @param {{canScrollX?:boolean, canScrollY?:boolean, pageHeight?:number}} view
 *   canScrollX/Y: the scroller has room to scroll on that axis.
 *   pageHeight: the viewport height, for deltaMode 2 (pages).
 * @returns {{kind:"native"} | {kind:"pan", dx:number} | {kind:"scroll", dy:number} | {kind:"zoom", factor:number, clientX:number}}
 *   native: leave the event to the browser. pan: scroll left by dx px and
 *   cancel the event. scroll: scroll the lanes down by dy px and cancel the
 *   event. zoom: multiply the zoom by factor around clientX and cancel the
 *   event (always, so the page itself never zooms).
 */
export function wheelIntent(e, { canScrollX = false, canScrollY = false, pageHeight = 0 } = {}) {
  const mode = e.deltaMode || 0;
  const dx = deltaPx(e.deltaX, mode, pageHeight);
  const dy = deltaPx(e.deltaY, mode, pageHeight);
  // Ctrl is how Chromium and Firefox deliver a trackpad pinch, and Ctrl or Cmd
  // with a wheel is the zoom gesture people know from other apps. Nothing else
  // zooms, so a swipe can never zoom by accident.
  if (e.ctrlKey || e.metaKey) {
    return { kind: "zoom", factor: dy ? zoomFactor(dy) : 1, clientX: Number(e.clientX) || 0 };
  }
  // Shift turns a vertical wheel sideways, and the browser already does that.
  if (e.shiftKey) return { kind: "native" };
  // Sideways or diagonal: native scrolling has the platform's momentum and
  // axis lock, which no handler here would match.
  if (Math.abs(dx) >= Math.abs(dy)) return { kind: "native" };
  // Vertical. With more lanes than fit, that is a scroll through the lanes.
  // Not native: the lanes' box clips on that axis (overflow-y: hidden, so a
  // scrollbar never narrows it against the ruler and the ribbons above it,
  // which share its width), and the browser does not scroll a clipped box
  // under the wheel. Left native, the wheel over the lanes did nothing (#1201).
  if (canScrollY) return { kind: "scroll", dy };
  // The lanes fit, so a vertical wheel has nothing to scroll: move along the
  // song instead, as the Performance timeline does, so a mouse without a
  // sideways wheel can still get around a zoomed song.
  if (canScrollX) return { kind: "pan", dx: dy };
  return { kind: "native" };
}

/**
 * The zoom factor for one step of a WebKit pinch (Safari, the macOS app's
 * WKWebView). GestureEvent.scale is cumulative from gesturestart, so the step
 * is the ratio to the previous value. A missing or non-positive scale is no
 * step at all.
 */
export function gestureFactor(prevScale, scale) {
  if (!(prevScale > 0) || !(scale > 0)) return 1;
  return scale / prevScale;
}
