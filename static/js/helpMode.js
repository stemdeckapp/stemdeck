// Help mode: Guide in the rail, below Trash, turns the studio into its own manual.
// Pointing at any control listed in HELP, or clicking it, outlines it and shows
// what it does; a pill at the bottom says help mode is on. Clicks are taken by help mode while it is on,
// so exploring never starts an extraction or deletes a song. Esc or Guide
// again turns it off.
//
// The box is titled with the control's own label, which the rest of the app
// already translates, and its text comes from the help.* keys in i18n.js.

import { t } from "./i18n.js";
import { PEDALS } from "./fx/pedalSpecs.js";

/** The Guide rows of the effects pedals' controls (fx/fxRows.js draws them). */
function pedalHelpEntries() {
  const rows = [];
  for (const spec of Object.values(PEDALS)) {
    for (const c of spec.controls) {
      const cls = c.kind === "select" ? "fx-select" : "fx-knob";
      rows.push([`.fx-pedal[data-type="${spec.type}"] .${cls}[data-ctl="${c.id}"]`, c.help, null, c.name]);
    }
  }
  return rows;
}

/** Lane controls name their instrument in the text ("Silences the Drums"). */
const laneName = (el) => el.closest(".mx-row, .lane-header")?.querySelector(".mx-name")?.textContent.trim() || "";
const chipName = (el) => el.textContent.trim();
/** DJ Mode's stem card buttons (M, S, FX) name the stem they are on. */
const stemPartName = (el) => t(`stem.${el.dataset.part}`);
/** The instrument a presence card measures, by its own name ("Drums"), not
 *  the card's heading ("Drum intensity"), so the sentence reads naturally. */
const presenceName = (el) => t(`stem.${el.dataset.stem}`);
/** A row of the Stems popover names its instrument ("Drums"). */
const stemsRowName = (el) => el.closest(".stems-pop-row")?.querySelector(".stems-pop-name")?.textContent.trim() || "";
/** The featured artist's controls name the artist in their sentence. */
const featuredName = (el) => el.closest(".featured-artist")?.querySelector(".featured-name")?.textContent.trim() || "";
/** A partner card in the We Recommend grid, and its links, name the partner. */
const friendName = (el) => el.closest(".lib-friend")?.dataset.friend || "";

