# Troubleshooting

<sub>[Back to the README](../README.md)</sub>

**`ffmpeg: command not found`:** install ffmpeg and restart with `./run.sh restart`.

**`WARNING: [youtube] No supported JavaScript runtime`:** install deno (`brew install deno` on macOS) and restart. Downloads still work without it but may pick suboptimal formats.

**First separation is very slow:** Demucs downloads `htdemucs_6s` weights (~170 MB) on first run; cached afterwards. The stage reads "Downloading the separation model" while it does.

**"Could not download the separation model":** the network blocked or stalled the connection to both the StemDeck mirror (`files.stemdeck.app`, tried first for `htdemucs_6s`, see `STEMDECK_MODEL_MIRROR` in [Configuration](configuration.md)) and `dl.fbaipublicfiles.com`. Try another network, a VPN, or a proxy (`HTTPS_PROXY` is honoured). Or download the file the error names (`https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/5c90dfd2-34c22ccb.th` for `htdemucs_6s`, also at `https://files.stemdeck.app/demucs/hybrid_transformer/5c90dfd2-34c22ccb.th`) in a browser and put it, keeping its file name, in the folder the error names. The error writes StemDeck's models folder as `<models>`, so a bug report never carries your user name: it is `%LOCALAPPDATA%\StemDeck\models` on Windows (`data\models` beside `StemDeck.exe` for the portable zip), `~/Library/Application Support/StemDeck/models` on macOS and `~/.local/share/stemdeck/models` on Linux. The Docker image uses `/cache/torch/hub/checkpoints`. A file already in that folder is used as it is, without a download. The timeouts are in [Configuration](configuration.md).

**Demucs runs on CPU only:** check the startup log for `device=mps` or `device=cuda`. If you see `cpu`, your torch install may be CPU-only. On an AMD GPU, `device=cuda gpu=rocm` means the ROCm build is in use.

**AMD GPU not used (Linux):**

- `cannot open /dev/kfd` in `logs/setup.log`, or `No HIP GPUs are available`: your user cannot reach the GPU. Run `sudo usermod -aG render,video $USER`, then log out and in.
- `no ROCm build StemDeck installs has kernels for gfxNNNN`: the official ROCm build of torch does not support that card (the RX 6600/6700 family, gfx1031/gfx1032, for example). StemDeck separates on the CPU there.
- `KFD GPU` lines in `logs/setup.log` list every AMD GPU found, and `AMD GPU chosen` the one StemDeck uses: with an integrated GPU as well, the card ROCm supports is chosen.
- The first separation on a new AMD card pauses for a while before it moves: MIOpen, ROCm's cuDNN, is compiling and caching kernels for that card. Later separations start straight away.

**Transpose is greyed out on another machine:** the pitch stage is built on `AudioWorklet`, which browsers only expose on a *secure context*. `https://` and `localhost` count. A plain `http://192.168.x.x` does not, so a client opening StemDeck over the network is never given the API and transpose cannot work there. Changing the speed still works on such a client, but it resamples instead, so the key moves with it.

Three ways to get a secure context, in order of least effort:

- **Tunnel to localhost.** On the client: `ssh -N -L 8000:localhost:8000 user@host`, then open `http://localhost:8000`. The origin is now localhost, so everything works, including transpose.
- **Tailscale Serve.** `tailscale serve 8000` on the host publishes StemDeck on your tailnet over real HTTPS with a genuine certificate, no warnings and nothing to install on the client beyond Tailscale itself. Note the plain Tailscale IP (`100.x.y.z`) is *not* a secure context; it has to go through `serve`.
- **Any HTTPS reverse proxy** in front of StemDeck: Caddy, nginx, or a tunnel like Cloudflare Tunnel.

**Page reloaded mid-job:** the job keeps running server-side. Wait for it to finish, then resubmit.

**`./run.sh: Permission denied`:** run `chmod +x run.sh`.

**You hear yourself late while recording:** Hear myself through StemDeck plays through the browser monitor, which can be a quarter of a second late. The desktop app on Windows and macOS also has low latency monitoring, in Settings, Recording:

