// Rename a track in the library: the pencil on a finished song's row opens
// this dialog (catalog.js). Only the name shown changes, on the server
// (PATCH /api/jobs/{id}/title), so every window and the phone see it. No file
// is renamed.
//
// The dialog waits for the server's answer before it closes and shows the
// name the server kept, never its own guess: a rename shown as saved has been
// written. While the track is renamed, the server keeps the name it was
// imported with, which the dialog shows with a button to put it back.
//
// Built on the folder editor's look (catalog.js openFolderEditor), and kept
// here rather than there because catalog.js is long enough already.

import { applyTranslations, fillTranslation, t } from "./i18n.js";
import { keepTabInside } from "./dialogFocus.js";
import { codeMessage } from "./errorReason.js";
import { TRACK_TITLE_MAX_CHARS, checkTrackTitle, cleanTrackTitle, renameAction } from "./trackName.js";

/**
 * Ask the server to rename track `jobId` to `title`, or to put back the name
 * it was imported with when `title` is null. The name is cleaned here, as
 * the server would, so nothing sends what JSON cannot carry (a lone surrogate
 * from pasted text, which the server cannot read). Resolves, never rejects:
 * { ok: true, title, originalTitle } with the names the server kept, or
 * { ok: false, message } with a sentence to show.
 */