// Order matters only where selectors overlap: the first match wins.
const HELP = [
  ["#helpModeBtn", "help.helpMode"],
  // MIDI Learn (controller/learn.js): its pill, the ringed controls, their
  // badges, the conflict choice and the toast's Undo. First, so a ringed
  // control explains Learn while Learn is on.
  [".ctl-learn-pill .ctl-learn-done", "help.ctl.done"],
  [".ctl-learn-pill .ctl-learn-skip", "help.ctl.skip"],
  [".ctl-learn-pill .ctl-conflict-move", "help.ctl.move"],
  [".ctl-learn-pill .ctl-conflict-both", "help.ctl.both"],
  [".ctl-learn-pill .ctl-conflict-cancel", "help.ctl.cancel"],
  [".ctl-learn-pill .ctl-learn-chip", "help.ctl.chip"],
  [".ctl-learn-pill", "help.ctl.pill"],
  [".ctl-badge-remove", "help.ctl.badgeRemove"],
  [".ctl-toast-undo", "help.ctl.undo"],
  [".ctl-learn-target", "help.ctl.ringed"],
  [".daw-brand a", "help.website"],
  ["#uploadFileBtn", "help.upload"],
  ["#fileClear", "help.fileClear"],
  ["#url", "help.search"],
  // The search results under it (search.js), a panel of its own on the body.
  ["#search-panel .search-tab", "help.searchTab"],
  ["#search-panel .search-play", "help.searchPreviewPlay"],
  ["#search-panel .search-seek", "help.searchPreviewSeek"],
  ["#search-panel .search-preview-btn", "help.searchPreview"],
  ["#search-panel .search-row", "help.searchResult"],
  ["#stemAllBtn", "help.stemAll"],
  // The Extract row's chips (stemRowView.js): Vocals and the chips that group
  // stems open a list, so they come before the plain stem chip they also are.
  ['.stem-group-chip[data-stem="vocals"]', "help.stemVocals"],
  [".stem-group-chip[data-group]", "help.stemGroup", chipName],
  [".stem-choice[data-stem]", "help.stemChip", chipName],
  ["#stemMoreBtn", "help.stemMore"],
  // Inside a chip's list: a stem's tick, and the two Vocals modes.
  ['.stem-list-item[data-mode="all"]', "help.vocalCombined"],
  ['.stem-list-item[data-mode="split"]', "help.vocalSplit"],
  // A part DeFormer would make, greyed because DeFormer cannot run here.
  ['.stem-list-item[data-stem][aria-disabled="true"]', "help.stemLocked", chipName],
  [".stem-list-item[data-stem]", "help.stemChip", chipName],
  // The Mode menu (modeUi.js): Practice and Advanced, and the two views
  // that are entered only from it, Karaoke and Performance.
  ['.mode-item[data-mode="practice"]', "help.modePractice"],
  ['.mode-item[data-mode="daw"]', "help.modeAdvanced"],
  ['.mode-item[data-mode="karaoke"]', "help.karaoke"],
  ['.mode-item[data-mode="streamer"]', "help.streamer"],
  ['.mode-item[data-mode="dj"]', "help.modeDj"],
  ["#modeBtn", "help.mode"],
  ["#autoSectionsBtn", "help.detectStructure"],
  ["#autoLyricsBtn", "help.detectLyrics"],
  ['.daw-panel-toggle[data-panel="analysis"]', "help.analysisToggle"],
  ['.daw-panel-toggle[data-panel="sections"]', "help.sectionsToggle"],
  ["#submit", "help.extract"],
  ["#job-cancel", "help.jobCancel"],
  // Try again on the notice a failed Lead + Backing split shows (#832).
  [".split-retry-btn", "help.splitRetry"],
  // Try again on the box a failed link import shows (#175), before the box's
  // plain Try again, whose class it also has.
  [".import-retry-btn", "help.importRetry"],
  // Try again on the stop shown when the desktop library list cannot be
  // opened (storeStop.js, #1023). Its own overlay, not the #error box.
  [".store-retry-btn", "help.storeRetry"],
  // The notice shown when the desktop library list came back from its backup
  // or started empty (storeNotice.js, #1169): its OK, then the notice itself.
  ["#store-notice .store-notice-ok", "help.storeNoticeOk"],
  ["#store-notice", "help.storeNotice"],
  // The question a second close asks while the stems folder moves
  // (stemsMoveClose.js, #1167 review), and the waiting notice before it.
  ["#stems-move-close-confirm .stems-close-now", "help.stemsCloseNow"],
  ["#stems-move-close-confirm .stems-keep-moving", "help.stemsKeepMoving"],
  ["#stems-move-wait", "help.stemsMoveWait"],
  ["#error .retry-btn", "help.errorRetry"],
  ["#error .error-close", "help.errorClose"],
  ["#fav-btn", "help.favorite"],
  ["#np-details-btn", "help.songDetails"],
  ["#sidebarCollapseBtn", "help.toggleLibrary"],
  [".rail-favorites", "help.favorites"],
  [".rail-library", "help.library"],
  [".rail-lyrics", "help.lyrics"],
  [".rail-trash", "help.trash"],
  [".rail-queue", "help.queue"],
  // The notifications panel, before the bell it hangs from.
  ["#notifReleaseDismiss", "help.notifDismiss"],
  ["#notifReleaseCard", "help.notifRelease"],
  ["#notifList .daw-notif-error .daw-notif-dismiss", "help.notifDismiss"],
  ["#notifList .daw-notif-error", "help.notifFailure"],
  ["#notifClearAll", "help.notifClear"],
  [".daw-notif-close", "help.notifClose"],
  ["#notifBtn", "help.notifications"],
  // The We Recommend dialog (catalog.js), which opens in the Guide. The
  // featured artist card at its top (#1092), then the partner grid. The
  // card's pills also carry .lib-friend-pill, so they come first; a pill
  // comes before the card it sits in.
  ["#friendsClose", "help.friendsClose"],
  [".friends-playlist a", "help.friendsPlaylist"],
  [".featured-track", "help.featuredTrack", featuredName],
  [".featured-pill", "help.featuredLink", featuredName],
  [".lib-friend-pill", "help.friendPill", friendName],
  ["a.lib-friend", "help.friendCard", friendName],
  [".lib-friend-multi", "help.friendCardMulti", friendName],
  ["#friendsBtn", "help.recommend"],
  ["#settingsBtn", "settings"],
  ["#aboutBtn", "help.about"],
  // The link under a picture in the artist box (artistInfo.js).
  [".artist-image-credit a", "help.artistImageCredit"],
  // The Donate dialog (donate.js), opened from the rail. The button and each
  // way's tile show only once its link is set (donateLinks.js). A way whose
  // page takes no amount has a tile that is a link to it (a); one that takes
  // an amount from an {amount} template is a choice (button) (#1037).
  ["#donateClose", "help.donateClose"],
  ['a.donate-way[data-way="stripe"]', "help.donateWayStripeLink"],
  ['button.donate-way[data-way="stripe"]', "help.donateWayStripePick"],
  ['a.donate-way[data-way="liberapay"]', "help.donateWayLiberapayLink"],
  ['button.donate-way[data-way="liberapay"]', "help.donateWayLiberapayPick"],
  [".donate-preset", "help.donatePreset"],
  ["#donateCustom", "help.donateCustom"],
  ["#donateGo", "help.donateGo"],
  ["#donateQr", "help.donateQr", null, "donate.qrAlt"],
  ["#donateShare", "help.donateShare"],
  ["#donateStar", "help.donateStar"],
  // Icon-only follow links: the Guide titles them from donate.followOn.
  ["#donateInstagram", "help.donateInstagram", (el) => el.dataset.name, "donate.followOn"],
  ["#donateX", "help.donateX", (el) => el.dataset.name, "donate.followOn"],
  ["#donateBtn", "help.donate"],
  // The dialog the desktop network switch opens to restart StemDeck (#859).
  [".net-restart-go", "help.netRestartGo"],
  [".net-restart-cancel", "help.netRestartCancel"],
  [".net-restart-retry", "help.netRestartRetry"],
  // The dialog the pencil on a library row opens (trackRename.js), on the body.
  [".track-rename .track-rename-name", "help.trackRenameName", null, "track.rename.nameLabel"],
  [".track-rename .track-rename-revert", "help.trackRenameOriginal"],
  [".track-rename .track-rename-save", "help.trackRenameSave"],
  [".track-rename .track-rename-cancel", "help.trackRenameCancel"],
  [".track-rename .track-rename-close", "help.trackRenameClose", null, "track.rename.close"],
  ["#catalogSearch, #catalogToggle", "help.searchLibrary"],
  // The pencil on a finished song's row: renames it (trackRename.js). Before
  // DJ Mode's row entry below, which would otherwise answer for it there.
  ["#catalogList .cat-item .cat-rename", "help.songRename", null, "track.rename.button"],
  // The library as DJ Mode's crate (catalog.js, dj/djLibrary.js): these
  // exist only while DJ Mode shows its decks, so they come before the
  // library's own rows and folders they sit on.
  ["#catalogDeckSort", "help.djSort", null, "library.deck.sort"],
  ["#catalogList .cat-deck-load", "help.djLoad"],
  ["#catalogList .cat-deck-queue", "help.djLibQueue"],
  ["#catalogList .cat-ondeck", "help.djOnDeck"],
  ["#catalogList .cat-fits", "help.djFits", null, "library.deck.fits"],
  ['#catalogList .deck-collection[data-collection="recent"] .folder-head', "help.djRecent"],
  ['#catalogList .deck-collection[data-collection="list"] .folder-head', "help.djList"],
  ["#catalogList .cat-item.deck-row", "help.djSong"],
  ["#newFolderBtn", "help.newFolder"],
  ["#clearBinBtn", "help.emptyTrash"],
  ["#catalogList .folder-head .f-subfolder", "help.folderSub"],
  ["#catalogList .folder-head .f-del", "help.folderDelete"],
  ["#catalogList .folder-head", "help.folder"],
  ["#catalogList .cat-item .cat-del", "help.songTrash"],
  ["#catalogList .cat-item .cat-extract", "help.songExtract"],
  // A Queue row's remove button (#772): stops the extraction, keeps the song.
  ["#catalogList .queue-row .queue-cancel", "help.queueStop"],
  ["#catalogList .queue-row .queue-top", "help.queueTop"],
  ["#catalogList .queue-row.queue-running", "help.queueRunning"],
  ["#catalogList .queue-row", "help.queueRow"],
  ["#catalogList .queue-start-btn", "help.queueStart"],
  ["#catalogList .cat-item.in-trash", "help.trashedSong"],
  ["#catalogList .cat-item", "help.song"],
  // A quantized copy under its song (catalog.js renderCopyRows, #1423): before
  // the version rows, which share its classes.
  ["#catalogList .cat-version-copy .cat-copy-action", "help.quantizeCopyAction"],
  ["#catalogList .cat-version-copy", "help.quantizeCopy"],
  // A version of a song, under its row (#804).
  ["#catalogList .cat-version .cat-version-del", "help.versionRowDelete"],
  ["#catalogList .cat-version", "help.versionRow"],
  // The Lyrics view of the sidebar (lyrics.js). Align and Sync lines come
  // before the plain links, which share their class.
  ["#lyricsPanel .lyrics-line", "help.lyricsLine"],
  ["#lyricsPanel .lyrics-text[tabindex]", "help.lyricsText"],
  ["#lyricsPanel .lyrics-edit", "help.lyricsEdit"],
  // The Align panel and the Sync lines panel under the links, and the
  // controls of the line in hand while syncing.
  ["#lyricsAlign .lyrics-align-start", "help.lyricsAlignStart"],
  ["#lyricsAlign .lyrics-align-nudge", "help.lyricsAlignNudge"],
  ["#lyricsAlign .lyrics-align-detect", "help.lyricsAlignDetect"],
  ["#lyricsAlign .lyrics-align-reset", "help.lyricsAlignReset"],
  ["#lyricsAlign .lyrics-align-done", "help.lyricsAlignDone"],
  ["#lyricsAlign .lyrics-align-sync", "help.lyricsSync"],
  ["#lyricsSync .lyrics-sync-tap", "help.lyricsSyncTap", null, "lyrics.sync.tap"],
  ["#lyricsSync .lyrics-sync-undo", "help.lyricsSyncUndo"],
  ["#lyricsSync .lyrics-sync-opt-leadIn", "help.lyricsSyncLeadIn"],
  ["#lyricsSync .lyrics-sync-opt-snap", "help.lyricsSyncSnap"],
  ["#lyricsSync .lyrics-sync-opt-ripple", "help.lyricsSyncRipple"],
  ["#lyricsSync .lyrics-sync-retime", "help.lyricsSyncRetime"],
  ["#lyricsSync .lyrics-sync-detected", "help.lyricsSyncResetDetected"],
  ["#lyricsSync .lyrics-sync-original", "help.lyricsSyncResetOriginal"],
  ["#lyricsSync .lyrics-align-done", "help.lyricsLaneDone"],
  ["#lyricsPanel .lyrics-line-tools .lyrics-line-here", "help.lyricsLineHere"],
  ["#lyricsPanel .lyrics-line-tools .lyrics-align-nudge", "help.lyricsLineNudge"],
  ["#lyricsPanel .lyrics-align-toggle", "help.lyricsAlign"],
  ["#lyricsPanel .lyrics-sync-toggle", "help.lyricsSync"],
  ["#lyricsPanel .lyrics-version", "help.lyricsVersion"],
  // Import .lrc, and Replace lyrics once the song has some.
  ["#lyricsPanel .lyrics-import", "help.lyricsImport"],
  ["#lyricsPanel .lyrics-link[aria-expanded]", "help.lyricsVersions"],
  ["#lyricsPanel .lyrics-detect", "help.lyricsDetect"],
  ["#lyricsPanel .lyrics-detect-cancel", "help.lyricsDetectCancel"],
  ["#lyricsPanel .lyrics-remove", "help.lyricsRemove"],
  ["#lyricsPanel .lyrics-link", "help.lyricsLookUp"],
  // The sections bar (sections.js): the lock and the cross sit inside a block.
  ["#sectionsAddBtn", "help.addSection"],
  ["#sectionsClearBtn", "help.clearSections"],
  ["#sectionsHideBtn", "help.sectionsHide"],
  [".section-block .section-lock", "help.sectionLock"],
  [".section-block .section-del", "help.sectionDelete"],
  [".section-block", "help.section"],
  // The Tags bar under it (timelineTags.js, #1075): the cross sits inside a tag.
  ["#tagsAddBtn", "help.addTag"],
  [".tag-mark .tag-loop", "help.tagLoop"],
  [".tag-mark .tag-del", "help.tagDelete"],
  [".tag-mark", "help.tag"],
  // The lyrics lane, shown while Sync lines is on (lyricsLane.js).
  ["#lyricsLaneDone", "help.lyricsLaneDone"],
  [".lyr-mark", "help.lyricsMark"],
  // The Stems control in the mixer header and its popover (stemsControl.js).
  ["#laneStemsBtn", "help.stemsButton"],
  // A DeFormer part's row (stemsControl.js): unticked beside a ticked part of
  // its instrument it stays a lane, muted. Before the general row, which
  // would match it too.
  [".stems-pop-row[data-part]", "help.stemsPart", stemsRowName],
  [".stems-pop-row", "help.stemsLane", stemsRowName],
  ['.stems-pop-seg-btn[data-form="combined"]', "help.stemsVoiceCombined"],
  ['.stems-pop-seg-btn[data-form="split"]', "help.stemsVoiceSplit"],
  [".stems-pop-split", "help.stemsSplit"],
  [".stems-pop-reset", "help.stemsReset"],
  [".stems-pop-apply", "help.stemsApply"],
  // The song's versions, at the foot of the Stems popover (#804).
  ["#laneVersionSelect", "help.versionSelect"],
  [".stems-pop-vname", "help.versionName"],
  [".stems-pop-vrename", "help.versionRename"],
  [".stems-pop-vnew", "help.versionSaveNew"],
  [".stems-pop-vdelete", "help.versionDelete"],
  ["#t-rec", "help.record"],
  ["#t-rec-opts", "help.recOptions"],
  ["#ctl-indicator", "help.ctl.indicator"],
  // The recording panel opened by the arrow beside Record (recordUi.js), and
  // its video part (video/videoTake.js).
  ["#recSettingsLink", "help.recSettingsLink"],
  // The links the panel adds to its messages: no input found, no track yet.
  ["#recPermission .rec-link", "help.recSettingsLink"],
  ["#recStatus .rec-link", "help.addTrack"],
  [".rec-check:has(#recMonitor)", "help.recMonitor"],
  ["#recMonitorStatus", "help.recMonitorStatus"],
  ["#recMonitorMismatch", "help.recMonitorMismatch"],
  ["#recPanel .rec-mute", "help.recMute"],
  ["#recKeep", "help.recKeep"],
  ["#recDiscard", "help.recDiscard"],
  [".vid-toggle", "help.vidCamera"],
  // Each camera take's sound and picture sync: the same control as
  // Performance's (video/syncControl.js), its buttons and nudge first.
  [".vid-sync-reset", "help.avSyncReset", null, "avsync.reset"],
  [".vid-sync-measure", "help.avSyncMeasure", null, "avsync.measureAgain"],
  [".vid-sync-step, .vid-sync-range, .vid-sync-label, .vid-sync-value", "help.avSyncNudge", null, "avsync.nudge"],
  [".vid-sync", "help.vidSync", null, "avsync.title"],
  [".vid-span", "help.vidSpan"],
  [".vid-make", "help.vidMake"],
  [".vid-stop", "help.vidStop"],
  [".vid-download", "help.vidDownload"],
  ["#addTrackBtn", "help.addTrack"],
  ["#addVideoTrackBtn", "help.addVideoTrack"],
  [".track-tool.track-preview", "help.trackPreview", laneName],
  // The preview window that button opens (video/videoPreview.js).
  [".video-preview-close", "help.videoPreviewClose"],
  [".video-preview", "help.videoPreview"],
  [".track-tool.track-delete", "help.trackDelete", laneName],
  [".track-arm", "help.trackArm", laneName],
  [".track-input", "help.trackInput", laneName],
  [".track-lane .take-menu-btn", "help.trackMenu", laneName],
  [".take-folder-toggle", "help.takeFolder", laneName],
  [".take-folder-row .take-play", "help.takePlay", laneName],
  [".take-folder-row .take-folder-menu-btn", "help.takeMenu", laneName],
  [".mx-fader", "help.volume", laneName],
  [".lane-key-step.up", "help.laneKeyUp", laneName],
  [".lane-key-step.down", "help.laneKeyDown", laneName],
  [".lane-key-value", "help.laneKey", laneName, "help.laneKeyTitle"],
  [".mx-btn.mute", "help.mute", laneName],
  [".mx-btn.solo", "help.solo", laneName],
  // The MIDI chip under the Model chip on every lane, and the
  // MIDI row it opens (laneMidiRows.js, Advanced mode). Its Download link is
  // an a.lane-dl and the chip an .eq-tab, so these come before both entries.
  [".midi-tab", "help.midiTab"],
  [".midi-transcribe", "help.midiTranscribe"],
  [".midi-rerun", "help.midiRerun"],
  [".midi-retry", "help.midiRetry"],
  [".midi-cancel", "help.midiCancel"],
  [".midi-download", "help.midiDownload"],
  [".midi-remove", "help.midiRemove"],
  [".midi-source-btn", "help.midiSource", null, "laneMidi.source.label"],
  // The piano roll over a lane's waveform: pointable only while the Guide
  // is on (waves.css), so it is matched before the waves column.
  [".midi-roll", "help.midiRoll", null, "help.midiRollTitle"],
  // A lane's download button while the lane has a MIDI file, and its menu.
  [".lane-dl-opt[data-choice=\"audio\"]", "help.dlAudio"],
  [".lane-dl-opt[data-choice=\"midi\"]", "help.dlMidi"],
  [".lane-dl-opt[data-choice=\"both\"]", "help.dlBoth"],
  [".lane-dl[aria-haspopup]", "help.downloadMidi", laneName],
  [".lane-dl", "help.download", laneName],
  ['.daw-meta-card[data-meta="key"]', "help.meta.key"],
  ['.daw-meta-card[data-meta="bpm"]', "help.meta.bpm"],
  ['.daw-meta-card[data-meta="lufs"]', "help.meta.lufs"],
  // The note under the cards after an older song was measured again (#923).
  ["#loudness-note-dismiss", "help.meta.loudnessNoteDismiss"],
  ['.daw-meta-card[data-meta="duration"]', "help.meta.duration"],
  ['.daw-meta-card[data-meta="dr"]', "help.meta.dr"],
  ['.daw-meta-card[data-meta="stability"]', "help.meta.stability"],
  [".stem-presence-panel .stem-card[data-stem]", "help.presence", presenceName],
  // The timeline's zoom control, floating over the ruler's right end (#1164).
  ["#waveZoomOut", "help.timelineZoomOut", null, "timeline.zoomOut"],
  ["#waveZoomIn", "help.timelineZoomIn", null, "timeline.zoomIn"],
  ["#waveZoomFit", "help.timelineFit", null, "timeline.fit"],
  ["#ruler-time", "help.waves", null, "help.wavesTitle"],
  // The Master drawer (masterPanel.js). Its power button and its EQ reuse
  // the EQ panels' classes, so these come before the EQ entries.
  [".master-close", "help.masterClose", null, "master.close"],
  [".master-power", "help.masterPower", null, "master.title"],
  [".master-presets", "help.masterPresets", null, "master.presetsAria"],
  [".master-target, .master-ceiling", "help.masterFields", null, "master.helpFieldsTitle"],
  [".master-glue", "help.masterGlue", null, "master.glue"],
  [".master-listen", "help.masterListen", null, "master.listen"],
  [".master-readout", "help.masterReadout", null, "master.helpReadoutTitle"],
  [".master-excerpt", "help.masterExcerpt", null, "master.excerpt"],
  [".master-meters", "help.masterMeters", null, "master.meters"],
  // A live input's effects in the recording panel (capture/liveFxUi.js):
  // the lanes' strip, so these come before its entries and say what
  // differs for an input. Cards, their on and off, and the pedals' knobs
  // read the same on both.
  ["#recLiveFx .rec-live-head", "help.liveFx", null, "rec.liveFx.title"],
  ["#recLiveFxTrack", "help.liveFxTrack", null, "rec.liveFx.track"],
  ["#recLiveFx .fx-power", "help.liveFxPower"],
  ["#recLiveFx .fx-inst", "help.liveFxInstrument", null, "fx.inst.label"],
  ["#recLiveFx .fx-trim", "help.liveFxTrim", null, "fx.trim"],
  ["#recLiveFx .fx-meter", "help.liveFxMeter", null, "fx.meter"],
  ["#recLiveFx .fx-clip", "help.liveFxClip", null, "rec.liveFx.clip"],
  ["#recLiveFx .rec-live-low", "help.liveFxLow", null, "rec.liveFx.low"],
  ["#recLiveFxLatency", "help.liveFxLatency"],
  ["#recLiveFx .fx-add", "help.liveFxAdd", null, "fx.add"],
  ["#recLiveFx .fx-preset", "help.liveFxPreset", null, "fx.preset.label"],
  // Performance's two tabs over the timeline card (streamer/streamerTabs.js).
  ["#streamerTab-timeline", "help.smTabTimeline", null, "streamer.tabs.timeline"],
  ["#streamerTab-effects", "help.smTabEffects", null, "streamer.tabs.effects"],
  // Performance's Hear myself and live effects, its Effects tab
  // (streamer/streamerFx.js): the strip runs left to right as on a lane.
  // What reads the same as the recording panel's uses the same sentence.
  ["#streamerHear", "help.smMonitor", null, "rec.monitor"],
  ["#streamerMonitorLevel, #streamerMonitorLevelLabel", "help.smMonitorLevel", null, "streamer.fx.monitorLevel"],
  ["#streamerFxTitle", "help.smFx", null, "rec.liveFx.title"],
  ["#streamerFx .fx-power", "help.liveFxPower"],
  ["#streamerFx .fx-inst-wrap, #streamerFx .fx-inst", "help.smFxInstrument", null, "fx.inst.label"],
  ["#streamerFx .fx-trim", "help.liveFxTrim", null, "fx.trim"],
  ["#streamerFx .fx-meter", "help.liveFxMeter", null, "fx.meter"],
  ["#streamerFx .fx-clip", "help.liveFxClip", null, "rec.liveFx.clip"],
  ["#streamerFx .sm-fx-low", "help.liveFxLow", null, "rec.liveFx.low"],
  ["#streamerFxLatency", "help.liveFxLatency"],
  ["#streamerFx .fx-add", "help.liveFxAdd", null, "fx.add"],
  ["#streamerFx .fx-preset", "help.liveFxPreset", null, "fx.preset.label"],
  ["#streamerFx .fx-card-power", "help.fxCardPower"],
  ["#streamerFx .fx-card-remove", "help.fxCardRemove"],
  ["#streamerFx .fx-card", "help.fxCard"],
  // The take lane's Effects switch, beside its mute.
  ["#streamer .sm-tl-fx", "help.smTakeFx", null, "streamer.lane.takeFx"],
  // The two lanes' volume sliders, along the bottom of their labels.
  ["#streamer .sm-tl-vol-backing", "help.smBackingVolume", null, "streamer.lane.backingVolume"],
  ["#streamer .sm-tl-vol-take", "help.smTakeVolume", null, "streamer.lane.takeVolume"],
  // The Backing lane's Recorded tracks button and its list: each recorded
  // track's mute (a row, named by its track), then the button and the list.
  ["#streamer .sm-bt-row", "help.smBackingTrackMute"],
  ["#streamer .sm-tl-tracks, #streamer .sm-bt", "help.smBackingTracks", null, "streamer.lane.tracks"],
  // The effects chain (fx/fxRows.js, Advanced mode). Its tab and power
  // button reuse the EQ's classes, so these come before the EQ entries.
  [".fx-tab", "help.fxTab"],
  [".fx-power", "help.fxPower"],
  [".fx-inst", "help.fxInstrument", null, "fx.inst.label"],
  [".fx-trim", "help.fxTrim", null, "fx.trim"],
  [".fx-meter", "help.fxMeter", null, "fx.meter"],
  [".fx-add-item", "help.fxAddItem"],
  [".fx-add", "help.fxAdd", null, "fx.add"],
  [".fx-card-power", "help.fxCardPower"],
  [".fx-card-remove", "help.fxCardRemove"],
  [".fx-card", "help.fxCard"],
  [".fx-preset", "help.fxPreset", null, "fx.preset.label"],
  // Every pedal's selects and knobs, from the pedal specs themselves, so a
  // control cannot exist without its Guide sentence (each spec control names
  // its help.* key; the knob or select carries its pedal's type).
  ...pedalHelpEntries(),
  // The Model chip, a column of its own in a lane's header beside the key,
  // and the model row it opens (laneModelRows.js, Advanced mode). The chip
  // and the buttons reuse the EQ's classes, so these come before the EQ entries.
  [".model-tab", "help.modelTab"],
  [".model-select", "help.modelSelect"],
  [".model-reextract", "help.modelReextract"],
  [".model-undo", "help.modelUndo"],
  [".model-keep", "help.modelKeep"],
  [".model-cancel", "help.modelCancel"],
  // EQ tab and panels. Inside .waves-column and the mixer rows, so before them.
  [".eq-tab", "help.eqTab"],
  [".eq-power", "help.eqPower"],
  [".eq-toolbar .eq-ab", "help.eqAb", null, "help.eqAbTitle"],
  [".eq-toolbar .eq-undo, .eq-toolbar .eq-redo", "help.eqUndo", null, "help.eqUndoTitle"],
  [".eq-toolbar .eq-reset", "help.eqReset", null, "eq.reset"],
  [".eq-toolbar .eq-suggest-btn", "help.eqSuggest", null, "suggest.button"],
  [".eq-suggest-card", "help.eqSuggestCard", null, "suggest.title"],
  [".eq-preset", "help.eqPresets", null, "eq.presets"],
  [".eq-out", "help.eqOut", null, "eq.out"],
  [".eq-analyzer", "help.eqAnalyzer", null, "eq.analyzer"],
  [".eq-band-list", "help.eqBands", null, "help.eqBandsTitle"],
  [".eq-graph-wrap", "help.eqGraph", null, "help.eqGraphTitle"],
  [".eq-plate", "help.eqPedal", null, "help.eqPedalTitle"],
  [".eq-pedal-curve", "help.eqCurve", null, "help.eqCurveTitle"],
  [".eq-voice-panel", "help.eqVoice", null, "eq.panel.voice"],
  // Inside .waves-column, so before it: a take lane is its own control.
  [".take-folder-lane", "help.takeLane", null, "rec.folder.play"],
  [".loop-grip", "help.loopGrip", null, "loop.dragOut"],
  [".waves-column", "help.waves", null, "help.wavesTitle"],
  // The beat grid editor's toolbar, opened by Grid in the click options
  // (beatgridUi.js).
  ["#bg-tool-move", "help.bgMove"],
  ["#bg-tool-insert", "help.bgAdd"],
  ["#bg-tool-delete", "help.bgDelete"],
  ["#bg-tool-bar", "help.bgBar"],
  [".bg-check:has(#bg-ripple)", "help.bgRipple"],
  [".bg-check:has(#bg-snap)", "help.bgSnap"],
  [".bg-meter", "help.bgBarLen", null, "beatgrid.barAria"],
  [".bg-tempo", "help.bgTempo", null, "beatgrid.tempoAria"],
  [".bg-check:has(#bg-lock)", "help.bgLock"],
  ["#bg-undo, #bg-redo", "help.bgUndo", null, "help.eqUndoTitle"],
  ["#bg-reset", "help.bgReset"],
  ["#bg-done", "help.bgDone"],
  // Quantize to grid (quantizeDialog.js, #1423): its button in the grid
  // editor and the dialog's controls.
  ["#bg-quantize", "help.quantize"],
  ["#quantizeTempo, .quantize-tempo", "help.quantizeTempo", null, "quantize.tempoAria"],
  ["#quantizePlan", "help.quantizePlan", null, "quantize.title"],
  ["#quantizeStart", "help.quantizeStart"],
  ["#quantizeClose, #quantizeCancel", "help.quantizeCancel"],
  ["#t-stop", "help.stop"],
  ["#t-play", "help.play"],
  ["#t-loop", "help.loop"],
  ["#t-loop-snap", "help.loopSnap"],
  ["#t-ruler-unit", "help.positionUnit", null, "position.unitAria"],
  ["#t-loop-start", "help.loopStart"],
  ["#t-loop-end", "help.loopEnd"],
  ["#t-speed-wrap", "help.speed", null, "speed.group"],
  // The master volume: the footer's slider (Practice, Advanced) and Performance's own.
  ["#t-master-vol-wrap", "help.masterVolume", null, "masterVolume.aria"],
  ["#streamerMasterVolume", "help.masterVolume", null, "masterVolume.aria"],
  ["#t-pitch-down", "help.keyDown"],
  ["#t-pitch-up", "help.keyUp"],
  ["#t-pitch-reset", "help.keyReset"],
  ["#t-metro", "help.click"],
  ["#t-metro-vol-btn", "help.clickVolume"],
  ["#t-metro-vol-panel", "help.clickVolume", null, "click.volumeAria"],
  ["#t-metro-more", "help.clickMore"],
  // The click options: inline when they fit, else in the popover above.
  ["#t-metro-countin", "help.clickCountIn"],
  ["#t-metro-bar", "help.clickAccent"],
  ["#t-metro-bar-custom", "help.clickBeats"],
  ["#t-metro-group", "help.clickGroup"],
  ["#t-metro-edit", "help.clickGrid", null, "click.editTitle"],
  ["#t-metro-showgrid", "help.clickShowGrid", null, "click.showGridTitle"],
  [".metro-mult", "help.clickRate", null, "click.rateAria"],
  ["#t-metro-sound", "help.clickSound", null, "click.soundAria"],
  ["#t-master-btn", "help.masterChip", null, "master.title"],
  ["#t-export-btn", "help.export"],
  // The Export menu's parts.
  // Opus (#1178): before the toggle, so the button explains itself.
  ["#t-fmt-opus", "help.exportOpus"],
  [".export-format-toggle", "help.exportFormat", null, "export.formatAria"],
  // Shown when StemDeck's FFmpeg has no libopus (#1178).
  [".export-opus-unavailable", "help.exportOpusUnavailable"],
  ["#t-export-click-wrap", "help.exportClick"],
  ["#t-export-count-in-wrap", "help.exportCountIn"],
  ["#t-export-midi-wrap", "help.exportMidi"],
  ["#t-export-master", "help.masterExportRow", null, "master.title"],
  ["#t-export-mix", "help.exportMix"],
  ["#t-export-stems", "help.exportStems"],
  ["#t-export-reaper", "help.exportReaper"],
  ["#t-export-open-reaper", "help.openReaper"],
  ["#t-export-region", "help.exportRegion"],
  // Shown when a transposed mix cannot be exported (#858).
  [".export-transpose-unavailable", "help.exportTransposeUnavailable"],
  // Performance Mode's two windows (streamer.js): the live camera and the
  // take review, and the Live | Take switch shown when only one window fits.
  ["#streamer .sm-view-switch", "help.smViewSwitch"],
  ["#streamer .sm-review", "help.smReview"],
  // Allow or Retry, over the live window and under each device select.
  ["#streamer .sm-cam-act, #streamer .sm-dev-act", "help.smDeviceAct"],
  // The head row, the undo of the scene and the timeline's ruler.
  ["#streamer .sm-aspect", "help.smAspect", null, "streamer.aspectAria"],
  ["#streamer .sm-safe", "help.smSafeZones"],
  ["#streamer .sm-output-btn", "help.smOutputToggle"],
  ["#streamer .sm-stop", "help.smStop"],
  ["#streamer .sm-play", "help.play"],
  ["#streamer .sm-history", "help.smUndo", null, "help.eqUndoTitle"],
  // The speed's own card after the clock: its steps and box (the footer's one value).
  ["#streamer .sm-speed", "help.smSpeed", null, "speed.group"],
  ["#streamer .sm-tl-ruler", "help.smRuler", null, "streamer.position"],
  // A section's marker over the timeline, named by its section.
  ["#streamer .sm-marker", "help.smMarker"],
  // The REC button sits inside the live window, so it comes first. Its own
  // name: the badge reads "READY" or the time, which says nothing about it.
  ["#streamer .sm-rec", "help.smRec", null, "streamer.recOn"],
  // Its own name: the REC badge's "READY" is the first text inside it.
  ["#streamer .sm-preview", "help.smPreview", null, "streamer.previewHint"],
  // The Recording & Output card (streamer.js buildSide): each field with its label.
  ["#streamer .sm-select:has(#streamerVideoSrc), #streamer label[for=streamerVideoSrc]", "help.smVideoSource", null, "streamer.videoSource"],
  ["#streamer .sm-select:has(#streamerAudioSrc), #streamer label[for=streamerAudioSrc]", "help.smAudioSource", null, "streamer.audioSource"],
  ["#streamer .sm-out-col:has(#streamerRes)", "help.smResolution", null, "streamer.resolution"],
  ["#streamer .sm-out-col:has(#streamerFps)", "help.smFps", null, "streamer.fps"],
  ["#streamer .sm-in-settings", "help.recSettingsLink"],
  ['#streamer .sm-switch-row[data-setting="recordMixedAudio"]', "help.smMixedAudio"],
  ['#streamer .sm-switch-row[data-setting="autoStopAtEnd"]', "help.smAutoStop"],
  ["#streamer .sm-export-cancel", "help.smExportCancel"],
  ["#streamer .sm-export-raw", "help.smSaveRaw"],
  // The Export menu (streamer.js buildExportMenu): its format
  // tabs, the DaVinci Resolve options, the action row (titled by its own
  // text: Export MP4, Export for DaVinci Resolve or Try again), the button.
  ["#streamer .sm-export-fmts", "help.smExportFormat", null, "export.formatAria"],
  ['#streamer .sm-export-opt[data-opt="stems"]', "help.smExportStems", null, "streamer.export.stems"],
  ['#streamer .sm-export-opt[data-opt="click"]', "help.smExportClick", null, "export.includeClick"],
  ["#streamer .sm-export-run", "help.smExportRun"],
  ["#streamer .sm-export-go", "help.smExport", null, "streamer.export.menu"],
  ["#streamer .sm-export-reveal", "help.smReveal", null, "streamer.export.reveal"],
  // Sound and picture sync under the export (syncControl.js): its buttons
  // and the nudge first, then the group around them.
  ["#streamer .sm-sync-reset", "help.avSyncReset", null, "avsync.reset"],
  ["#streamer .sm-sync-measure", "help.avSyncMeasure", null, "avsync.measureAgain"],
  ["#streamer .sm-sync-step, #streamer .sm-sync-range, #streamer .sm-sync-label, #streamer .sm-sync-value", "help.avSyncNudge", null, "avsync.nudge"],
  ["#streamer .sm-sync", "help.avSync", null, "avsync.title"],
  ["#streamer .sm-part", "help.smPart", null, "streamer.part.label"],
  // The timeline's take lanes (streamer.js paintTakeRows): a row per take of
  // the Performance track, its label (a button, named "Take 2") and its wave
  // (named by its title, "Play Take 2"), and its Delete ("Delete Take 2").
  ["#streamer .sm-tl-take-del", "help.smTakeDelete"],
  ["#streamer .sm-tl-take-label, #streamer .sm-tl-take-row", "help.smTakeLane"],
  // The Take Timeline's zoom and its trim handles (the handles name themselves).
  ["#streamer .sm-zoom", "help.smZoom", null, "streamer.zoom"],
  ["#streamer .sm-tl-trim", "help.smTrim"],
  // Karaoke Mode's own controls (karaoke/karaoke.js). The fullscreen view is
  // a layer on the page body, so its exit button is matched by its own class.
  [".kk-fs-btn", "help.kkFullscreen"],
  [".kk-fs-exit", "help.kkFullscreenExit"],
  [".kk-fs-play", "help.play"],
  // Shown in place of the lyrics when the song has none with timing.
  [".kk-empty-btn", "help.kkOpenLyrics"],
  ["#karaoke .kk-bar", "help.kkProgress"],
  ["#karaoke .kk-key", "help.kkKey", null, "karaoke.key"],
  // The backing track's card has no switch: it always plays.
  ["#karaoke .kk-stem.fixed", "help.kkStemFixed"],
  ["#karaoke .kk-stem", "help.kkStem", chipName],
  ["#karaoke .kk-side, #karaoke .kk-side-strip", "help.kkQueue", null, "karaoke.tabQueue"],
  ["#karaoke .kk-voice", "help.kkVoice", null, "karaoke.voiceForm"],
  ["#karaoke .kk-transport", "help.kkTransport", null, "karaoke.transport"],
  // DJ Mode (dj/dj.js): its header, the decks, the mixer, the library and
  // Auto-mix, then the Playlist and Timeline (the Queue's set), the join
  // editor they share, and the Export preview. The layer covers the studio,
  // so every selector starts at #djMode.
  ['#djMode .dj-rec', "help.djRecord"],
  ['#djMode .dj-rec-toggle', "help.djRecordToggle"],
  ['#djMode .dj-rec-save', "help.djRecordSave"],
  ['#djMode .dj-rec-export', "help.djExport"],
  ['#djMode .dj-tab[data-view="decks"]', "help.djTabDecks"],
  ['#djMode .dj-tab[data-view="playlist"]', "help.djTabPlaylist"],
  ['#djMode .dj-tab[data-view="timeline"]', "help.djTabTimeline"],
  ['#djMode .dj-hslider[data-vol="phones"]', "help.djPhonesVolume", null, "dj.head.phonesAria"],
  ['#djMode .dj-head-select', "help.djCueOutput", null, "dj.cue.outputAria"],
  ['#djMode .dj-hslider[data-vol="master"]', "help.djMasterVolume", null, "dj.head.masterAria"],
  ['#djMode .dj-level-simple', "help.djSimple"],
  ['#djMode .dj-level-pro', "help.djPro"],
  ['#djMode .dj-pro-badge', "help.djProActive"],
  ['#djMode .dj-ov-strip', "help.djWaveform"],
  ['#djMode .dj-ov-status', "help.djBeatStatus"],
  ['#djMode .dj-phase', "help.djPhase"],
  ['#djMode .dj-deck-tempo', "help.djBpm"],
  ['#djMode .dj-deck-title', "help.djDeckSong"],
  ['#djMode .dj-deck-missing', "help.djMissingStems"],
  ['#djMode .dj-fit', "help.djKeyFit"],
  // While the decks' tempos are aligned the platter also says what its golden ring means.
  ['#djMode .dj-platter.is-aligned', "help.djPlatterAligned"],
  ['#djMode .dj-platter', "help.djPlatter"],
  ['#djMode .dj-pad-play', "help.djPlay"],
  ['#djMode .dj-pad-cue', "help.djCue"],
  ['#djMode .dj-pad-sync', "help.djMatch"],
  ['#djMode .dj-chip[data-beats]', "help.djLoop"],
  ['#djMode .dj-jump-section', "help.djJumpSection"],
  ['#djMode .dj-jump-cue', "help.djJumpCue"],
  ['#djMode .dj-jump.is-add', "help.djAddCue"],
  ['#djMode .dj-fader-tall', "help.djSpeed"],
  // Pro's stem cards: each stem's M, S and FX, named by their stem; then
  // Simple's Parts chips (the same switch as M).
  ['#djMode .dj-stem-mute', "help.djStemMute", stemPartName],
  ['#djMode .dj-stem-solo', "help.djStemSolo", stemPartName],
  ['#djMode .dj-stem-fx', "help.djStemFx", stemPartName],
  ['#djMode .dj-part', "help.djPart", chipName],
  ['#djMode .dj-fx-pick[data-fx="echo"]', "help.djFxEcho"],
  ['#djMode .dj-fx-pick[data-fx="reverb"]', "help.djFxReverb"],
  ['#djMode .dj-fx-pick[data-fx="flanger"]', "help.djFxFlanger"],
  // Titled by its caption: the knob's first visible line is its value ("43%").
  ['#djMode .dj-eq-ctl[data-fx-wet]', "help.djFxWet", null, "dj.dk.fxWet"],
  // The effect's second control: Feedback (echo, flanger) or Decay (reverb).
  ['#djMode .dj-fx-second[data-second="fb"]', "help.djFxFeedback"],
  ['#djMode .dj-fx-second[data-second="decay"]', "help.djFxDecay"],
  ['#djMode .dj-fx-beat', "help.djFxBeats"],
  ['#djMode .dj-fx-on', "help.djFxOn"],
  ['#djMode .dj-eq-ctl[data-filter]', "help.djFxFilter"],
  ['#djMode .dj-eq-ctl[data-band="treble"]', "help.djEqTreble"],
  ['#djMode .dj-eq-ctl[data-band="mid"]', "help.djEqMid"],
  ['#djMode .dj-eq-ctl[data-band="bass"]', "help.djEqBass"],
  ['#djMode .dj-phones', "help.djPhones"],
  ['#djMode .dj-led', "help.djMeter"],
  ['#djMode .dj-mx-strip .dj-fader', "help.djVolume"],
  ['#djMode .dj-xf-input', "help.djCrossfader"],
  // The Queue under the decks (dj/djQueue.js) and Auto-mix in its header.
  ['#djMode .dj-auto-switch', "help.djAuto"],
  ['#djMode .dj-qbox-next', "help.djAutoNext"],
  ['#djMode .dj-qbox-leftwrap', "help.djQueueLeft"],
  ['#djMode .dj-qbox-remove', "help.djQueueRemove"],
  ['#djMode .dj-goes', "help.djGoesWith"],
  ['#djMode .dj-load-btn[data-deck]', "help.djLoad"],
  ['#djMode .dj-qbox-table tbody tr', "help.djQueueRow"],
  ['#djMode .dj-qbox', "help.djQueue", null, "karaoke.tabQueue"],
  // The join editor (dj/djJoin.js), opened from a Playlist row or a Timeline transition.
  ['#djMode .dj-join-bars', "help.djJoinBars"],
  ['#djMode .dj-join-free', "help.djJoinFree"],
  ['#djMode .dj-join-style[data-style="blend"]', "help.djJoinBlend"],
  ['#djMode .dj-join-style[data-style="bassSwap"]', "help.djJoinBassSwap"],
  ['#djMode .dj-join-style[data-style="vocalsOut"]', "help.djJoinVocalsOut"],
  ['#djMode .dj-join-style[data-style="drumsOut"]', "help.djJoinDrumsOut"],
  ['#djMode .dj-join-style[data-style="cut"]', "help.djJoinCut"],
  ['#djMode .dj-join-out-earlier, #djMode .dj-join-out-later', "help.djJoinOut"],
  ['#djMode .dj-join-out-reset', "help.djJoinOutReset"],
  ['#djMode .dj-join-in-earlier, #djMode .dj-join-in-later', "help.djJoinIn"],
  ['#djMode .dj-join-in-reset', "help.djJoinInReset"],
  ['#djMode .dj-join-curve', "help.djJoinCurve"],
  ['#djMode .dj-join-fade-reset', "help.djJoinFadeReset"],
  ['#djMode .dj-join-audition, #djMode .dj-tl-audition', "help.djAudition"],
  ['#djMode .dj-join-close', "help.djJoinClose"],
  ['#djMode .dj-pl-join-edit', "help.djPlJoin"],
  ['#djMode .dj-pl-grip', "help.djPlGrip"],
  ['#djMode .dj-pl-up', "help.djPlUp"],
  ['#djMode .dj-pl-down', "help.djPlDown"],
  ['#djMode .dj-pl-remove', "help.djPlRemove"],
  ['#djMode .dj-add', "help.djPlAdd"],
  ['#djMode .dj-pl-row', "help.djPlRow"],
  ['#djMode .dj-tl-play', "help.djTlPlay"],
  ['#djMode .dj-tl-undo, #djMode .dj-pl-undo', "help.djUndo"],
  ['#djMode .dj-tl-redo, #djMode .dj-pl-redo', "help.djRedo"],
  ['#djMode .dj-tl-zoomout', "help.djTlZoomOut"],
  ['#djMode .dj-tl-zoomin', "help.djTlZoomIn"],
  ['#djMode .dj-tl-zoom', "help.djTlZoom"],
  ['#djMode .dj-tl-fit', "help.djTlFit"],
  ['#djMode .dj-tl-snap', "help.djTlSnap"],
  ['#djMode .dj-tl-ruler', "help.djTlRuler"],
  ['#djMode .dj-tl-block', "help.djTlBlock"],
  ['#djMode .dj-tl-region', "help.djTlRegion"],
  ['#djMode .dj-tl-fadeh-out', "help.djTlFadeOut"],
  ['#djMode .dj-tl-fadeh-in', "help.djTlFadeIn"],
  ['#djMode .dj-tl-edge', "help.djTlEdge"],
  // The Timeline's rows and its empty message take a song dropped from the library.
  ['#djMode .dj-tl-rows, #djMode .dj-tl-empty', "help.djTlDrop"],
  ['#djMode .dj-ex-name', "help.djExName"],
  ['#djMode .dj-ex-format', "help.djExFormat"],
  ['#djMode .dj-ex-rate', "help.djExRate"],
  ['#djMode .dj-ex-match', "help.djExMatch"],
  ['#djMode .dj-ex-normalise', "help.djExNormalise"],
  ['#djMode .dj-ex-stems', "help.djExStems"],
  ['#djMode .dj-ex-go', "help.djExRender"],
  ['#djMode .dj-ex-kind', "help.djExKind"],
  ['#djMode .dj-ex-copy', "help.djExCopy"],
  ['#djMode .dj-ex-download', "help.djExDownload"],
];