- Choose "Low latency driver" under Low latency monitoring ("Low latency (Experimental)" on macOS, where it is off until you choose it), then the device, the input and the outputs your headphones are on. On Windows the device needs its maker's low latency driver installed.
- It plays one input, without live effects. While an effect is on, or the armed tracks use more than one input, you hear the browser monitor.
- "only takes a buffer of 1024 frames": StemDeck uses 64, 128, 256 or 512 frames. Set one of these in the device's own control panel, then press Look again. A device that has no such setting cannot be used.
- To see the delay you really get, press Measure monitor latency. It needs a cable from one of the monitoring outputs to the monitoring input, plays ten clicks and shows the median. The figure covers both audio buffers, the driver and the converters, so it is higher than the buffers alone: 128 frames at 44.1 kHz are 5.8 ms of buffers. Until you measure, the recording panel shows that minimum. The figure is kept for each device and buffer size, and it does not change where your takes are placed.
- The built-in microphone is refused together with the built-in speakers, because the sound would feed back. Use headphones.
- The driver can take over the whole device while you hear yourself. Other programs may have no sound on it until you turn Hear myself off.
- When the audio device is unplugged, used by another program or stops, or the computer goes to sleep, the recording panel says what happened and what to do. Low latency monitoring does not start again by itself: turn Hear myself through StemDeck off and on. Until then you hear the browser monitor, if its input is still there.
- "is not connected, or another program is using it": many drivers give the same answer for both, so check the cable and close other programs that use the device.
- "The audio driver does not answer": StemDeck gave up waiting for the driver, and the sound is off. Restart StemDeck.
- When the sound feeds back, Hear myself turns itself off after about a second and a half at full level, and no monitor comes back until you turn it on again. Feedback that a speaker or an amplifier holds below full level is not noticed, so use headphones.
- "The sound broke up several times": there were dropouts in three of the last ten seconds. Choose the buffer size the message names.

## Linux desktop app

**StemDeck closes as soon as it opens on Wayland:** the terminal shows `Error 71 (Protocol error) dispatching to Wayland display`, often after `Missing acquire timeline`. This is WebKitGTK's DMA-BUF renderer, seen mostly with the NVIDIA driver. StemDeck turns that renderer off by itself in two cases: a Wayland session with the NVIDIA driver loaded, and after two launches in a row that closed before their window finished loading with the renderer on. One early close is not enough, because a kill, a logout or running out of memory looks the same. The second switch is saved, and it is not for good: after 10 launches that load cleanly, or when WebKitGTK or the NVIDIA driver changes, StemDeck tries the renderer again, and one more early close turns it back off. Each retry that ends that way doubles the wait: 20, then 40, then at most 80 clean launches. Quitting normally within the first 5 seconds is not counted as an early close, and it does not reset the count either. A logout or a `kill` (SIGTERM) in those seconds does count as an early close; the two-in-a-row rule is there so that one of them changes nothing. If StemDeck still closes, start it with the renderer off:

```
WEBKIT_DISABLE_DMABUF_RENDERER=1 ./StemDeck
```

To control it yourself, set `STEMDECK_WEBKIT_DMABUF`:

- `auto` (the default): the two automatic cases above.
- `off`: the renderer is always off.
- `on`: the renderer stays on, nothing is switched for you, and a saved switch is forgotten.

A `WEBKIT_DISABLE_DMABUF_RENDERER` you set yourself always wins over all of this. Each launch writes the choice it made to `logs/setup.log` in the data directory.

## One desktop app per computer

**Starting StemDeck again shows the window that is already open:** only one StemDeck desktop app runs on a computer at a time, for all users together, because two would both save the library list (`user-data.json`) and one save could overwrite the other. A second start, from the Start menu, a shortcut or the portable folder, brings the open window to the front, restores it if it is minimised, and starts nothing new. The installed app and the Windows portable zip count as the same app, so one of each cannot run together either: quit one to start the other. After an in-app update, the new version waits for the old one to close before it opens. If the old one has still not closed after a minute, a message says so: the update is already installed, so close the old StemDeck (in Task Manager or your system monitor if no window is left) and start StemDeck again.