export async function requestTrackTitle(jobId, title) {
  let res;
  try {
    res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/title`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: typeof title === "string" ? cleanTrackTitle(title) : null }),
    });
  } catch (err) {
    console.warn(`[trackRename] could not rename ${jobId}:`, err);
    return { ok: false, message: t("track.rename.failed") };
  }
  const data = await res.json().catch(() => null);
  if (res.ok && typeof data?.title === "string" && data.title) {
    return { ok: true, title: data.title, originalTitle: data.original_title || null };
  }
  if (res.ok) {
    console.warn(`[trackRename] ${jobId}: the answer named no title`, data);
    return { ok: false, message: t("track.rename.failed") };
  }
  // A stems or models folder move refuses every write until the restart: the
  // sentence for its code says so. Any other 409 is a song not finished.
  if (res.status === 409) return { ok: false, message: codeMessage(data) || t("track.rename.notReady") };
  if (res.status === 404) return { ok: false, message: t("track.rename.gone") };
  if (res.status === 422) return { ok: false, message: t("track.rename.invalid", { max: TRACK_TITLE_MAX_CHARS }) };
  console.warn(`[trackRename] ${jobId}: HTTP ${res.status}`, data);
  return { ok: false, message: t("track.rename.failed") };
}

const PENCIL_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`;

/** The pencil the library row shows: the same icon wherever it is drawn. */
export function renameIconSvg() {
  return PENCIL_SVG;
}

let open = null;

/** Close the dialog, if one is open, and give focus back to what opened it. */
export function closeTrackRename() {
  if (!open) return;
  const { overlay, opener, findOpener } = open;
  open = null;
  overlay.remove();
  // The list may have been drawn again meanwhile (a save does that), and the
  // pencil that opened the dialog is then a new element.
  const back = opener?.isConnected ? opener : findOpener?.();
  back?.focus?.();
}

/**
 * Open the rename dialog for one track.
 *
 * @param {object} options
 * @param {string} options.jobId          the track's id
 * @param {string} options.title          the name it shows now
 * @param {string|null} options.originalTitle  the name it was imported with, while renamed
 * @param {HTMLElement} [options.opener]  focused again when the dialog closes
 * @param {() => HTMLElement|null} [options.findOpener]  the opener drawn again, when it was replaced
 * @param {(saved: {title: string, originalTitle: string|null}) => void} options.onSaved
 *        called with the names the server kept, before the dialog closes
 */
export function openTrackRename({ jobId, title, originalTitle = null, opener = null, findOpener = null, onSaved }) {
  closeTrackRename();
  const overlay = document.createElement("div");
  overlay.className = "folder-editor-backdrop track-rename-backdrop";
  overlay.innerHTML = `
    <form class="folder-editor track-rename" role="dialog" aria-modal="true" aria-label="Rename track" data-i18n-aria-label="track.rename.dialogTitle" novalidate>
      <div class="folder-editor-head">
        <span data-i18n="track.rename.dialogTitle">Rename track</span>
        <button class="folder-editor-close track-rename-close" type="button" aria-label="Close" data-i18n-aria-label="track.rename.close">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12"></path>
          </svg>
        </button>
      </div>
      <label class="folder-editor-field">
        <span data-i18n="track.rename.nameLabel">Name</span>
        <input class="folder-editor-name track-rename-name" type="text" dir="auto" maxlength="${TRACK_TITLE_MAX_CHARS * 4}" autocomplete="off" spellcheck="false" />
      </label>
      <div class="track-rename-original" hidden>
        <span class="track-rename-original-text"></span>
        <button class="track-rename-revert" type="button" data-i18n="track.rename.useOriginal">Use original name</button>
      </div>
      <div class="folder-editor-msg track-rename-msg" role="alert" aria-live="polite"></div>
      <div class="folder-editor-actions">
        <button class="folder-editor-cancel track-rename-cancel" type="button" data-i18n="track.rename.cancel">Cancel</button>
        <button class="folder-editor-save track-rename-save" type="submit" data-i18n="track.rename.save">Save</button>
      </div>
    </form>
  `;
  applyTranslations(overlay);

  const form = overlay.querySelector(".track-rename");
  const input = overlay.querySelector(".track-rename-name");
  const msgEl = overlay.querySelector(".track-rename-msg");
  const originalRow = overlay.querySelector(".track-rename-original");
  const revertBtn = overlay.querySelector(".track-rename-revert");
  const saveBtn = overlay.querySelector(".track-rename-save");
  input.value = title || "";
  if (originalTitle) {
    originalRow.hidden = false;
    // One sentence with the name in its place, so word order follows the
    // language. The name is isolated (<bdi>), so a right-to-left name does
    // not reorder the sentence around it, and is text, never markup.
    const nameEl = document.createElement("bdi");
    nameEl.textContent = originalTitle;
    fillTranslation(originalRow.querySelector(".track-rename-original-text"), "track.rename.originalName", { name: nameEl });
  }

  let busy = false;
  const setBusy = (on) => {
    busy = on;
    form.setAttribute("aria-busy", String(on));
    for (const el of form.querySelectorAll("input, button")) el.disabled = on;
    msgEl.classList.toggle("is-status", on);
  };
  const names = { current: title || "", original: originalTitle };
  const tooLongText = () => t("track.rename.tooLong", { max: TRACK_TITLE_MAX_CHARS });
  // Said while the name typed is over the limit, from the moment the dialog
  // opens: a track can already have a longer name (an upload's is cut at
  // 120). It is shown in full, never cut, and Save stays usable while it is
  // the name the track has, or its original: only a new name too long is
  // refused, and Save waits until it is shortened.
  const showLength = () => {
    const over = checkTrackTitle(input.value).error === "tooLong";
    const refused = over && renameAction(input.value, names).action === "refuse";
    saveBtn.disabled = busy || refused;
    if (over) msgEl.textContent = tooLongText();
    else if (msgEl.textContent === tooLongText()) msgEl.textContent = "";
  };

  const send = async (name) => {
    setBusy(true);
    msgEl.textContent = t("track.rename.saving");
    const result = await requestTrackTitle(jobId, name);
    // Closed meanwhile by another dialog opening: the answer still counts.
    if (result.ok) {
      onSaved?.({ title: result.title, originalTitle: result.originalTitle });
      if (open?.overlay === overlay) closeTrackRename();
      return;
    }
    if (open?.overlay !== overlay) return;
    setBusy(false);
    showLength();
    msgEl.textContent = result.message;
    input.focus();
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (busy) return;
    const next = renameAction(input.value, names);
    if (next.action === "refuse") {
      msgEl.textContent = next.error === "empty" ? t("track.rename.empty") : tooLongText();
      input.focus();
      return;
    }
    // The name it has already: nothing to ask the server.
    if (next.action === "close") {
      closeTrackRename();
      return;
    }
    send(next.title);
  });
  revertBtn.addEventListener("click", () => {
    if (!busy) send(null);
  });
  input.addEventListener("input", () => {
    if (busy) return;
    msgEl.textContent = "";
    showLength();
  });
  const cancel = () => {
    if (!busy) closeTrackRename();
  };
  overlay.querySelector(".track-rename-close").addEventListener("click", cancel);
  overlay.querySelector(".track-rename-cancel").addEventListener("click", cancel);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target !== overlay) return;
    // Kept from moving focus to the page, so it can go back to the pencil.
    e.preventDefault();
    cancel();
  });
  overlay.addEventListener("keydown", (e) => {
    // Keys typed in the name stay in the dialog: the studio's shortcuts
    // (space plays, Delete trashes the open song) must not hear them.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
      return;
    }
    keepTabInside(form, e);
  });

  showLength();
  document.body.appendChild(overlay);
  open = { overlay, opener, findOpener };
  input.focus();
  input.select();
}