// Every option in Settings, by section, in the order of the dialog's own
// navigation (SETTINGS_SECTIONS in catalog.js): the section and option names
// are the dialog's own keys, the one-line descriptions are help.set.*.
const SETTINGS = [
  ["settings.tab.general", [
    ["settings.language.title", "help.set.language"],
    ["settings.waveDetail.title", "help.set.waveDetail"],
    ["settings.maxDuration.title", "help.set.maxDuration"],
    ["settings.maxUpload.title", "help.set.maxUpload"],
    ["settings.playlistLimit.title", "help.set.playlistLimit"],
    ["settings.skipSilence.title", "help.set.skipSilence"],
  ]],
  // The device, the quality and the idle unload, then the model for each
  // stem (separationSettings.js), in the pane's own row order.
  ["settings.tab.separation", [
    ["settings.device.title", "help.set.device"],
    ["settings.device.copyDetails", "help.set.deviceCopy"],
    ["settings.quality.title", "help.set.quality"],
    ["settings.idleUnload.title", "help.set.idleUnload"],
    ["stem.vocals", "help.set.stemVocals"],
    ["vocalMode.split", "help.set.stemLeadBacking"],
    ["stem.drums", "help.set.stemDrums"],
    ["stem.bass", "help.set.stemBass"],
    ["stem.guitar", "help.set.stemGuitar"],
    ["stem.piano", "help.set.stemPiano"],
    ["stem.other", "help.set.stemOther"],
    ["settings.stemModels.reset", "help.set.stemModelsReset"],
    // Shown when the server lists DeFormer, whose weights the person brings.
    ["settings.stemModels.deformerAll", "help.set.stemModelsDeformer"],
    ["settings.deformer.cpu.title", "help.set.deformerCpu"],
    ["settings.deformer.vram.title", "help.set.deformerVramLimit"],
    ["settings.deformer.ram.title", "help.set.deformerRamLimit"],
    ["settings.speedTest.run", "help.set.speedTestRun"],
    ["settings.speedTest.cancel", "help.set.speedTestCancel"],
    ["settings.speedTest.showAll", "help.set.speedTestDevices"],
    ["settings.speedTest.apply", "help.set.speedTestApply"],
    ["settings.models.open", "help.set.modelsOpen"],
  ]],
  // MIDI from every lane (transcriptionSettings.js): each lane's Auto or
  // Off, then its engine.
  ["settings.tab.transcription", [
    ["settings.midi.laneTitle", "help.set.midiLane"],
    ["settings.midi.engineTitle", "help.set.midiEngine"],
    ["settings.midi.detail.title", "help.set.midiDetail"],
    ["settings.models.openTranscription", "help.set.modelsOpenTranscription"],
  ]],
  // Every model in one place: the supported ones by purpose (modelsSettings.js),
  // then My models (myModels.js): the section, its form, and each model's
  // buttons. "Add a model..." in a stem's list is in the stem sentences.
  ["settings.tab.models", [
    // Where the models are kept and Change, which moves them (#1252). Desktop
    // app only; the row is removed elsewhere.
    ["settings.modelsLocation.title", "help.set.modelsLocation"],
    ["settings.models.builtIn.title", "help.set.modelsBuiltIn"],
    // Each row's "Source" line, supported and added alike, and its link.
    ["settings.models.sourceName", "help.set.modelsSource"],
    // A supported model's Download, and its Cancel while it runs.
    ["settings.models.download", "help.set.modelsDownload"],
    ["settings.models.downloadCancel", "help.set.modelsDownloadCancel"],
    // MuScriptor's row (muscriptorSetup.js): the folder of the weights the
    // person downloaded, the system's folder picker (desktop app), the
    // terms box, and keeping or forgetting the folder.
    ["settings.models.muscriptor.folder.label", "help.set.muscriptorFolder"],
    ["settings.models.muscriptor.folder.choose", "help.set.muscriptorChoose"],
    ["settings.models.muscriptor.accept", "help.set.muscriptorAccept"],
    ["settings.models.muscriptor.use", "help.set.muscriptorUse"],
    ["settings.models.muscriptor.forget", "help.set.muscriptorForget"],
    // DeFormer's row (deformerSetup.js): the same, for the separation model
    // whose weights the person downloaded. No folder picker.
    ["settings.models.deformer.folder.label", "help.set.deformerFolder"],
    ["settings.models.deformer.accept", "help.set.deformerAccept"],
    ["settings.models.deformer.use", "help.set.deformerUse"],
    ["settings.models.deformer.forget", "help.set.deformerForget"],
    ["settings.myModels.title", "help.set.myModels"],
    ["settings.myModels.link.label", "help.set.myModelsLink"],
    ["settings.myModels.file.choose", "help.set.myModelsFile"],
    ["settings.myModels.config.choose", "help.set.myModelsConfig"],
    ["settings.myModels.stems.legend", "help.set.myModelsStems"],
    ["settings.myModels.licence", "help.set.myModelsLicence"],
    ["settings.myModels.add", "help.set.myModelsAdd"],
    ["settings.myModels.cancel", "help.set.myModelsCancel"],
    ["settings.myModels.check", "help.set.myModelsCheck"],
    ["settings.myModels.remove", "help.set.myModelsRemove"],
  ]],
  ["settings.tab.library", [
    ["settings.stemsLocation.title", "help.set.stemsLocation"],
    // Shown only while a move waits to be finished (#1167 review).
    ["settings.stemsLocation.cancelMove", "help.set.stemsCancelMove"],
    ["settings.exportsLocation.title", "help.set.exportsLocation"],
    ["settings.reaper.title", "help.set.reaper"],
    ["settings.stemFormat.title", "help.set.stemFormat"],
    ["settings.stemBitrate.title", "help.set.stemBitrate"],
    ["settings.autoDelete.title", "help.set.autoDelete"],
    ["settings.outOfSync.subhead", "help.set.outOfSync"],
    ["settings.resetData.title", "help.set.resetData"],
  ]],
  ["settings.tab.songDetails", [
    ["settings.acoustid.title", "help.set.acoustid"],
    ["settings.discogs.title", "help.set.discogs"],
    ["settings.transcribe.title", "help.set.transcribe"],
  ]],
  ["settings.tab.export", [
    ["settings.export.sampleRate.title", "help.set.sampleRate"],
    ["settings.export.videoQuality.title", "help.set.videoQuality"],
    ["settings.export.encoder.title", "help.set.encoder"],
  ]],
  ["settings.tab.recording", [
    ["settings.rec.allow.title", "help.set.recAllow"],
    ["settings.rec.mic.title", "help.set.recMic"],
    ["settings.rec.iface.title", "help.set.recIface"],
    ["settings.rec.latency.title", "help.set.recLatency"],
    ["settings.rec.latency.manual.title", "help.set.recLatencyManual"],
    // Low latency monitoring (capture/nativeMonitorSettings.js): desktop app
    // only, and only where its audio engine is there.
    ["settings.rec.native.mode.title", "help.set.recMonitorMode"],
    ["settings.rec.native.device.title", "help.set.recMonitorDevice"],
    ["settings.rec.native.input.title", "help.set.recMonitorInput"],
    ["settings.rec.native.output.title", "help.set.recMonitorOutput"],
    ["settings.rec.native.channels.title", "help.set.recMonitorChannels"],
    ["settings.rec.native.buffer.title", "help.set.recMonitorBuffer"],
    ["settings.rec.native.refresh.title", "help.set.recMonitorRefresh"],
    ["settings.rec.native.measure.title", "help.set.recMonitorMeasure"],
    ["settings.rec.camera.title", "help.set.recCamera"],
  ]],
  // MIDI controllers (controller/controllersSettings.js, #1153), in the
  // pane's own order: status, the device card, its bindings, the actions.
  ["settings.tab.controllers", [
    ["controllers.status.title", "help.set.ctlStatus"],
    ["controllers.allow.title", "help.set.ctlAllow"],
    ["controllers.device.use", "help.set.ctlUse"],
    ["controllers.identify.title", "help.set.ctlIdentify"],
    ["controllers.device.lights", "help.set.ctlLights"],
    ["controllers.device.activity", "help.set.ctlActivity"],
    ["controllers.bindings.title", "help.set.ctlBindings"],
    ["controllers.takeover.title", "help.set.ctlTakeover"],
    ["controllers.encoding.title", "help.set.ctlEncoder"],
    ["controllers.actions.learn", "help.set.ctlLearn"],
    ["controllers.actions.exportTitle", "help.set.ctlExport"],
    ["controllers.actions.importTitle", "help.set.ctlImport"],
    ["controllers.actions.removeAllTitle", "help.set.ctlRemoveAll"],
  ]],
  ["settings.tab.network", [
    ["settings.network.allowTitle", "help.set.network"],
    ["settings.network.port.title", "help.set.port"],
  ]],
  // Online sources (#1089): the box that accepts the responsibility text, the
  // switch it unlocks, and the cookies that only matter while it is on.
  ["settings.tab.experimental", [
    ["settings.onlineSources.termsTitle", "help.set.onlineSourcesAccept"],
    ["settings.onlineSources.title", "help.set.onlineSources"],
    ["settings.cookies.title", "help.set.cookies"],
  ]],
  // Crash reports (desktop only, off by default): the switch, and the view
  // of the last report with its Refresh.
  ["settings.tab.privacy", [
    ["settings.crashReports.title", "help.set.crashReports"],
    ["settings.crashReports.exampleTitle", "help.set.crashReportsExample"],
    ["settings.crashReports.lastTitle", "help.set.crashReportsLast"],
  ]],
  ["settings.tab.logs", [
    ["settings.exportLogs.title", "help.set.exportLogs"],
    [null, "help.set.logs"],
  ]],
  ["settings.tab.registry", [[null, "help.set.registry"]]],
];