**"StemDeck is already running for another user on this computer":** another signed-in user (fast user switching, Remote Desktop, a second login on Linux or macOS) has StemDeck open. Its window cannot be brought into your session. Ask that user to close StemDeck, then start it again.

**"StemDeck is already running", started with administrator rights or by another user:** a StemDeck started with Run as administrator, or by another user, cannot be reached by this start. Switch to its window, or close it and start StemDeck again.

**"StemDeck is not responding" on a second start:** the open StemDeck did not bring its window forward within 5 seconds, often because it is stuck while closing. If no StemDeck window is open, end StemDeck (Task Manager with Ctrl+Shift+Esc on Windows, your system monitor or `pkill -x StemDeck` on Linux and macOS), then start it again. `logs/setup.log` says `the running StemDeck did not show its window`.

**"StemDeck cannot start", because it could not check whether another StemDeck is already running:** StemDeck does not start when it cannot check, since two copies could save over one library. On Windows, restart the computer. On Linux and macOS the check uses `/tmp/app.stemdeck.desktop.lock`: if no StemDeck is running, remove that file (or restart the computer). `logs/setup.log` has the error.

A debug build from source (`cargo tauri dev`) skips the check, so it can run next to an installed app.

## Desktop library list

The desktop app keeps the library list, folders, mixes and takes in `user-data.json` inside the jobs folder. Songs and stems are in the song folders beside it, and nothing below touches them.

A save writes `user-data.json.tmp` first, then keeps the file it replaces as `user-data.json.bak`. You may see these next to `user-data.json`:

- `user-data.json.bak`: the library as it was one save earlier.
- `user-data.json.tmp`: a save that was interrupted. It is gone after the next save.
- `user-data.json.corrupt-<number>`: a `user-data.json` that was empty or damaged when the app started, kept so it can be inspected. The two newest are kept.
- `user-data.json.copying`: a first-start copy from the older location (see below) that was interrupted. The next start removes it and copies again.
- `.user-data.json.stale-<number>` (or `.<song id>.stale-<number>`, `.registry.json.stale-<number>`): a copy a stems move found in its way in the new folder that was not the same as the one it was moving. StemDeck never removes it; it is set aside so nothing reads it as the library. Delete it by hand once you have checked it holds nothing you need.

**The library list came back one change older after a crash:** on start, a `user-data.json` that is missing, empty or not valid JSON is restored from the `.tmp` (when that save was complete) or the `.bak`. When it comes from the `.bak`, the app says so in a message ("Library list restored from its backup") that names each damaged file it kept, in full, so you can send it in or repair it by hand. `logs/setup.log` in the data directory names the file it restored from. If neither copy can be read, the app starts with an empty library list, says so in the same kind of message ("Library list started empty"), and `setup.log` says `starting with an empty library list`. The songs come back from the stems folder, without their folders or saved mixes. The message stays until you press OK.

**"StemDeck cannot open your library list right now", with Try again:** `user-data.json` is there but could not be read for ten seconds, often because a virus scanner or a sync client (OneDrive, Dropbox) is holding it, or the jobs folder could not be created. StemDeck stops before showing or changing anything: nothing is restored from a copy and nothing is saved over the file. `setup.log` has the reason, after `user-data-unavailable`. Let the sync finish, then press Try again. A stems folder on a drive that is not connected is a different case: the app then uses the default folder (Documents/StemDeck/jobs) until the drive is back, and the library list on the drive is not touched.

**"The songs were deleted, but the library list could not be cleared" after Reset app data:** the songs are gone, but `user-data.json` or one of its copies could not be removed or replaced, often because a sync client or a virus scanner is holding it, or the disk is full. Nothing in the library list was cleared, and crash reports are as Settings, Privacy shows them. `setup.log` names the file, after `reset:`. Let the sync finish, then run Reset app data again.

