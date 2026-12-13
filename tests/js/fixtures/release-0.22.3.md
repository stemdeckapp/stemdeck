**In this release**

1. [Which file do I download?](#which-file-do-i-download)
2. [What's new in 0.22.3](#whats-new-in-0223)
   - [Fixes](#fixes)
   - [Unraid](#unraid)
   - [Known limits](#known-limits)
3. [Issues addressed in 0.22.3](#issues-addressed-in-0223)

---

## Which file do I download?

| Your setup | Download |
|---|---|
| **Windows**, NVIDIA GPU | [`StemDeck-Windows-x64.NVIDIA.zip`](https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-Windows-x64.NVIDIA.zip) |
| **Windows**, no NVIDIA GPU | [`StemDeck-Windows-x64.zip`](https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-Windows-x64.zip) |
| **Linux**, NVIDIA GPU | [`StemDeck-Linux-x64.NVIDIA.tar.gz`](https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-Linux-x64.NVIDIA.tar.gz) |
| **Linux**, no NVIDIA GPU | [`StemDeck-Linux-x64.tar.gz`](https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-Linux-x64.tar.gz) |
| **macOS**, Apple Silicon (M1-M4) | [`StemDeck-macOS-arm64.dmg`](https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-macOS-arm64.dmg) |
| **macOS**, Intel | [`StemDeck-macOS-x64.dmg`](https://github.com/stemdeckapp/stemdeck/releases/download/v0.22.3/StemDeck-macOS-x64.dmg) |
| **Docker / Unraid** | Nothing here, pull `ghcr.io/stemdeckapp/stemdeck:0.22.3` |

Pick **one**. Each Windows and Linux download is complete on its own: unzip and run, no installer, no toolchain. Everything else in the asset list is used by StemDeck itself, in particular the small `-app` files are the updater's payload and will not run on their own.

---

## What's new in 0.22.3

StemDeck 0.22.3 fixes the Choose folder button for the MuScriptor weights folder in the desktop app. Thank you to the person who reported it.

**Read this first:** none of the Python parts changed, so the in-app updater offers this release as a normal update. Your library is not touched.

### Fixes

- **MuScriptor folder picker.** In Settings, Models, the Choose folder button next to the weights folder opens the system folder picker again. Before, it showed "The folder picker could not be opened" and the folder had to be typed. Typing the path still works.

### Unraid

- The Unraid template pins 0.22.3.

### Known limits

- The report came from macOS, and this fix has not been tried on a Mac yet. It is checked by tests and builds, not by a person on that hardware.

### Issues addressed in 0.22.3

- ![Critical](https://img.shields.io/badge/Critical-DE350B?style=flat-square) data loss, security hole, crash or app will not start, wrongly deletes or exposes files.
- ![High](https://img.shields.io/badge/High-FF8B00?style=flat-square) a main feature broken or hanging, a silent wrong result, a failed upgrade or setup.
- ![Medium](https://img.shields.io/badge/Medium-B38600?style=flat-square) a feature degraded, a wrong display, a platform-specific problem with a workaround.
- ![Low](https://img.shields.io/badge/Low-36B37E?style=flat-square) polish, wording, translation, documentation, new features nobody was blocked on.

| Priority | Issue | What changed for you |
|---|---|---|
| ![Medium](https://img.shields.io/badge/Medium-B38600?style=flat-square) | #1283 | Choose folder for the MuScriptor weights folder opens the system picker in the desktop app. |
| ![Low](https://img.shields.io/badge/Low-36B37E?style=flat-square) | #1286 | The Unraid template pins the current release. |

If something here does not behave as described, tell me on the issue tracker and I will look at it.