let on = false;
let tipEl = null;
let pillEl = null;
let ringEl = null;
let introEl = null;
let introTimer = null;
// How long the glow on every explainable control lasts when Guide turns on.
// daw.css reads it through --intro-ms, so the fade and the cleanup agree.
const INTRO_MS = 1600;
let current = null;

/** The help entry for whatever is under the pointer, and the element it is for. */
function findEntry(target) {
  if (!(target instanceof Element)) return null;
  for (const [sel, key, nameOf, titleKey] of HELP) {
    const el = target.closest(sel);
    if (el && isVisible(el)) return { el, key, nameOf, titleKey };
  }
  return null;
}

function isVisible(el) {
  // A screen laid over the studio (DJ Mode, Karaoke, the streamer) makes
  // what it covers inert: still laid out, so it has a box, but out of reach
  // and out of sight. The Guide explains only what can be used now.
  if (el.closest("[inert]")) return false;
  const r = el.getBoundingClientRect();
  if (r.width > 0 && r.height > 0) return true;
  // display: contents draws no box of its own (a lane's key value in the
  // side-rail header): it is visible when what it holds is.
  return getComputedStyle(el).display === "contents" && [...el.children].some(isVisible);
}

/** The control's own label, which the app already translates. Visible text
 *  first, unless it is a letter or a sign (M, S, +): a heading that repeats
 *  "M" teaches nothing, so those take their full label ("Mute Drums"). */
