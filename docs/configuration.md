# Configuration

<sub>[Back to the README](../README.md)</sub>

| Variable | Default | Purpose |
|---|---|---|
| `STEMDECK_DEMUCS_DEVICE` | auto | Force Torch device: `cuda` (NVIDIA, or AMD with a ROCm build of torch), `mps`, or `cpu`. |
| `STEMDECK_DEMUCS_MODEL` | `htdemucs_6s` | Demucs model name. |
| `STEMDECK_JOBS_DIR` | `./jobs` | Where job directories land. |
| `STEMDECK_DATA_DIR` | (none) | Portable mode root; sets all sub-dirs below to live inside it. |
| `STEMDECK_CACHE_DIR` | `<data>/cache` | Torch model cache directory. |
| `STEMDECK_DOWNLOADS_DIR` | `<data>/downloads` | yt-dlp download scratch space. |
| `STEMDECK_MODELS_DIR` | `<data>/models` | Where model weights are kept. Set, it wins over the folder chosen in Settings > Models > Models location, and that setting is not offered. |
| `STEMDECK_LOGS_DIR` | `<data>/logs` | Log file output directory. |
| `STEMDECK_FFMPEG_DIR` | (none) | Directory containing a bundled ffmpeg binary. |
| `STEMDECK_FFMPEG` | `ffmpeg` | Path to the ffmpeg executable. |
| `STEMDECK_FFPROBE` | `ffprobe` | Path to the ffprobe executable. |
| `STEMDECK_FPCALC` | `fpcalc` | Path to Chromaprint's fpcalc, used for song fingerprinting when FFmpeg has no chromaprint muxer. |
| `STEMDECK_MAX_DURATION_SEC` | `1200` | Reject audio longer than this (seconds). |
| `STEMDECK_JOB_TTL_SECONDS` | `86400` | How long to keep job dirs on disk. |
| `STEMDECK_MAX_PENDING_JOBS` | `20` | Max queued uploads before returning 503 (1 to 200). A queued upload holds its file on disk while it waits. |
| `STEMDECK_MAX_PENDING_URL_JOBS` | `200` | Max queued URL imports before returning 503 (1 to 500). A queued URL holds nothing until its turn, so the limit is higher. |
| `STEMDECK_STEM_FORMAT` | `mp3` | How new songs' stems are stored: `mp3`, `opus` (Ogg Opus at 96 kbps) or `wav`. With an FFmpeg that has no libopus, `opus` stores MP3 at 128 kbps instead. Songs already in the library keep their format. A choice saved in Settings > Library wins over this. |
| `STEMDECK_STEM_MP3_KBPS` | `128` | MP3 stem bitrate: `128`, `192` or `256` (constant bitrate). Used only with `mp3`. |
| `STEMDECK_VIDEO_ENCODER` | (none) | H.264 encoder for video renders: `auto`, `cpu` or one encoder (`h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_vaapi`, `h264_videotoolbox`). Wins over Settings > Export > Video encoder; `cpu` turns the GPU encoders off. |
| `STEMDECK_VAAPI_DEVICE` | (none) | Linux, `h264_vaapi` only: use this DRM render node (`renderD129` or `/dev/dri/renderD129`) and no other. Unset, every `/dev/dri/renderD*` node is tested in number order and the first that passes its test encode is used, so a hybrid-GPU machine needs this only to prefer one working GPU over another. |
| `STEMDECK_TIMEOUT_FFMPEG` | `300` | ffmpeg subprocess timeout (seconds). |
| `STEMDECK_TIMEOUT_ANALYZE` | `120` | Audio analysis timeout (seconds). |
| `STEMDECK_TIMEOUT_DEMUCS_STALL` | `1800` | Kill Demucs if no output for this many seconds. |
| `STEMDECK_TIMEOUT_MODEL_DOWNLOAD_READ` | `30` | Give up on one try of the separation model's download after this many seconds without data. |
| `STEMDECK_MODEL_DOWNLOAD_ATTEMPTS` | `3` | Tries for the separation model's download, 2 s then 5 s apart, before the Split fails and names the file and the folder to put it in by hand. |
| `STEMDECK_MODEL_MIRROR` | `https://files.stemdeck.app` | Where the default separation model (`htdemucs_6s`) is downloaded from first, under the same path as on `dl.fbaipublicfiles.com`. The file is used only if its size and full SHA-256 match the ones StemDeck ships with; on any failure the original host is used. `https` only; an empty value turns the mirror off. Other models are always downloaded from their own host. |
| `STEMDECK_TIMEOUT_MODEL_STALL` | `120` | Stop the separation worker if it is silent this many seconds while it downloads its model. Everything else, separating included, uses the Demucs stall limit above. |
| `STEMDECK_TIMEOUT_SPEED_TEST_DEVICE` | `180` | Settings > Separation > Run benchmark: stop one device's measurement after this many seconds in all (30 or more). The 6s timing is kept if it was taken. |
| `STEMDECK_TIMEOUT_SPEED_TEST_STALL` | `90` | Stop one device's measurement after this many seconds with no output from it (10 or more). |
| `STEMDECK_SPEED_TEST_KILL_WAIT_SEC` | `5` | Seconds a stopped benchmark process gets to exit before it, and every process it started, is killed. |
| `STEMDECK_SPEED_TEST_DISK_MIB` | `128` | Size of the benchmark's write test file in the songs folder, in MiB (1 to 1024). It is removed when the benchmark ends, and at the next start if a crash left it. |
| `STEMDECK_TIMEOUT_SPEED_TEST_DISK` | `60` | Give up on the write test after this many seconds and report it as `timeout` (a network share that stopped answering). |
| `STEMDECK_SPEED_TEST_DISK_MIN_FREE_MIB` | `512` | Skip the write test when the songs folder has less free space than this, in MiB. |
| `STEMDECK_SPEED_TEST_DISK_SLOW_MB_S` | `40` | Flag the songs folder as slow under this write speed, in MiB/s. |
| `STEMDECK_SPEED_TEST_REAL_MEASURE_MAX_SEC` | `40` | Time an already downloaded `htdemucs_ft` for real only when that is expected to take at most this many seconds; otherwise it is estimated. |
| `STEMDECK_IDLE_UNLOAD_MINUTES` | `10` | Minutes with no separation or analysis running before the separation worker and the beat model are unloaded from memory; `0` keeps them loaded. The next track loads them again and starts a few seconds later. Unloading frees the graphics card's memory, and another program may take it meanwhile, so the next separation on the GPU can fall back to the CPU (its progress line says so). A value saved in Settings > General wins over this. |
| `STEMDECK_TRANSCRIBE_MAX_SECONDS` | `1200` | MIDI from a stem: refuse a song or stem longer than this (seconds, 30 or more), read from the file's header before anything is decoded. Basic Pitch decodes the whole file, about 0.9 MB of memory per second of audio. |
| `STEMDECK_TIMEOUT_MIDI` | `600` | Stop a MIDI run after this many seconds in all (60 or more). |
| `STEMDECK_TIMEOUT_MIDI_STALL` | `120` | Stop a MIDI run after this many seconds with no output from its worker (30 or more). |
| `STEMDECK_TIMEOUT_MIDI_PIANO_HR` | `6000` | Stop a piano run with ByteDance Piano Transcription after this many seconds in all (60 or more). On a CPU it takes about half a minute per minute of audio. |
| `STEMDECK_TIMEOUT_MIDI_MODEL_DOWNLOAD` | `3600` | Stop the first-use download of an engine's checkpoint (ByteDance Piano Transcription 172 MB, YourMT3+ 562 MB) after this many seconds in all (60 or more). |
| `STEMDECK_TIMEOUT_MIDI_YMT3` | `14400` | Stop a YourMT3+ run after this many seconds in all (60 or more). On a 24-thread CPU it took 53 s per minute of audio on a bass stem, 114 s on a dense piano. |
| `STEMDECK_TIMEOUT_MIDI_MODEL_PREPARE` | `3600` | Stop the one-time making of YourMT3+'s weights from its checkpoint after this many seconds in all (60 or more). |
| `STEMDECK_YMT3_GPU_MIN_FREE_MB` | `3584` | Free GPU memory a YourMT3+ run needs to start on the GPU; with less it runs on the CPU. |
| `STEMDECK_TIMEOUT_MIDI_MUSCRIPTOR` | `28800` | Stop a MuScriptor run after this many seconds in all (60 or more). Not measured: the weights are the person's own. |
| `STEMDECK_TIMEOUT_MIDI_MUSCRIPTOR_STALL` | `900` | Stop a MuScriptor run that says nothing for this many seconds (30 or more): one 5 s chunk of the large model on a slow CPU. |
| `STEMDECK_MUSCRIPTOR_SMALL_GPU_MIN_FREE_MB`, `..._MEDIUM_...`, `..._LARGE_...` | `1536`, `2688`, `8192` | Free GPU memory a MuScriptor run of that size needs to start on the GPU; with less it runs on the CPU. Worked out from the model's size, not measured. |
| `STEMDECK_PIANO_HR_GPU_MIN_FREE_MB` | `2048` | Free GPU memory (MB) a ByteDance Piano Transcription run needs to start on the GPU; with less it runs on the CPU. |
| `STEMDECK_SSL_CERT` | (none) | PEM certificate; set with the key below to serve https directly. |
| `STEMDECK_SSL_KEY` | (none) | PEM private key for the certificate above. |
| `STEMDECK_HTTPS_PORT` | (none) | Serve https on this port *in addition* to the main listener. Set by the desktop app; see below. |

