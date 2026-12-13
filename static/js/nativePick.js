// The Upload button in the desktop app (#1288).
//
// The hidden <input type="file"> needs the WebView's own file chooser, which
// does not open for some Windows installs: the button does nothing and only a
// drag and drop works. In the desktop app the shell opens the system dialog
// itself (`pick_audio_files` in main.rs) and answers with descriptions only,
// `{ id, name, size }` per file, never a path. The page reads each file back
// once by id, the same way it reads a dropped one (`read_dropped_file`).

/**
 * Asks the shell for audio files.
 *
 * Returns the descriptions (an empty array when the user cancelled), or null
 * when the shell cannot be asked or the command failed, which tells the caller
 * to fall back to the hidden file input.
 *
 * @param {((cmd: string, args?: object) => Promise<any>) | undefined} invoke
 * @returns {Promise<Array<{id: number, name: string, size: number}> | null>}
 */
export async function pickNativeAudio(invoke) {
  if (typeof invoke !== "function") return null;
  try {
    const picked = await invoke("pick_audio_files");
    return Array.isArray(picked) ? picked : null;
  } catch (e) {
    console.warn("[upload] the native file picker failed, using the page's:", e);
    return null;
  }
}