function titleOf(entry) {
  const { el } = entry;
  if (entry.titleKey) return t(entry.titleKey, { name: entry.nameOf ? entry.nameOf(el) : "" });
  const text = (el.innerText || "").trim().split("\n")[0].trim();
  if (text.length > 2 && text.length <= 40) return text;
  return el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title")
    || el.querySelector("[aria-label]")?.getAttribute("aria-label") || text;
}

function fillTip(entry) {
  tipEl.replaceChildren();
  tipEl.classList.toggle("long", entry.key === "settings");
  const title = document.createElement("b");
  title.textContent = titleOf(entry);
  tipEl.append(title);
  if (entry.key !== "settings") {
    const name = entry.nameOf ? entry.nameOf(entry.el) : "";
    tipEl.append(t(entry.key, { name }));
    return;
  }
  for (const [tabKey, rows] of SETTINGS) {
    const h = document.createElement("div");
    h.className = "help-tip-h";
    h.textContent = t(tabKey);
    tipEl.append(h);
    for (const [nameKey, descKey] of rows) {
      const row = document.createElement("div");
      row.className = "help-tip-row";
      if (nameKey) {
        const n = document.createElement("span");
        n.textContent = t(nameKey);
        row.append(n, " ");
      }
      row.append(t(descKey));
      tipEl.append(row);
    }
  }
}