`run.sh` also reads: `HOST` (default `0.0.0.0`, every network interface), `PORT` (default `8000`), `RELOAD=1` (enable uvicorn auto-reload for development), `FOREGROUND=1` (run in foreground instead of backgrounding).

### Separation settings

Settings > Separation holds how a song is separated. These are saved in
`settings.json` in the data folder, not read from environment variables
(`STEMDECK_DEMUCS_DEVICE` and `STEMDECK_DEMUCS_MODEL` above still apply).

- **`stem_models`**: the model for each of `vocals`, `drums`, `bass`, `guitar`
  and `piano`. Each value is `"auto"` or a model id (`htdemucs_6s`,
  `htdemucs_ft`, `kim_mel_roformer`, or a model you added; see [Models](models.md)). A missing key,
  or a missing stem, means `"auto"`, so a `settings.json` from an earlier
  release changes nothing until you choose. Other is always what is left over,
  and lead and backing are always the Karaoke 2 split.
- **Best quality** (`separation_quality`) applies to the Demucs passes only. The
  Kim pass is not affected.
- **`speed_test`**: the result of the last **Run benchmark**: the machine it
  ran on (CPU, cores, GPU, torch version, devices), the measured and estimated
  speed of each model per device, the write speed of the songs folder, and the
  recommendation. "Auto" uses it only while it matches this machine; otherwise
  it is marked stale and the built-in rule applies. A new run replaces it.
  Settings shows each time for a typical 4-minute song in words ("about 16
  seconds", "about 2 minutes") with a rating: **Fast** under 30 seconds, **OK**
  up to 3 minutes, **Slow** over that. Only the recommended device's rows show
  until **Show all devices**; a time the test did not measure is marked
  **estimate**.
- A choice applies to the **next song**. A song that is already separating
  keeps the models it started with, and Fill stems reuses the models a song was
  separated with.
- A deployment that sets `STEMDECK_DEMUCS_MODEL` to a model outside the three
  above separates every stem with that model, and Settings shows the stems as
  set by the deployment.

### MIDI settings

MIDI from the stems (see [Models](models.md#midi-from-a-stem)). Saved in
`settings.json` like the separation settings, and read on each request, so a
change applies to the next run. `<stem>` is each of `vocals`, `drums`, `bass`,
`guitar`, `piano` and `other`.

- **`transcribe_<stem>`**: `"auto"` (default) or `"off"`. `"off"` refuses MIDI
  from that stem (`403 disabled`).
- **`transcribe_<stem>_engine`**: the engine that makes that stem's MIDI, one
  of those that can take it (`GET /api/transcribe/status`, `stem_engines`):
  `basic_pitch`, `piano_hr` (the piano only), `ymt3` (every stem but the
  vocals) or `muscriptor` (every stem, once its weights are set up in
  Settings, Models). Default: `ymt3` for the drums, bass, piano and other, `basic_pitch`
  for the vocals and the guitar. A stored engine the stem cannot take reads
  as its default. `transcribe_piano_engine` keeps the name and values it had
  when it was the only one.
- **`transcribe_detail`**: the preset a run uses when the request names none:
  `"balanced"` (default), `"detailed"` (quiet and short notes too) or
  `"clean"` (only clear notes). The thresholds per stem and engine are
  `MIDI_DETAIL_PRESETS` and `MIDI_PIANO_HR_PRESETS` in `app/core/config.py`.
  YourMT3+ and MuScriptor have no thresholds: Detail does not change their
  notes.
- **`muscriptor_dir`**, **`muscriptor_terms`**: the folder of the MuScriptor
  weights the person downloaded, and whether they accepted those weights'
  terms. Set through `POST /api/transcribe/muscriptor` (docs/api.md), never
  through `POST /api/settings`.

Any other value is refused with a 422 that lists the allowed ones, and a
request with one bad value changes nothing.

### My models

A model you add in Settings > Separation > My models (see
[Models](models.md#my-models-bring-your-own)) is stored under the models folder
(`STEMDECK_MODELS_DIR`, by default `models` in the data folder):

```
<models>/user/models.json          the list, written atomically
<models>/user/<id>/model.safetensors or model.ckpt
<models>/user/<id>/config.yaml or config.json (the config's own kind)
```

The file names are fixed; the name of the file you picked is only shown. A
Docker or Unraid install must keep the models folder on a volume, or the models
are gone after an update. A list that cannot be read is moved aside and started
again, and the model folders are kept, never deleted on their own.

`stem_models` may hold the id of a model you added (`user_` and 12 hex
digits). Removing the model sets those stems back to `"auto"`.

| Variable | Default | Meaning |
|---|---|---|
| `STEMDECK_TIMEOUT_USER_MODEL_CHECK` | `180` | Seconds the test run of a model you add may take (at least 30). |
| `STEMDECK_TIMEOUT_USER_MODEL_CHECK_STALL` | `60` | Seconds the test run may go without progress (at least 10). |

The size, count and parameter limits (2 GiB, 12 models, 500 million
parameters) are fixed.

### Who can reach StemDeck

While **Make StemDeck available on your network** is off, the desktop app's
backend listens on `127.0.0.1` only, and there is no https listener at all.
Other devices cannot connect to it, and the operating system has no reason to
ask about a firewall rule. Turning the setting on restarts the backend on
every interface, with the https listener beside it, which takes a few seconds;
turning it off restarts it back onto `127.0.0.1`. If a separation is running,
StemDeck asks first, because the restart stops it: the song waits in the
queue, paused, and starts again from the beginning when you press Start. See
[the https section](#serving-other-devices-why-https-is-not-optional) for what a
phone needs once it is on.

StemDeck also checks every request itself. While the setting is off it answers
only the machine it runs on, through loopback (`127.0.0.1`, `::1`) or one of
the machine's own addresses, and a request from any other device gets a 403
that says StemDeck is not available on the network, before it reaches any page
or API. On the desktop this covers the moment between saving the choice and
the restart that applies it.

Docker, Unraid and `run.sh` start with network access on, because a headless
server exists to be reached from other devices. They listen on every interface
(`run.sh`: `HOST`, default `0.0.0.0`) whatever the setting says, so for them
the 403 above is the whole control. To start one with it off, set
`STEMDECK_ALLOW_NETWORK=0` (any value other than `1` means off). In server
mode the switch in Settings is shown on and read-only, so the variable is the
way to change it. If you want a server's port unreachable from other devices
at the network level, block it in your firewall.

### Serving other devices: why https is not optional

Transpose is built on `AudioWorklet`, and browsers grant that only to a
**secure context**. `https://` and `localhost` qualify. A plain
`http://192.168.1.20:8000` does not, so a phone reaching StemDeck over plain
http gets working playback and a key control that cannot do anything. There is
no fallback worth shipping: driving the same DSP from a `ScriptProcessorNode`
measured around 5% of the audio missing, because that node type drops buffers
on its own at every size.

So a server that other devices will use terminates TLS, one of three ways:

1. **A reverse proxy** (SWAG, Nginx Proxy Manager, Traefik, Caddy). The usual
   self-hosted shape, and the best one if you already run it. StemDeck reads
   `X-Forwarded-Proto` and the RFC 7239 `Forwarded` header, so an https browser
   over a plain-http upstream hop is recognised as secure and served normally.
2. **StemDeck itself**, by pointing `STEMDECK_SSL_CERT` and `STEMDECK_SSL_KEY`
   at a certificate and key. uvicorn serves them directly; no extra package is
   installed for this.
3. **A private overlay network** such as Tailscale, whose addresses are already
   https.

Reaching a plaintext non-local origin with none of those in place is refused
with a 403 that explains this, rather than served as an app that is quietly
half-broken. Loopback is always served, so turning this on can never lock the
host out of its own server.

### The desktop app runs two listeners

The desktop app does the same thing without being configured, because it has
two audiences that need opposite things.

- **Plain http**, which its own window reaches at `127.0.0.1`. Loopback is already a
  secure context, so nothing is lost, and it is the only scheme that works: a
  self-signed certificate would raise a warning page the app window has no way
  to click through.
- **https on the LAN**, port 8443 by default, for phones and other computers.
  This is the address Settings shows and the QR code points at. It runs only
  while network access is on.

Both listeners serve the same process, so there is one library, one queue and
one Demucs worker either way.

The certificate is generated on your own machine the first time the app
starts with network access on, and lives in `<data>/certs/` beside `jobs/` and
`settings.json`. Nothing is shipped in the download: a certificate in the
release would publish its private key to everyone who downloaded it, which is
worse than plain http because it looks secure. It is regenerated automatically
when your machine's addresses change or the certificate is close to expiring.

Because it is signed by nobody, **your phone will show a "your connection is
not private" warning the first time**. Tap Advanced, then Continue. Once per
device, per computer. Settings says so, in red, next to the toggle.

### Crash reports (desktop app only)

Off on every install. They are sent only after the person turns on **Settings,
Privacy, Send crash reports** in the desktop app, and turning it off stops them
at once. The Docker image, the Unraid template, a server and a source run in a
browser never send crash reports: the code that sends them lives only in the
desktop shell. No environment variable turns them on or points them elsewhere:
the shell does not read `SENTRY_DSN`, `SENTRY_RELEASE` or `SENTRY_ENVIRONMENT`.
The report address is compiled in from `STEMDECK_SENTRY_DSN`, which only the
release workflows set; a desktop app built from source has none, so its Privacy
tab says crash reports are not available and it never sends anything.
A report goes out through the same HTTP client, and so the same proxy settings,
as StemDeck's other downloads, and never follows a redirect.

What a report holds, where it goes and how to have it deleted:
[privacy notice](privacy.md). The duties that sit outside the code:
[maintainer's checklist](privacy-checklist-maintainer.md).

## Environment variables for the desktop app

These are for development and testing. Release builds only recognize the variables marked "release".

| Variable | Platform | Scope | Description |
|---|---|---|---|
| `STEMDECK_DATA_DIR` | all | release | Override the user data directory (default: platform-standard location) |
| `STEMDECK_ROOT` | all | release | Override the app root directory (default: derived from executable path) |
| `STEMDECK_PYTHON` | all | **debug builds only** | Override the Python executable path |
| `STEMDECK_FFMPEG` | all | release | Use this ffmpeg instead of the one setup chose. See [Choosing the FFmpeg](#choosing-the-ffmpeg-the-desktop-app-uses) |
| `STEMDECK_FFPROBE` | all | release | The ffprobe to use with `STEMDECK_FFMPEG` (default: the ffprobe beside it). Ignored without `STEMDECK_FFMPEG` once setup has recorded a pair, and setup.log says so |
| `STEMDECK_FFMPEG_URL` | Windows, macOS | release | Override the FFmpeg download URL |
| `STEMDECK_FFPROBE_URL` | macOS | release | Override the ffprobe download URL |
| `STEMDECK_WEBKIT_DMABUF` | Linux | release | WebKitGTK's DMA-BUF renderer: `auto` (default), `on` or `off`. See [Troubleshooting](troubleshooting.md#linux-desktop-app) |

### Choosing the FFmpeg the desktop app uses

Setup finds an FFmpeg once and records it in `config.json` in the data folder
(`ffmpegPath`, `ffprobePath`). Every launch after that uses the recorded pair.

To use a different one, set `STEMDECK_FFMPEG` to the path of an `ffmpeg` in
the environment StemDeck starts from, and `STEMDECK_FFPROBE` too if its
`ffprobe` is not in the same folder. A full path is safest. A relative path is
taken from the folder StemDeck was started in, and a bare `ffmpeg` is looked up
on PATH. On every launch StemDeck checks that pair the same way setup does:
FFmpeg 5.1 or newer, the encoders exports need, and an ffprobe that runs.

- A pair that passes is used instead of the recorded one, without changing
  `config.json`, so removing the variable brings the recorded pair back.
- A pair that fails is ignored and the recorded pair is used, and
  `logs/setup.log` in the data folder says which variable was ignored and why.
- Before setup has recorded a pair, a variable naming a file that exists but
  fails the checks stops setup with the reason. A variable naming a file that
  does not exist is passed over, and setup finds or downloads an FFmpeg as it
  would without it.
- An FFmpeg without libvorbis passes; OGG export is then unavailable.
- An FFmpeg without libopus passes; Opus export is then unavailable, and songs
  set to Opus are stored as MP3 at 128 kbps.

StemDeck reads the variable when it starts, so quit it fully and open it again
after any change. How to set it so the app sees it:

- **macOS.** An app opened from the Finder or the Dock does not see variables
  set in a shell profile. Run
  `launchctl setenv STEMDECK_FFMPEG /opt/homebrew/bin/ffmpeg`, quit StemDeck
  (StemDeck menu, Quit) and open it again. The setting lasts until you log out
  or restart the Mac, so run it again after a restart, or start StemDeck from
  Terminal with the variable set:
  `STEMDECK_FFMPEG=/opt/homebrew/bin/ffmpeg /Applications/StemDeck.app/Contents/MacOS/stemdeck`.
  `launchctl unsetenv STEMDECK_FFMPEG` removes it.
- **Linux.** A launcher started from the desktop menu does not see variables
  set in `~/.bashrc`. Copy `stemdeck.desktop` from
  `~/.local/share/applications` (or `/usr/share/applications` for a system
  install) into `~/.local/share/applications` if it is not there, and put
  `env` in front of the command on its `Exec=` line:
  `Exec=env STEMDECK_FFMPEG=/usr/local/bin/ffmpeg "/path/to/StemDeck"`.
  A `.desktop` file has no `Environment=` key; `env` is the way. Reinstalling
  StemDeck rewrites this file, so check the line after an update. Started from
  a terminal, `STEMDECK_FFMPEG=/usr/local/bin/ffmpeg ./StemDeck` works too.
- **Windows.** Open Start, search for "Edit environment variables for your
  account", add `STEMDECK_FFMPEG` with the full path to `ffmpeg.exe`, and click
  OK. Then quit StemDeck and open it again. Explorer keeps the variables it had
  when you signed in, so if StemDeck still does not see it when opened from
  Explorer or the Start menu, sign out and back in.
