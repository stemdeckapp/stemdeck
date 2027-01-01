<div align="center">

<img src="imgs/stemdeck-svg-assets/stemdeck-logo-stacked.svg" alt="StemDeck" width="515" />


<div align="center">
  <a href="https://github.com/stemdeckapp/stemdeck/actions/workflows/ci.yml"><img src="https://github.com/stemdeckapp/stemdeck/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/stemdeckapp/stemdeck/stargazers"><img src="https://img.shields.io/github/stars/stemdeckapp/stemdeck?style=flat-square" alt="GitHub Stars"></a>
  <a href="https://github.com/stemdeckapp/stemdeck/releases"><img src="https://img.shields.io/github/downloads/stemdeckapp/stemdeck/total?style=flat-square&color=52c65f" alt="Total Downloads"></a>
  <a href="https://github.com/stemdeckapp/stemdeck/releases/latest"><img src="https://img.shields.io/github/v/release/stemdeckapp/stemdeck?style=flat-square" alt="Latest Release"></a>
  <a href="https://github.com/stemdeckapp/stemdeck/blob/main/LICENSE"><img src="https://img.shields.io/github/license/stemdeckapp/stemdeck?style=flat-square" alt="License"></a>
</div>

<br>

<p align="center"><sub>JOIN THE COMMUNITY</sub></p>
<div align="center">
  <a href="https://github.com/stemdeckapp/stemdeck"><img src="https://img.shields.io/badge/GitHub-stemdeckapp-181717?style=flat-square&logo=github&logoColor=white" alt="GitHub"></a>
  <a href="https://discord.gg/YhCKsjhcwB"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://www.reddit.com/r/StemDeckApp/"><img src="https://img.shields.io/badge/Reddit-r%2FStemDeckApp-FF4500?style=flat-square&logo=reddit&logoColor=white" alt="Reddit"></a>
  <a href="https://www.instagram.com/stemdeck"><img src="https://img.shields.io/badge/Instagram-stemdeck-E4405F?style=flat-square&logo=instagram&logoColor=white" alt="Instagram"></a>
  <a href="https://x.com/StemDeckApp"><img src="https://img.shields.io/badge/X-StemDeckApp-000000?style=flat-square&logo=x&logoColor=white" alt="X"></a>
  <a href="https://www.youtube.com/@stemdeckapp"><img src="https://img.shields.io/badge/YouTube-stemdeckapp-FF0000?style=flat-square&logo=youtube&logoColor=white" alt="YouTube"></a>
  <a href="https://stemdeck.app"><img src="https://img.shields.io/badge/Website-stemdeck.app-000000?style=flat-square&logo=safari&logoColor=white" alt="Website"></a>
</div>

</div>

<br>

<p align="center">
  <b>Drop in a song. Get every instrument on its own track. Practice with them.</b><br>
  <sub>Runs on your own computer: no account, no subscription, and your audio is not uploaded.</sub>
</p>

<p align="center">
  <a href="#download"><img src="https://img.shields.io/badge/Download-free-f4b740?style=for-the-badge" alt="Download, free"></a>
  <a href="https://github.com/stemdeckapp/stemdeck/releases/latest"><img src="https://img.shields.io/github/v/release/stemdeckapp/stemdeck?style=for-the-badge&label=latest&color=2e3942" alt="Latest release"></a>
</p>

<p align="center">
  <a href="#download"><b>Download</b></a> &nbsp;·&nbsp;
  <a href="#what-you-can-do">What you can do</a> &nbsp;·&nbsp;
  <a href="#honest-comparison">Honest comparison</a> &nbsp;·&nbsp;
  <a href="#we-recommend">We Recommend</a> &nbsp;·&nbsp;
  <a href="#for-developers">For developers</a>
</p>

<p align="center">
  <img src="imgs/screenshot/stemdeck.png" alt="The StemDeck studio: a song split into vocals, drums, bass, guitar, piano and other, each on its own lane" width="100%">
</p>

