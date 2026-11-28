// DJ Mode: one deck strip's waveform, drawn once and slid under the playhead.
//
// The strip shows WINDOW_BEATS of the song centred on the playhead. Drawing
// that window afresh every frame put its bars on a grid fixed to the screen,
// so each bar's height changed as the song slid under it, and the strip
// shimmered while it scrolled. Here the song is drawn in tiles anchored to
// song time (djWave.tilesFor), each once, and every frame only places them:
// a sub-pixel translation, so the scroll is as smooth as the clock.
//
// Each tile is drawn twice, in colour (still to come) and in the played
// grey, and the frame shows the grey copy left of the playhead and the
// colour copy right of it. In a tile: one row per part the song has
// (djWave.waveRows), a filled waveform in the Studio's colour for that part,
// scaled to that part's loudest point (djWave.laneGain), a part switched off
// drawn faint; then the beat lines over them, so they read on any colour (see
// drawBeats). A change of parts, size or song draws the tiles again; nothing
// else does.

import { tilesFor, waveRows, peakAt, laneGain, DIM_ALPHA, TILE_PX } from "./djWave.js";

const PAD = 4;
// Tiles kept beyond the ones on screen, either side, before they are dropped.
const KEEP_TILES = 2;

/**
 * @param {HTMLCanvasElement} canvas the strip's canvas
 * @returns {{draw: Function, reset: Function}}
 */
export function createStrip(canvas) {
  let key = "";
  let tiles = new Map(); // index -> {lit, played}
  let gains = null;
  let gainsOf = null;

  function makeTile(index, variant, s) {
    const c = document.createElement("canvas");
    c.width = Math.ceil(TILE_PX * s.dpr);
    c.height = Math.round(s.h * s.dpr);
    const g = c.getContext("2d");
    g.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    const t0 = (index * TILE_PX) / s.pxPerSec;
    const t1 = t0 + TILE_PX / s.pxPerSec;
    if (!s.peaks || !(s.duration > 0)) {
      drawBeats(g, s, t0, t1);
      return c;
    }
    // One filled waveform per part: the top edge left to right, the bottom
    // edge back, a point every pixel, read between the peaks' own points.
    for (const row of s.rows) {
      const arr = s.peaks[row.part];
      if (!arr) continue;
      const half = (row.height / 2) * 0.92;
      const gain = gains[row.part] || 1;
      g.globalAlpha = row.dim ? DIM_ALPHA : 1;
      g.fillStyle = variant === "played" ? s.colours.played : s.stemColour(row.part);
      g.beginPath();
      const amp = [];
      for (let x = 0; x <= TILE_PX; x++) {
        const sec = t0 + x / s.pxPerSec;
        const v = sec < 0 || sec > s.duration ? 0 : Math.min(1, peakAt(arr, sec, s.duration) * gain);
        amp.push(Math.max(0.5, v * half));
      }
      g.moveTo(0, row.mid - amp[0]);
      for (let x = 1; x <= TILE_PX; x++) g.lineTo(x, row.mid - amp[x]);
      for (let x = TILE_PX; x >= 0; x--) g.lineTo(x, row.mid + amp[x]);
      g.closePath();
      g.fill();
    }
    g.globalAlpha = 1;
    drawBeats(g, s, t0, t1);
    return c;
  }

  // The beat lines from the song's grid, over the waveforms: a light core in
  // a dark edge, so a line reads on the dark strip (by its core) and on any
  // part's colour (by its edge). A downbeat is 2 px wide in a stronger edge,
  // a beat 1 px in a softer one. Each sits on the device pixel its beat falls
  // in, the same for both decks, so two decks in step draw them on the same
  // pixels.
  function drawBeats(g, s, t0, t1) {
    const beats = s.beats;
    if (!beats?.length) return;
    for (let i = 0; i < beats.length; i++) {
      const b = beats[i];
      if (b < t0 - 1) continue;
      if (b > t1 + 1) break;
      const x = Math.round((b - t0) * s.pxPerSec * s.dpr) / s.dpr;
      const down = !!s.down?.has(i);
      const core = down ? 2 : 1;
      const left = down ? x - 1 : x;
      g.fillStyle = down ? s.colours.edge : s.colours.edgeSoft;
      g.fillRect(left - 1, 0, 1, s.h);
      g.fillRect(left + core, 0, 1, s.h);
      g.fillStyle = down ? s.colours.bar : s.colours.beat;
      g.fillRect(left, 0, core, s.h);
    }
  }

  /**
   * Draw the strip with the playhead at song second `pos`.
   * `s` is {track id, duration, pxPerSec, win, beats, down, peaks, parts
   * the song has, parts on, colours, stemColour, loop}.
   */
  let drawnPos = null;
  function draw(s) {
    drawnPos = s.id ? s.pos : null;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!s.id) return;
    const pxPerSec = w / s.win;
    const rows = waveRows(s.order, s.has, s.on, h, PAD);
    const nextKey = [s.id, w, h, dpr, pxPerSec.toFixed(6), rows.map((r) => `${r.part}${r.dim ? 0 : 1}`).join(""), s.peaks ? 1 : 0, s.beats?.length || 0, s.colours.played].join("|");
    if (nextKey !== key) {
      key = nextKey;
      tiles = new Map();
    }
    if (s.peaks && gainsOf !== s.peaks) {
      gainsOf = s.peaks;
      gains = Object.fromEntries(s.order.map((p) => [p, laneGain(s.peaks[p])]));
    }
    const shape = { ...s, w, h, dpr, pxPerSec, rows };
    const from = s.pos - s.win / 2;
    const mid = w / 2;
    const plan = tilesFor({ from, span: s.win, pxPerSec });
    for (const t of plan) {
      let tile = tiles.get(t.index);
      if (!tile) {
        tile = { lit: makeTile(t.index, "lit", shape), played: makeTile(t.index, "played", shape) };
        tiles.set(t.index, tile);
      }
      // Played (grey) left of the playhead, still to come (colour) right of it.
      if (t.x < mid) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, mid, h);
        ctx.clip();
        ctx.drawImage(tile.played, t.x, 0, TILE_PX, h);
        ctx.restore();
      }
      if (t.x + TILE_PX > mid) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(mid, 0, w - mid, h);
        ctx.clip();
        ctx.drawImage(tile.lit, t.x, 0, TILE_PX, h);
        ctx.restore();
      }
    }
    if (s.loop) {
      ctx.fillStyle = s.colours.loop;
      ctx.fillRect((s.loop.start - from) * pxPerSec, 0, (s.loop.end - s.loop.start) * pxPerSec, h);
    }
    // Drop tiles well off screen.
    if (plan.length) {
      const lo = plan[0].index - KEEP_TILES;
      const hi = plan.at(-1).index + KEEP_TILES;
      for (const i of tiles.keys()) if (i < lo || i > hi) tiles.delete(i);
    }
  }

  return {
    draw,
    /** The song second the playhead was last drawn at (null: no song). */
    drawnAt: () => drawnPos,
    /** Forget the drawn tiles (the colours changed). */
    reset() { key = ""; tiles = new Map(); },
  };
}