**Changes made while the stems folder moves:** a move (Settings, StemData location) brings the songs first, while the library list goes on saving in the old folder. Then it copies `user-data.json` and its copies to the new folder as one unit and saves the new location, which takes seconds. Changes made in those seconds are saved in one go when it ends, in the new folder, or in the old one if that part failed. Closing or quitting StemDeck waits for the whole move and then closes by itself, showing how far the move has got. Closing a second time asks whether to close now: StemDeck then stops the move, saves the library list, and closes; the next start keeps the library from changing until the move is finished (pick the same folder again in Settings, StemData location). After a move to another drive, the originals left in the old folder are removed after the move; if StemDeck closes before that has ended, the next start goes on with it. Nothing in either folder is removed unless, at that moment, its copy at the other side is the same byte for byte; an original whose copy is missing or different stays, and `server.log` says `does not hold all of it`. A new move waits until that removal has ended ("StemDeck is still removing the copies the last move left"). If the changes held during the move cannot be saved, the Settings message says "Changes made to the library while the stems moved could not be saved", and `setup.log` has the reason.

**"The songs are in the new folder, but the library list could not be moved with them":** copying `user-data.json` failed (a sync client or a virus scanner holding it, a full disk). None of it is left in the new folder, and the move stays open: press Change and pick the same folder again to finish it, before closing StemDeck. If StemDeck was closed before that, start it and pick the same folder again. Each try moves the songs again from what is on the disk, so a new folder that was deleted or replaced in between is filled again before anything is removed from the old one.

**Cancel the move:** while a move waits to be finished, Settings, StemData location also offers Cancel the move. It works when no song has left the old folder yet (a move to another drive copies them): the copies in the new folder that are the same as the old folder's are removed, the rest are kept, and the library stays where it was. On the same drive the songs are renamed into the new folder one by one, so after some of them the library is split: Cancel the move then says which folder has which part, and only finishing the move (Change, the same folder) puts it back together. When the new folder is there but cannot be read (a locked folder, a share without access), Cancel the move does nothing and says so, since which songs left for it cannot be told.

**"That folder is the current stems folder, or a folder inside or around it, under another name":** the folder picked is the stems folder itself reached another way (`\\localhost\D$\...`, a NAS share that is also a mapped drive, a `subst` drive, a junction or a symlink), or a folder inside it or around it. Nothing is moved. When the disk cannot say whether two names are one folder (it cannot be read, or the file system gives no file id), StemDeck moves nothing there either ("StemDeck cannot tell whether that folder is the current stems folder under another name").

**The library list came from an older folder on a first start:** a jobs folder with no `user-data.json` and none of the copies above takes the library list from `Documents/StemDeck/user-data.json`, where older versions kept it. That happens only when the folder holds no store file of any kind.

**Going back to 0.21.x or earlier:** those versions read and save `user-data.json` as before, but they do not know the copies above:

- They never update the copies, and Reset app data leaves them behind, so the copies go stale. If you later return to a newer version and `user-data.json` is damaged on a start, the library would be restored from the copy made before you went back. After going back, delete `user-data.json.bak`, `user-data.json.tmp` and any `user-data.json.corrupt-*` by hand.
- Moving the stems folder in those versions refuses a target folder that holds any of these copies ("Pick an empty folder, or one StemDeck already uses"). Delete them from the target folder first.

## Layout on disk

```
jobs/<job_id>/
└── stems/
    ├── vocals.wav      # the 6 Demucs stems (always present)
    ├── drums.wav
    ├── bass.wav
    ├── guitar.wav
    ├── piano.wav
    ├── other.wav
    ├── original.wav    # sum of un-selected stems (subset only)
    └── mix.wav         # ffmpeg amix of selected stems (subset only)
```

The library itself is one file, `jobs/registry.json`, so it survives a restart. A song's folder is only removed when you empty the Trash, or by the opt-in **Automatically delete finished tracks** setting, which is off unless you turn it on.