StemDeck splits a song into up to six stems, vocals, drums, bass, guitar, piano and other, and opens them in a studio where you can mute, solo, slow down, loop, change the key and play along with a click. Sing along in Karaoke, or film yourself playing along in Performance. Drop in an audio file, or, once you turn on online search in Settings, Experimental, search for a song or paste a link. Separation runs on your own machine, and StemDeck does not upload your audio.

> **A separation tool, not a downloader.** StemDeck is for processing audio you have the right to use. What you import, the stems made from it, and the takes you record, are saved in your library folder on the machine that runs StemDeck; StemDeck does not upload or share them. See the [Disclaimer](#disclaimer).


<a name="download"></a>

## <img src="imgs/readme/download.svg" width="26" align="top" alt=""> Download

Each link downloads the latest release. [Release notes](https://github.com/stemdeckapp/stemdeck/releases/latest) · [Every version](https://github.com/stemdeckapp/stemdeck/releases) · [Code signing policy](#code-signing-policy)

| Platform | NVIDIA, AMD (Linux) or Apple Silicon | Everything else |
|---|---|---|
| <img src="imgs/readme/os-windows.svg" width="16" align="top" alt=""> &nbsp;**Windows** | [NVIDIA GPU](https://github.com/stemdeckapp/stemdeck/releases/latest/download/StemDeck-Windows-x64.NVIDIA.zip) | [No NVIDIA GPU](https://github.com/stemdeckapp/stemdeck/releases/latest/download/StemDeck-Windows-x64.zip) |
| <img src="imgs/readme/os-apple.svg" width="16" align="top" alt=""> &nbsp;**macOS** | [Apple Silicon (M1 and later)](https://github.com/stemdeckapp/stemdeck/releases/latest/download/StemDeck-macOS-arm64.dmg) | [Intel Mac](https://github.com/stemdeckapp/stemdeck/releases/latest/download/StemDeck-macOS-x64.dmg) |
| <img src="imgs/readme/os-linux.svg" width="16" align="top" alt=""> &nbsp;**Linux** | [NVIDIA or AMD GPU](https://github.com/stemdeckapp/stemdeck/releases/latest/download/StemDeck-Linux-x64.NVIDIA.tar.gz) | [No NVIDIA or AMD GPU](https://github.com/stemdeckapp/stemdeck/releases/latest/download/StemDeck-Linux-x64.tar.gz) |

<img src="imgs/readme/os-docker.svg" width="16" align="top" alt=""> &nbsp;**Docker / Unraid:** [`ghcr.io/stemdeckapp/stemdeck:latest`](https://github.com/stemdeckapp/stemdeck/pkgs/container/stemdeck). It runs on the CPU as it is; add `--runtime=nvidia` to use an NVIDIA GPU. For an AMD GPU (community-tested), use the `:rocm` tag with `--device /dev/kfd --device /dev/dri`. On Unraid, search "StemDeck" in Apps.

<details>
<summary><b>What's new in 0.23</b></summary>

<br>

- **Stem Fission (v1-Small and v1-Large),** Meta's MIT-licensed models for vocals, drums and bass. Download them from Settings > Models; they are slower than Demucs (v1-Large needs a graphics card with about 8 GB), and Auto never picks them. Details in [docs/models.md](docs/models.md).
- **DeFormer (Experimental),** a model that splits a song into twelve instruments. I do not ship it: you download the weights yourself and accept its licence first. Demucs stays the default.
- **Lyrics on imported songs.** Detect the lyrics of a song you imported, and fix a wrong line by double-clicking it.
- **A master volume fader** in the transport bar, from -60 dB to +6 dB. It is saved, and exported files are not changed by it.
- **Loop selection can snap to the beat grid.** Turn on Snap in the transport bar, and hold Shift during a drag to do the opposite for that drag.
- **An Allow microphone button** in Settings, Recording, so your audio inputs show their names.
- **A Supported models page** in Settings, which says what suits this computer and that each model has its own licence.
- **Five more people on We Recommend,** below.

All of it, with credits to the people who reported each problem, is in the [release notes](https://github.com/stemdeckapp/stemdeck/releases/latest).

</details>

<details>
<summary><b>Installing, per platform</b></summary>

<br>

**Windows and Linux.** Unzip, then run `StemDeck.exe` (Windows) or `StemDeck` (Linux). No installer and nothing else to install. Put the folder somewhere you can write to, such as `C:\StemDeck`: a portable StemDeck keeps its runtime, models and settings, and on Windows your songs by default, in a `data` folder beside it, so it cannot run from Program Files. The first launch downloads FFmpeg and the separation model, and on an NVIDIA card (or, on Linux, an AMD card ROCm supports, such as the RX 7000 and RX 9000 series) sets up GPU support; later launches start in seconds.

**macOS.** Open the DMG, drag StemDeck to Applications, then open it from there. StemDeck is signed and notarized, so macOS opens it like any other app, with no extra step. The first launch downloads the runtime and the model. Apple Silicon separates on its built-in GPU.

**Docker and Unraid.** See [Build from source](docs/build-from-source.md#docker) for the `docker run` line, GPU passthrough and the Unraid volume mapping.

**Updates.** The desktop app tells you when a new version is out. On Windows and Linux it usually installs the update for you. A version that changes the Python packages StemDeck runs on is a full download instead, about 300 MB on Windows and 420 MB on Linux, once, and the release notes say so at the top. On Windows, unzip it over your current StemDeck folder. The zip has no files inside `data`, so your songs, models and settings there stay as they are. A portable StemDeck no longer opens a library in `Documents\StemDeck\jobs` on its own: if yours is there, choose that folder once in Settings, StemData location. Unzipped into a new folder, StemDeck starts with default settings, without the songs from the old `data` folder, and downloads FFmpeg and the model again. On macOS, download the new DMG.

</details>

<a name="what-you-can-do"></a>

## <img src="imgs/readme/grid.svg" width="26" align="top" alt=""> What you can do

<a name="modes"></a>

### <img src="imgs/readme/grid.svg" width="22" align="top" alt=""> Modes

Pick one from **Mode** in the left rail. Each mode keeps its own choice of stems and its own saved mix of a song, so a change in one does not follow you into another.

- **Practice:** stems, mixer, speed, key, click and loop, without recording, EQ or the master.
- **Advanced:** everything, with recording tracks, take folders, an EQ on every lane, the master and video.
- **Karaoke:** the lyrics fill the window and light up word by word as the song plays. Switch the voice and the backing vocals on or off, and drag songs from the library into a queue.
- **Performance:** film yourself playing along to the song, then export the video.

### <img src="imgs/readme/stems.svg" width="22" align="top" alt=""> Split any song

- **Up to six stems** with Meta's open Demucs model: vocals, drums, bass, guitar, piano and other.
- **Lead and backing vocals** as separate lanes, on demand (not on Intel Macs).
- **Files:** MP3, WAV, FLAC, OGG, Opus, M4A and MP4.
- **Online search, off by default:** in Settings, Experimental, you can turn on online search with a preview, importing from a link, and queueing a whole playlist, after you accept that what you search for and import is your own responsibility. It works through the open source tool yt-dlp. See the [disclaimer](#disclaimer).
- **Pick only what you need** before you extract.
- **Choose the lanes in each mode** with **Stems**: the stems you pick get their own lane, the rest play together in Original. Nothing is separated again.

### <img src="imgs/readme/sliders.svg" width="22" align="top" alt=""> Practice with it

- **Mute or solo** any part, and set each one's volume.
- **Slow it down** to half speed, or anywhere from 0.50x to 0.99x, without changing the pitch.
- **Loop the hard part**, by dragging across the waveform.
- **Change the key**, of the whole song or of one part.
- **Play with a click** that follows the song, with a count-in, any beats per bar and groupings such as 3+2+2.
- **Fix the beat grid** when the click drifts: move, add or remove beats and mark the bar lines.

### <img src="imgs/readme/export.svg" width="22" align="top" alt=""> Film yourself playing

In Performance mode:

- **Your camera and your input:** pick a camera, or none, and your microphone or audio interface input.
- **Say what you play** with **I play**, and that part is taken out of the backing track you hear and out of the video.
- **Review the take** in step with the song, and trim its start and end on the **Take Timeline**.
- **Export to MP4** at 720p or 1080p, at 24, 30 or 60 fps. StemDeck uses your graphics card when its encoder passes a short test on your computer, and the CPU otherwise. **Settings > Export** has a Video encoder choice and a Test encoders button.
- **The video stays on your computer.** Uploading and live streaming are not part of this release.

### <img src="imgs/readme/gauge.svg" width="22" align="top" alt=""> Know the song

- **Key, tempo and loudness,** found for you.
- **Sections** such as verse, chorus and solo, detected for you (experimental) or marked by hand.
- **Synced lyrics** from LRCLIB, with timing you can fix by tapping along, or imported from a `.lrc` file you pick. With an NVIDIA GPU, or an AMD one on Linux, StemDeck can also write them down from the vocals when none are found.
- **Song and artist details** from MusicBrainz, Wikipedia and, optionally, Discogs.
- **MIDI from any stem,** the drums included, written down on your computer with an engine per stem: YourMT3+, which hears each instrument and keeps only the stem's own (downloaded the first time, 562 MB, and much faster with an NVIDIA graphics card), Spotify's open Basic Pitch, or for the piano ByteDance's piano transcription model, to open in your music software (not on Intel Macs).

### <img src="imgs/readme/export.svg" width="22" align="top" alt=""> Keep and share

- **Export** what you hear as one file, every part as a `.zip`, only the looped part, or, when the song came with a video, a video with the original picture. Add the click or a count-in if you like.
- **Drag a stem or a loop** from the desktop app straight into your other music software.
- **A library** with colored folders, tags you can search by (`#tag`), favorites, and a Trash that only deletes when you empty it.

### <img src="imgs/readme/eye.svg" width="22" align="top" alt=""> It explains itself

Click **Guide** in the left rail and point at anything. Every button, lane control and number says what it does, in plain words, and so do the Mode menu and the options in Settings. While Guide is on, clicks explain instead of acting, so nothing happens by accident.

**Settings** has a list of sections on the left and a search box, and most changes save as soon as you make them.

### <img src="imgs/readme/phone.svg" width="22" align="top" alt=""> On your phone too

Turn on **Make StemDeck available on your network** in Settings and scan the QR code. Your phone opens your library and mixer over your own Wi-Fi, with speed and key controls. No app store, no cloud.

<p align="center">
  <b>Windows, Linux and macOS</b> &nbsp;·&nbsp; <b>Docker and Unraid</b> &nbsp;·&nbsp; <b>11 languages</b><br>
  <sub>English · Deutsch · Español · Français · Bahasa Indonesia · 日本語 · 한국어 · Polski · Português (Brasil) · Português (Portugal) · 简体中文</sub>
</p>



<a name="honest-comparison"></a>

## <img src="imgs/readme/check.svg" width="26" align="top" alt=""> Honest comparison

StemDeck is not trying to beat the commercial stem-separation services. It covers the core well and stops there. This table is here so you can choose knowingly rather than find the gaps later.

| | StemDeck | Moises, LALAL.AI and similar |
|---|---|---|
| **Price** | Free and open source | Usually freemium, with credits or a subscription for regular use |
| **Where it runs** | On your own machine | Usually in the cloud, so your audio is uploaded |
| **Account** | None | Usually required |
| **Internet** | For links, the first model download, update checks, and song details and lyrics | Usually needed to process audio |
| **Privacy** | Your audio is not uploaded; song names are looked up for details and lyrics; crash reports only if you turn them on ([Privacy](#privacy)) | Processed on their servers, under their own retention policy |
| **Separation model** | Demucs `htdemucs_6s`, open source from Meta | Their own models, which may give better results |
| **Stems** | 6, plus lead and backing vocals | Varies; some offer more instruments |
| **Speed** | Depends on your hardware: fast on a GPU, slow on a CPU | Fast on any hardware |
| **Many songs at once** | An import queue and whole playlists, run one after another | Varies by service and plan |
| **Phone** | Your phone opens StemDeck over your own Wi-Fi; no app store app | Some offer mobile apps |
| **Practice tools** | Speed, key change, loops, click track with count-in, synced lyrics; no chord detection | Varies by product; often chords and more |
| **Polish** | A one-person open-source project | Polished, production-grade apps |
| **Source code** | Open source, forkable, self-hostable | Closed |

If you need the best quality, speed on any machine, or a store-bought phone app, the commercial products are worth the money. If you want stems for practice and study, keep your audio private, and like software with no strings attached, StemDeck is enough.


<a name="we-recommend"></a>

## <img src="imgs/readme/person.svg" width="26" align="top" alt=""> We Recommend

StemDeck is free and **does not accept any money, sponsorship, or funding**  from anyone listed below. I share these makers and artists and communities purely for the joy of pointing you toward wonderful people doing beautiful work. Go meet them ❤️

| Category | Name | What they do | Link |
|---|---|---|---|
| Artists & Creators | Adrianna Claro | Soul and Contemporary R&B Singer, Songwriter and Composer | [Spotify](https://open.spotify.com/album/10fZ48iJhIe3lWcXSMUlFG) · [Apple Music](https://music.apple.com/us/album/happy/1592026727?i=1592026728) |
| Artists & Creators | Analog4Lyfe | Analog gear specialist | [@analog4lyfe](https://www.instagram.com/analog4lyfe) |
| Artists & Creators | Dead röses | Cork-based punk rock band | [@dead_rosesband](https://www.instagram.com/dead_rosesband) |
| Artists & Creators | GOATWOLF | Music producer, DJ & content creator | [@prodbygoatwolf](https://www.instagram.com/prodbygoatwolf/) |
| Artists & Creators | Hold Me Tight | Metal and hardcore band from Sardinia, Italy | [@holdmetightband](https://www.instagram.com/holdmetightband) · [Spotify](https://open.spotify.com/artist/393hXDE11Rqi6q49x8KwXO) |
| Artists & Creators | Joao Gaspar | Producer, film scorer, touring/session musician | [@jay_glaspar](https://www.instagram.com/jay_glaspar) |
| Artists & Creators | Killah Trakz | Industry Secret Villain and Media Influencer | [@killahtrakz](https://www.instagram.com/killahtrakz/) · [Spotify](https://open.spotify.com/artist/6nePYOqT4E7D4C48twPtKk) · [Apple Music](https://music.apple.com/us/artist/killah-trakz/371296633) |
| Artists & Creators | Mines | Progressive metal band from Manchester, UK | [@minesbanduk](https://www.instagram.com/minesbanduk) · [Spotify](https://open.spotify.com/artist/1qwuQbIn7mbhX332OgHpF7) · [YouTube](https://www.youtube.com/@minesbanduk) |
| Artists & Creators | More Notes Less Talk | Gear-focused creative project with a raw, tape-recorded identity | [@morenoteslesstalk](https://www.youtube.com/@morenoteslesstalk) |
| Artists & Creators | NIHIL | Modern alternative metal from Argentina. Fueled by emotionally charged vocals, anger and emptiness | [@somosnihil](https://www.instagram.com/somosnihil/) · [Spotify](https://open.spotify.com/artist/1OeKplJxFNM6JHrWeo2SaV) |
| Artists & Creators | Sassy | Vocalist, songwriter, producer & content creator | [@sassysingz](https://www.instagram.com/sassysingz/) |
| Artists & Creators | The Designer of Things | Illustrator inspired by nautical, architectural and design heritage | [thedesignerofthings.com](https://thedesignerofthings.com) · [@thedesignerofthings](https://www.instagram.com/thedesignerofthings/) |
| Artists & Creators | Tiziano Alimonti | Guitarist, songwriter & audio content creator | [@lion_brutus](https://www.instagram.com/lion_brutus/) · [tizianoalimonti.com](https://www.tizianoalimonti.com/en/) |
| Instrument Builders & Repair | Dlima Guitars | Custom guitars and basses | [@dlimaguitars](https://www.instagram.com/dlimaguitars) |
| Instrument Builders & Repair | Kris Luthier | Instrument repair and restoration | [@krisluthier](https://www.instagram.com/krisluthier) |
| Instrument Builders & Repair | Lisbon Guitar Works | Handmade guitars in Lisbon | [dlimaguitars.com](https://dlimaguitars.com) |
| Media & Community | Not Another Audio Podcast | Audio, music and tech industry podcast by working professionals | [Libsyn](https://directory.libsyn.com/shows/view/id/20f5a1e3-6fea-4d41-8cdf-451ce6fc6cda) |
| Media & Community | r/bass | Bass-player community | [r/Bass](https://www.reddit.com/r/Bass) |
| Media & Community | slashCAM | Camera, video, and post-production media | [@slashcam.de](https://www.instagram.com/slashcam.de) |
| Music & Karaoke Technology | Beltr | Local, subscription-free karaoke software | [beltr.app](https://beltr.app/) |
| Music & Karaoke Technology | Seratone | TV-based karaoke system | [seratone.audio](https://seratone.audio/) |
| Writers & Storytellers | Alexandre Borges | Portuguese writer, screenwriter, and cultural commentator | [Books & author profile](https://www.instagram.com/alexgram_b/) |


## <img src="imgs/readme/zap.svg" width="26" align="top" alt=""> Star history

<a href="https://www.star-history.com/?repos=stemdeckapp%2Fstemdeck&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=stemdeckapp/stemdeck&type=date&theme=dark&legend=top-left&sealed_token=ZCLzbiDb9k7qGcBlGZ4Y7ztZz0mepkiAVraLOc4qeVQjSM_MfPIQD7P9n2wvwBM8mw8EKfkSAQfM2vByzi3mEPklzgSWtYnVzZsfexzb7LxwoATlrgSmWesQiwczpg4xa32nF4_Np1Qpe62s5eFsl0o46JzPuwwd5M6pwShbj1PfDMFD4b0Yuu0jH3rD" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=stemdeckapp/stemdeck&type=date&legend=top-left&sealed_token=ZCLzbiDb9k7qGcBlGZ4Y7ztZz0mepkiAVraLOc4qeVQjSM_MfPIQD7P9n2wvwBM8mw8EKfkSAQfM2vByzi3mEPklzgSWtYnVzZsfexzb7LxwoATlrgSmWesQiwczpg4xa32nF4_Np1Qpe62s5eFsl0o46JzPuwwd5M6pwShbj1PfDMFD4b0Yuu0jH3rD" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=stemdeckapp/stemdeck&type=date&legend=top-left&sealed_token=ZCLzbiDb9k7qGcBlGZ4Y7ztZz0mepkiAVraLOc4qeVQjSM_MfPIQD7P9n2wvwBM8mw8EKfkSAQfM2vByzi3mEPklzgSWtYnVzZsfexzb7LxwoATlrgSmWesQiwczpg4xa32nF4_Np1Qpe62s5eFsl0o46JzPuwwd5M6pwShbj1PfDMFD4b0Yuu0jH3rD" />
 </picture>
</a>


<a name="for-developers"></a>

## <img src="imgs/readme/wrench.svg" width="26" align="top" alt=""> For developers

| Page | What it covers |
|---|---|
| **[Build from source](docs/build-from-source.md)** | The macOS app, a web server on any platform, Docker and Unraid |
| **[Configuration](docs/configuration.md)** | Environment variables, and serving other devices over https |
| **[HTTP API](docs/api.md)** | The endpoints the web app uses |
| **[Troubleshooting](docs/troubleshooting.md)** | Common problems, and what lives where on disk |
| **[Model licenses](docs/models.md)** | Where each machine-learning model's license comes from |

<details>
<summary><b>Built with</b></summary>

<br>

StemDeck is built on **[Python 3.12](https://python.org)** managed via **[uv](https://github.com/astral-sh/uv)**, with a **[FastAPI](https://fastapi.tiangolo.com)** backend serving REST and Server-Sent Events. Stem separation uses **[Demucs](https://github.com/facebookresearch/demucs)** (`htdemucs_6s`), Meta AI's open-source 6-stem neural network. The optional on-demand lead/backing vocal split runs the UVR-MDX-NET Karaoke 2 model via **[audio-separator](https://github.com/nomadkaraoke/python-audio-separator)**, trained as part of the **[Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui)** project by Anjok07. Link import and search, when turned on, go through **[yt-dlp](https://github.com/yt-dlp/yt-dlp)**; transcoding and mixing use **[FFmpeg](https://ffmpeg.org)**. BPM detection and key analysis run on **[librosa](https://librosa.org)**; loudness measurement uses **[pyloudnorm](https://github.com/csteinmetz1/pyloudnorm)** (ITU-R BS.1770). The macOS and Windows desktop shells are **[Tauri v2](https://tauri.app)** (Rust/WKWebView on macOS, Rust/WebView2 on Windows). The frontend is vanilla JS with the Web Audio API, no framework and no build step; waveforms are rendered on `<canvas>` using min/max sample rendering.

*Thanks to the creators and maintainers of all the open-source libraries that make StemDeck possible.*

</details>


<a name="privacy"></a>

## <img src="imgs/readme/eye.svg" width="26" align="top" alt=""> Privacy

Your audio, stems, recordings and library stay on the machine that runs StemDeck. The one thing StemDeck can send about itself is a crash report, and only from the desktop app, only after you turn on **Settings, Privacy, Send crash reports**. It is off on every install. A report holds the error message, with paths, file and song names, addresses and names taken out first, and the names of the StemDeck functions that were running with their line numbers (never a file name or a path), plus the app version, the operating system and the processor type. It holds no ID that points to you. Turning it off stops reports at once. The Docker image, the Unraid template and any server never send crash reports.

What is sent, where it goes and how to have it deleted: [privacy notice](docs/privacy.md).

<a name="code-signing-policy"></a>

## <img src="imgs/readme/shield.svg" width="26" align="top" alt=""> Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

What is signed: `StemDeck.exe`, the Windows program inside `StemDeck-Windows-x64.zip`, `StemDeck-Windows-x64.NVIDIA.zip` and the in-app update. The zip files themselves are not signed; each has a `.sha256` file beside it on the release page. The macOS app is signed and notarized through Apple, not SignPath, and the Linux builds are not signed.

How it is signed: the [Windows release workflow](.github/workflows/windows-release.yml) builds `StemDeck.exe` from this repository on a GitHub-hosted runner, and SignPath checks that origin before it signs. Every signing request for a release is approved by hand.

Team roles:

- Committers and reviewers: [thcp](https://github.com/thcp), the maintainer. Every change from anyone else arrives as a pull request and is reviewed before it is merged.
- Approvers: [thcp](https://github.com/thcp).

Privacy: see [Privacy](#privacy) above and the [privacy notice](docs/privacy.md). StemDeck sends nothing about itself unless crash reports are turned on. Song names are sent to the song detail and lyrics services named in Settings, as the [Disclaimer](#disclaimer) describes.

<a name="disclaimer"></a>

## <img src="imgs/readme/flag.svg" width="26" align="top" alt=""> Disclaimer

StemDeck is a local audio stem separation tool intended for personal study, research, and experimentation. It is not a downloading service. Audio you import, the stems made from it, and the takes you record, are saved only in the library folder on the machine that runs StemDeck, and StemDeck does not upload, share or redistribute them. To find song details and lyrics it sends the song's name to the services named in its Settings and, only if you add an AcoustID key, an audio fingerprint; it does not send the audio itself.

Online search and importing from a link are off by default, on every new install and on every install updated from an earlier version. They turn on only in Settings, Experimental, and only after you accept a statement that is always shown there: you alone are responsible for what you search for and download, and for following the terms of each service and copyright law. StemDeck only provides a connection to the open source tool [yt-dlp](https://github.com/yt-dlp/yt-dlp) and has no responsibility for how it is used. Automated downloading may be against a service's terms of service. You, the user, are solely responsible for ensuring you have the right to process any audio you submit, for complying with the terms of service of any site you use, and for respecting the copyright of the material you work with.

You are also responsible for following the licenses of the underlying tools this project depends on (yt-dlp, Demucs, FFmpeg, PyTorch, and others listed in `pyproject.toml`).

The author(s) of StemDeck provide this software "as is", without warranty of any kind, and accept no responsibility or liability for how it is used.


## <img src="imgs/readme/shield.svg" width="26" align="top" alt=""> License

StemDeck is free software under the [GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only). You may use, study, change and share it. If you change it and let other people use your version over a network, the AGPL asks you to offer them its source code too; the About dialog links to the source for that reason.

Releases up to and including 0.20.0 were published under Apache-2.0, and copies received under those terms keep them.

Every download ships StemDeck's own `LICENSE.txt`, a `THIRD_PARTY_NOTICES.txt` and a `licenses/` folder. `licenses/INDEX.txt` lists each packaged Python dependency with its version and license, and each one's full license text sits beside it. That inventory is generated from the packaged interpreter at build time, so it describes what actually shipped rather than what was expected to.

FFmpeg is a GPL build. StemDeck downloads it and runs it as a separate executable, so it does not change StemDeck's own license, and `THIRD_PARTY_NOTICES.txt` carries the written offer of source for the exact build your platform receives.

[NOTICE.md](NOTICE.md) lists the outside data, services and models StemDeck uses, and the license or terms of each.


## <img src="imgs/readme/globe.svg" width="26" align="top" alt=""> Community

Questions, ideas and show-and-tell are all welcome.

<div align="center">
  <a href="https://github.com/stemdeckapp/stemdeck"><img src="https://img.shields.io/badge/GitHub-stemdeckapp-181717?style=flat-square&logo=github&logoColor=white" alt="GitHub"></a>
  <a href="https://discord.gg/YhCKsjhcwB"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://www.reddit.com/r/StemDeckApp/"><img src="https://img.shields.io/badge/Reddit-r%2FStemDeckApp-FF4500?style=flat-square&logo=reddit&logoColor=white" alt="Reddit"></a>
  <a href="https://www.instagram.com/stemdeck"><img src="https://img.shields.io/badge/Instagram-stemdeck-E4405F?style=flat-square&logo=instagram&logoColor=white" alt="Instagram"></a>
  <a href="https://x.com/StemDeckApp"><img src="https://img.shields.io/badge/X-StemDeckApp-000000?style=flat-square&logo=x&logoColor=white" alt="X"></a>
  <a href="https://www.youtube.com/@stemdeckapp"><img src="https://img.shields.io/badge/YouTube-stemdeckapp-FF0000?style=flat-square&logo=youtube&logoColor=white" alt="YouTube"></a>
  <a href="https://stemdeck.app"><img src="https://img.shields.io/badge/Website-stemdeck.app-000000?style=flat-square&logo=safari&logoColor=white" alt="Website"></a>
</div>

## <img src="imgs/readme/link.svg" width="26" align="top" alt=""> Contributing

Issues, feature suggestions and pull requests are welcome. See the [open issues](https://github.com/stemdeckapp/stemdeck/issues) for what is planned, and [Build from source](docs/build-from-source.md) to run it yourself.

If you would like to support the time I put into StemDeck, a Donate button shows in the app's left rail as soon as donating is set up. Donating is optional: StemDeck stays free, with every feature, for everyone.
