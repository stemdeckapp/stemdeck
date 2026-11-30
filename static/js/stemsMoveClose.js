// What the page shows when StemDeck is asked to close while the desktop shell
// moves the stems folder (#1167 review).
//
// The close waits for the whole move: stopped partway, the next start would
// read an old folder the songs had partly left. The first close is told so,
// with how far the move has got, read from the backend each second. A later
// close is asked whether to close now: the shell then stops the backend,
// writes the saves it held, and closes, and the next start asks for the move
// to be finished (resume_pending_move). So a stuck move never leaves a
// force-kill as the only way out. Text comes in from the caller (main.js), so
// this module has no dependency on i18n and runs in a plain node test.

let waiting = null;
let confirmBox = null;

/**
 * Show that the close waits, once: `message`, and below it
 * `progressText(done, total)` from `readProgress()` every `intervalMs`, until
 * it says the move is over. `doc` and `timers` are stand-ins in tests.
 */
export function showCloseWaiting(
  { message, progressText, readProgress, intervalMs = 1000 },
  doc = document,
  timers = globalThis,
) {
  if (waiting) return waiting;
  const box = doc.createElement("section");
  box.id = "stems-move-wait";
  box.setAttribute("role", "status");
  const msg = doc.createElement("p");
  msg.className = "stems-move-wait-msg";
  msg.textContent = message;
  const progress = doc.createElement("p");
  progress.className = "stems-move-wait-progress";
  box.append(msg, progress);
  doc.body.append(box);
  waiting = box;
  let timer = null;
  const tick = async () => {
    try {
      const p = await readProgress();
      if (p && p.total > 0) progress.textContent = progressText(p.done, p.total);
      if (p && p.moving === false && timer !== null) {
        timers.clearInterval(timer);
        timer = null;
      }
    } catch (e) {
      console.warn("[stems move] could not read the move's progress:", e);
    }
  };
  tick();
  timer = timers.setInterval(tick, intervalMs);
  return box;
}

/**
 * Ask whether to close now, once: `title`, `message`, and two buttons.
 * `closeLabel` calls `onClose` (the buttons then stay disabled while StemDeck
 * closes); `keepLabel` removes the question and calls `onKeep`.
 */
export function showCloseConfirm({ title, message, closeLabel, keepLabel, onClose, onKeep }, doc = document) {
  if (confirmBox) return confirmBox;
  const overlay = doc.createElement("div");
  overlay.id = "stems-move-close-confirm";
  overlay.setAttribute("role", "alertdialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "stems-move-close-title");
  const card = doc.createElement("div");
  card.className = "stems-move-close-card";
  const heading = doc.createElement("h2");
  heading.id = "stems-move-close-title";
  heading.className = "stems-move-close-title";
  heading.textContent = title;
  const body = doc.createElement("p");
  body.className = "stems-move-close-msg";
  body.textContent = message;
  const keep = doc.createElement("button");
  keep.type = "button";
  keep.className = "stems-keep-moving";
  keep.textContent = keepLabel;
  const close = doc.createElement("button");
  close.type = "button";
  close.className = "stems-close-now";
  close.textContent = closeLabel;
  keep.addEventListener("click", () => {
    overlay.remove();
    confirmBox = null;
    onKeep?.();
  });
  close.addEventListener("click", () => {
    keep.disabled = true;
    close.disabled = true;
    onClose?.();
  });
  const actions = doc.createElement("div");
  actions.className = "stems-move-close-actions";
  actions.append(keep, close);
  card.append(heading, body, actions);
  overlay.append(card);
  doc.body.append(overlay);
  keep.focus?.();
  confirmBox = overlay;
  return overlay;
}