/**
 * What the eye sees of a control. A button is often much bigger than the icon
 * in it (the heart is a 76px tall strip around a 16px icon), and a ring around
 * the whole box reads as a stray bar. When the content is clearly smaller than
 * the box, the ring goes around the content instead.
 */
function visibleRect(el) {
  const r = el.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(el);
  const c = range.getBoundingClientRect();
  const small = c.width > 0 && c.height > 0 && (c.width < r.width * 0.6 || c.height < r.height * 0.6);
  // Otherwise the box and its content together: a rail label can hang below
  // its button's own box, and the ring has to take it in.
  const box = small ? c : c.width > 0 && c.height > 0
    ? { left: Math.min(r.left, c.left), top: Math.min(r.top, c.top), right: Math.max(r.right, c.right), bottom: Math.max(r.bottom, c.bottom) }
    : r;
  const pad = small ? 6 : 3;
  const left = box.left - pad, top = box.top - pad, right = box.right + pad, bottom = box.bottom + pad;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/** The ring is its own layer over the page, so no panel can clip it. */
function placeRing(rect) {
  ringEl.style.left = `${Math.round(rect.left)}px`;
  ringEl.style.top = `${Math.round(rect.top)}px`;
  ringEl.style.width = `${Math.round(rect.right - rect.left)}px`;
  ringEl.style.height = `${Math.round(rect.bottom - rect.top)}px`;
  ringEl.hidden = false;
}

/** Beside the control, on whichever side has room, never over it. */
function placeTip(r) {
  const tr = tipEl.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight, gap = 10, m = 8;
  const fits = (x, y) => x >= m && y >= m && x + tr.width <= vw - m && y + tr.height <= vh - m;
  const cx = Math.min(Math.max(m, r.left + r.width / 2 - tr.width / 2), vw - tr.width - m);
  const cy = Math.min(Math.max(m, r.top + r.height / 2 - tr.height / 2), vh - tr.height - m);
  const options = [
    [r.right + gap, cy],
    [r.left - gap - tr.width, cy],
    [cx, r.bottom + gap],
    [cx, r.top - gap - tr.height],
  ];
  // A large area, like the waveforms, takes the box inside its top edge.
  const [x, y] = options.find(([x, y]) => fits(x, y)) ?? [cx, Math.max(m, Math.min(r.top + 12, vh - tr.height - m))];
  tipEl.style.left = `${Math.round(x)}px`;
  tipEl.style.top = `${Math.round(y)}px`;
}

function show(entry) {
  if (current?.el === entry.el) return;
  hide();
  current = entry;
  entry.el.classList.add("help-current");
  fillTip(entry);
  tipEl.hidden = false;
  const rect = visibleRect(entry.el);
  placeRing(rect);
  placeTip(rect);
}

function hide() {
  current?.el.classList.remove("help-current");
  current = null;
  if (tipEl) tipEl.hidden = true;
  if (ringEl) ringEl.hidden = true;
}

/** Mark everything help mode can explain, including lanes added since. */
function markTargets() {
  for (const el of document.querySelectorAll(".help-target")) el.classList.remove("help-target");
  if (!on) return;
  for (const [sel] of HELP) {
    for (const el of document.querySelectorAll(sel)) if (isVisible(el)) el.classList.add("help-target");
  }
}

/**
 * When Guide turns on, every control it can explain glows once and fades, so
 * the user sees where to point without the screen staying busy. One ring per
 * control, drawn the same way as the pointer's ring, so no panel clips them.
 * Large areas (the waveforms, the song facts) are left out: a glowing box
 * across half the screen says nothing about where to point.
 */
function playIntro() {
  stopIntro();
  const vw = window.innerWidth, vh = window.innerHeight;
  const big = vw * vh * 0.04;
  for (const el of document.querySelectorAll(".help-target")) {
    const r = visibleRect(el);
    if (r.width * r.height > big || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
    const ring = document.createElement("div");
    ring.className = "help-intro-ring";
    ring.style.left = `${Math.round(r.left)}px`;
    ring.style.top = `${Math.round(r.top)}px`;
    ring.style.width = `${Math.round(r.width)}px`;
    ring.style.height = `${Math.round(r.height)}px`;
    introEl.appendChild(ring);
  }
  introEl.hidden = false;
  introTimer = setTimeout(stopIntro, INTRO_MS);
}

function stopIntro() {
  clearTimeout(introTimer);
  introTimer = null;
  if (!introEl) return;
  introEl.hidden = true;
  introEl.replaceChildren();
}

function onPointerOver(e) {
  const entry = findEntry(e.target);
  if (entry) show(entry);
  else if (!tipEl.contains(e.target)) hide();
}

// Help mode takes every press except Guide itself and the buttons that only
// open a menu or a popover, so pointing around the studio can never act on
// it. Those buttons still open what they open (choosing in it is taken like
// any press), so the parts inside explain themselves too: the Mode menu, the
// Stems popover, the Export menu, the click volume and options, and the
// notifications, the Donate dialog and the We Recommend dialog, and
// Performance's Export menu and its Backing lane's Recorded tracks. The Record arrow is not among them:
// its panel opens the microphone. A click shows that control's box, which is also how help mode
// works on a touch screen.
const PASS = "#helpModeBtn, #modeBtn, #laneStemsBtn, #t-export-btn, #streamer .sm-export-go, #streamer .sm-tl-tracks, #t-metro-vol-btn, #t-metro-more, #notifBtn, #donateBtn, #friendsBtn";

function swallow(e) {
  if (e.target instanceof Element && e.target.closest(PASS)) {
    if (e.type === "click" && !e.target.closest("#helpModeBtn")) {
      const entry = findEntry(e.target);
      if (entry) show(entry);
    }
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (e.type === "click") {
    const entry = findEntry(e.target);
    if (entry) show(entry);
    else hide();
  }
}

function onFocus(e) {
  const entry = findEntry(e.target);
  if (entry) show(entry);
}

function onKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    setHelpMode(false);
  }
}

// auxclick is the middle button's click: a cancelled mousedown does not stop the
// browser from firing it, and main.js turns it into open_url, so the Guide has
// to take it as well (#1041).
const PRESS_EVENTS = ["pointerdown", "mousedown", "click", "auxclick", "dblclick", "dragstart", "contextmenu"];

export function setHelpMode(next) {
  if (next === on) return;
  on = next;
  document.body.classList.toggle("help-mode", on);
  if (pillEl) {
    pillEl.textContent = t("help.pill");
    pillEl.hidden = !on;
  }
  const btn = document.getElementById("helpModeBtn");
  btn?.setAttribute("aria-pressed", String(on));
  if (on) {
    document.addEventListener("pointerover", onPointerOver, true);
    for (const type of PRESS_EVENTS) document.addEventListener(type, swallow, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus, true);
    window.addEventListener("resize", hide);
    document.addEventListener("scroll", hide, true);
    markTargets();
    playIntro();
  } else {
    document.removeEventListener("pointerover", onPointerOver, true);
    for (const type of PRESS_EVENTS) document.removeEventListener(type, swallow, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("focusin", onFocus, true);
    window.removeEventListener("resize", hide);
    document.removeEventListener("scroll", hide, true);
    hide();
    stopIntro();
    markTargets();
  }
}

export function initHelpMode() {
  const btn = document.getElementById("helpModeBtn");
  if (!btn || btn.dataset.ready === "1") return;
  btn.dataset.ready = "1";
  tipEl = document.createElement("div");
  tipEl.className = "help-tip";
  tipEl.id = "helpTip";
  tipEl.setAttribute("role", "tooltip");
  tipEl.hidden = true;
  pillEl = document.createElement("div");
  pillEl.className = "help-pill";
  pillEl.setAttribute("role", "status");
  pillEl.hidden = true;
  ringEl = document.createElement("div");
  ringEl.className = "help-ring";
  ringEl.setAttribute("aria-hidden", "true");
  ringEl.hidden = true;
  introEl = document.createElement("div");
  introEl.className = "help-intro";
  introEl.setAttribute("aria-hidden", "true");
  introEl.style.setProperty("--intro-ms", `${INTRO_MS}ms`);
  introEl.hidden = true;
  document.body.append(introEl, ringEl, tipEl, pillEl);
  btn.addEventListener("click", () => setHelpMode(!on));
}
