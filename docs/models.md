# Model licensing notes

Records the license basis for ML checkpoints StemDeck downloads at runtime.
Not exhaustive -- only entries where the decision wasn't a simple upstream
license file are documented here.

## About the models

StemDeck does not ship these models, apart from the small Basic Pitch one. They are listed in Settings > Models as a convenience: most are downloaded from their publisher the first time you need them, and a few use weights you bring yourself. Each model comes under its own licence, and how you use them is your own responsibility, so take a moment to read the licence shown on each row.

## Where each model comes from

Settings > Models shows a **Source** line under every supported model: who
made it, and a link to the page they publish it on. The link is always the
original author's own page, never a re-upload or a mirror, and it opens in
your web browser (in the desktop app too). Each fact below was read on that
page itself on 2026-11-26 (`_SOURCES` in `app/core/model_inventory.py`).

| Model | Author | Page | Licence |
|---|---|---|---|
| HT Demucs 6 stems, HT Demucs fine-tuned | Meta AI (Rouard, Massa, Défossez) | https://github.com/facebookresearch/demucs | MIT (its `LICENSE`) |
| Stem Fission v1-Small, v1-Large | Meta (Dunn, Polisi, Qian, Cheng and Yang) | https://huggingface.co/facebook/stem-fission | MIT (the model card: code and weights; the encoder weights are derived from PupuM2D and also covered by its MIT licence) |
| Mel-Band RoFormer (Kim) | Kimberley Jensen | https://huggingface.co/KimberleyJSN/melbandroformer | MIT, as the model card declares at the pinned revision |
| UVR-MDX-NET Karaoke 2 | Ultimate Vocal Remover (Anjok07, aufr33) | https://github.com/Anjok07/ultimatevocalremovergui | MIT, with credit to UVR |
| Basic Pitch | Spotify | https://github.com/spotify/basic-pitch | Apache-2.0 |
| ByteDance Piano Transcription | Qiuqiang Kong (ByteDance) | https://zenodo.org/records/4034264 | CC BY 4.0 (the Zenodo record) |
| YourMT3+ | Sungkyun Chang | https://huggingface.co/mimbres/YourMT3 | Apache-2.0 (the model card) |
| MuScriptor (weights the person brings, never shipped or downloaded) | Kyutai and Mirelo | https://huggingface.co/MuScriptor | CC BY-NC 4.0, non-commercial (the code is MIT) |
| Whisper turbo, Whisper small | OpenAI | https://github.com/openai/whisper | MIT (its README: code and weights) |
| Beat This! (final0) | Foscarin, Schlüter and Widmer (JKU Linz) | https://github.com/CPJKU/beat_this | MIT (its README: code and weights) |

A model that is not downloaded, or only partly, has a **Download** button
beside its state, so it can be fetched before the first song needs it: the
same file from the same address its own code would fetch, checked against
its pinned size and SHA-256 before it takes its name. While it runs the state
says "Downloading X of Y MB" and the button is **Cancel**; nothing of a
cancelled or failed download is kept. Karaoke 2, beat_this's `final0` and the
two Whisper files are pinned for this in `app/core/config.py` (the address,
the size, and a SHA-256 measured on 2026-11-26, cross-checked against what
each host publishes: UVR's own model index for Karaoke 2, the file share's
SHA-1 for beat_this, the SHA-256 in Whisper's own addresses).

**Models location.** In the desktop app, Settings > Models > Models
location shows where the models are kept and how much space they take, and
**Change** moves them to a folder you choose, for example on a drive with
more room (#1252). Every model is copied and checked byte for byte before the
new folder is saved, and only then removed from the old one, so a failed move
leaves them where they were. StemDeck uses the new folder after a restart, and
until then saves no changes. The song sections model (11 MB) stays in the
cache folder, which does not move. Docker, Unraid and any install that sets
`STEMDECK_MODELS_DIR` keep the folder the deployment gives them.

A model a deployment swapped in through the environment
(`STEMDECK_KARAOKE_MODEL`, `STEMDECK_BEAT_MODEL`) says **Source: not
verified**, with no link and no licence: StemDeck knows it only by its name. A
model you added yourself says **Source: added by you**, with the Hugging Face
link you added it from, if any.

## Demucs (htdemucs_6s)

MIT, published by the `demucs` PyPI package (Meta/Facebook Research). No
audit needed -- an unambiguous upstream license.

This is the base model: it supplies all six stems, and every song made before
Settings > Separation existed was separated with it.

## Demucs fine-tuned (htdemucs_ft)

- **Supplies**: drums and bass (it also makes vocals and other, which
  StemDeck does not take from it).
- **License**: MIT, the same `demucs` package and upstream as `htdemucs_6s`.
- **Upstream**: https://github.com/facebookresearch/demucs
- **Download**: four checkpoints of 84,141,271 bytes each (about 336 MB in
  all), fetched through `torch.hub` the first time a song uses it. Not bundled.
  Each is pinned by its full SHA-256 (`app/core/stem_models.py`), as is
  `htdemucs_6s`'s: the download is kept only if it matches, and a cached copy
  that does not match is removed and fetched again before the model loads.

Optional, and never what "Auto" picks. Measured on the maintainer's machines
it takes about 4 times the CPU time of `htdemucs_6s` (a real-time factor of
1.84 against 0.50) for about 0.6 dB better drums and bass on a vendor test
set. StemDeck has not reproduced that figure. Whether the gain is worth the
time is left to you.

## Mel-Band RoFormer vocals (kim_mel_roformer)

- **Supplies**: vocals only.
- **Checkpoint**: `MelBandRoformer.ckpt`, Kimberley Jensen's Mel-Band RoFormer
  vocals model.
- **Source**: https://huggingface.co/KimberleyJSN/melbandroformer
- **License**: MIT, as the model card declares. That is the only licence
  statement there is: neither the Hugging Face repository nor the author's
  GitHub repository (`KimberleyJensen/Mel-Band-Roformer-Vocal-Model`) has a
  LICENSE file. The card's licence field read `unknown` at the first upload
  (2024-08-06), `gpl-3.0` from 2025-06-17 and `mit` from 2026-04-22, the
  revision StemDeck pins.
- **Runtime**: audio-separator's `MelBandRoformer` class (MIT,
  `nomadkaraoke/python-audio-separator`), the same package that runs Karaoke 2.
  StemDeck reads the checkpoint itself and runs it in its own separation worker.
- **Download**: 913,106,900 bytes (913 MB), fetched by StemDeck the first time
  a song uses it, into `<models>/roformer/MelBandRoformer.ckpt`. Not bundled in
  any installer.
- **Pinned**: Hugging Face revision `ac9b0614ab3cd7f77219e18ba494dfd93956c348`,
  SHA-256 `87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e`.
  The download URL names the revision, not `main`, and the download is kept
  only if its size and full SHA-256 match. A file of the wrong size is
  downloaded again. A file that does not load is checked against the SHA-256:
  when it does not match it is removed and downloaded again, once; when it
  matches it is kept, and the error says the file is intact.
- **Hardware**: a GPU is recommended. On an NVIDIA card, or an AMD card with a
  ROCm build of torch (both report as `cuda`), "Auto" picks it for vocals when
  the card has 4096 MB or more of memory, or when the memory is unknown. On a
  CPU it is possible but slow (a real-time factor of 3.4 against 0.50 for
  `htdemucs_6s`), and on Apple's MPS it is not recommended. On ROCm StemDeck
  makes one tensor contiguous before attention, which that build needs.

Why the revision and the hash are pinned: the model card's license field has
changed twice. A pinned revision means the file StemDeck checks is the file
whose card StemDeck read, and a later change to the card or the file cannot
reach an install silently. If you want to review the licence yourself, read
the card at the revision above.

<!-- credit pending: the maintainer decides how to credit the community implementation of the Kim engine -->

## Stem Fission (stem_fission_small, stem_fission_large)

- **Supplies**: vocals, drums and bass only. Its own "other" output is not
  used: guitar, piano and other come from `htdemucs_6s`.
- **Source**: https://huggingface.co/facebook/stem-fission (weights) and
  https://github.com/facebookresearch/stem-fission (code), by Meta. Paper:
  https://arxiv.org/abs/2612.27694.
- **Licence**: MIT. The model card (read at the pinned revision) says: "The code
  and the weights are released under the MIT license", and that the weights of
  the audio encoders (`stem-fission-*-encoder-*.pt`) are derived from PupuM2D
  and "are also covered by its MIT license". The vendored copies are
  `app/_vendor/stem_fission/LICENSE.stem_fission` (Copyright (c) Meta
  Platforms, Inc. and affiliates) and `LICENSE.PupuM2D` (Copyright (c) 2026
  PupuM2D contributors). The weights are not gated.
- **Code**: Meta's inference code is vendored in `app/_vendor/stem_fission`
  (commit `5f4ab8b5a12427bba01634497e80f1692f2d6693`), because the upstream
  package asks for a newer torch than StemDeck pins. Four files are unchanged,
  `models.py` is rewritten to read local files only, and `app/_vendor/stem_fission/NOTICE`
  lists every change. Only the separation worker imports it.
- **Download**: only from Settings > Models, never by a song. Pinned to Hugging
  Face revision `42d524af9997186360cc6a5dcc227c6100ac178a`; every file is checked
  against its size and SHA-256, and the download URL names the revision, not
  `main`. Small is 1,774,401,470 bytes (about 1.8 GB), Large is 4,136,593,336
  bytes (about 4.1 GB). With both installed, the two encoders are different
  files, so they take about 5.9 GB.
- **Auto never picks it.** It is offered for vocals, drums and bass in
  Settings > Separation, and only when you choose it. A song whose Fission model
  fails or is not downloaded is separated with `htdemucs_6s`.

Measured on one computer (RTX 3080, a 3.9 minute song, 232.8 s of audio),
measured by the maintainer:

| | Download | Graphics memory | On the GPU | On the processor |
|---|---|---|---|---|
| `htdemucs_6s` (for reference) | 55 MB | | 8.2 s | |
| v1-Small | about 1.8 GB | about 4 GB (floor 4096 MB; 2977 MB measured in use) | 18 s (real-time factor 0.08) | very slow, about 8 times real time (233 s for a 30 s clip) |
| v1-Large | about 4.1 GB | about 8 GB (floor 8192 MB; 5300 MB measured in use) | 191 s (real-time factor 0.82) | not offered |

The model card gives 4 GB (Small) and 7 GB (Large) of graphics memory at bf16.
StemDeck's floors are a margin over what was measured, not a measured failure
point. Other cards will differ; these are one card's figures, not a promise.

**By ear.** The maintainer found v1-Large the best of the models tried, on
listening. That is one listener's opinion, not a measurement, and no quality
number is claimed here. The authors report 14.97 dB average cSDR on MUSDB18-HQ
for four stems; that is their figure, not one StemDeck measured.

**Hardware floors.** Small needs an NVIDIA graphics card with about 4 GB, or
runs on the processor very slowly. Large needs an NVIDIA graphics card with
about 8 GB and does not run on the processor. A model that cannot run on this
computer says why in Settings, and the next song uses the recommended model.

**Not verified.** Speed on any card other than the RTX 3080, and on Apple
silicon or AMD cards. Quality beyond one listener's ear. The other nine
languages of the Settings notes were not read by a native speaker.

## Choosing a model per stem

Settings > Separation lists one row per stem. Vocals, drums, bass, guitar and
piano each take a model; "Auto" is the default and a missing setting means
"Auto".

| Stem | Choices | "Auto" picks |
|---|---|---|
| Vocals | `htdemucs_6s`, `kim_mel_roformer` | `kim_mel_roformer` on a GPU that can run it, else `htdemucs_6s` |
| Drums | `htdemucs_6s`, `htdemucs_ft` | `htdemucs_6s` |
| Bass | `htdemucs_6s`, `htdemucs_ft` | `htdemucs_6s` |
| Guitar | `htdemucs_6s` | `htdemucs_6s` |
| Piano | `htdemucs_6s` | `htdemucs_6s` |

`stem_fission_small` and `stem_fission_large` are offered for vocals, drums and
bass once downloaded; "Auto" never picks them (see
[Stem Fission](#stem-fission-stem_fission_small-stem_fission_large)).

A model you added is listed too, after these, for each stem it declares
("Auto" never picks it; see [My models](#my-models-bring-your-own)).

Two stems are never chosen. Other is what is left of the song after the five
chosen stems are taken out, so the stems always add up to the song. Lead and
backing stay the Karaoke 2 split of the finished vocals, so a better vocal stem
feeds it with no change.

`deformer_m` and `deformer_s` (weights you bring) are offered for all five
stems and never picked by "Auto". DeFormer is
experimental: no complete separation has been run with it yet. They run only where the memory is:

| Separating on | Needed (total) | Free when the pass starts |
|---|---|---|
| NVIDIA or ROCm GPU, DeFormer-S | 16000 MiB of GPU memory (16 GB cards pass) | 15360 MiB of GPU memory, 4096 MiB of system memory |
| NVIDIA or ROCm GPU, DeFormer-M | 23000 MiB of GPU memory (24 GB cards pass) | 22528 MiB of GPU memory, 4096 MiB of system memory |
| CPU, only when turned on | 46000 MiB of system memory (48 GB computers pass) | 35000 MiB of system memory |
| Apple MPS | never | |

The extra instruments DeFormer makes (acoustic and electric guitar, strings,
sitar, pitched percussion, keys, wind, SFX and the rest of the mix) are offered
in the Extract row as soon as one stem is saved on a DeFormer. They are parts
of one pass of one model, so a job that picks one runs DeFormer for the whole
song: all five stems are set to that DeFormer (the larger, when both sizes are
saved) whatever the other slots said. A job that picks none keeps the plan as
saved. Where DeFormer cannot run (no weights, MPS, too little memory, or the
processor switch off) the parts still show, greyed, with the reason
(`GET /api/config` `locked_stems`, `locked_reason`).

On the CPU it is off until "Run DeFormer on the processor" is turned on in
Settings, Separation (`deformer_cpu`). One measurement, DeFormer-S on a 30 s
clip on a computer with 64 GB: the worker grew to 33.5 GB and was 7% done after
about 7 minutes, when it was stopped. macOS does not say how much memory is
free, so DeFormer does not run on the CPU there.

Settings also takes a limit in whole GB for each kind of memory
(`deformer_vram_limit_gb`, from 15; `deformer_ram_limit_gb`, from 12), up to
what the computer has. Empty is automatic. A limit only narrows the table
above: one under what a pass needs free means DeFormer does not run there.

The GPU figures come from one report, not from a survey of cards. On an
RTX 4090 (24 GB) the decoder first took all twelve slots as one batch, held
about 22 GB on a 334 s song and ran out of memory. It now decodes the slots
three at a time (`SLOT_GROUP`), and never decodes a slot that was not asked
for. The audio was reported identical for groups of 1, 2, 3 and 6, and the
peak was 13,732 MiB for DeFormer-S and 20,274 MiB for DeFormer-M. The worker
caps its allocation at the free memory less 1 GiB, so the "free" figure is the
peak plus that 1 GiB plus a margin of about 4% (S) and 6% (M). The totals sit
a little above it. Speed on that card, in a VM: 0.82 seconds of work per second
of audio for S, 2.0 for M (`gpu_rtf`); other cards will differ, and the speed
test is not run for DeFormer. Neither the peaks nor the speeds are verified on
other cards. Unknown total memory counts as
not enough. The planner reads GPU memory from nvidia-smi (so a ROCm card, which
it cannot read, is not planned) and system memory from the OS, or a Linux
cgroup limit when that is lower. The worker checks again before it loads the
model, on every path (a fill and a re-extract included). On a GPU it caps its
allocation at the free memory less 1 GiB, or at the limit when that is lower,
so it fails with out of memory instead of spilling into system memory. While a
pass runs it watches the system memory and ends itself when less than 4096 MiB
is free or it holds more than the limit. A refused, stopped or failed pass is
stood in for by `htdemucs_6s`; a fill, which never stands another model in,
fails.

The recommendation follows the device a song will separate on:

- **NVIDIA or ROCm GPU with enough memory**: Kim for vocals.
- **GPU under 4096 MB**: `htdemucs_6s`, and Settings says the memory is the reason.
- **CPU or Apple MPS**: `htdemucs_6s`.
- **Kim not installable here** (for example Intel macOS, where audio-separator
  is not installed): `htdemucs_6s`.

The 4096 MB floor is a margin over the 2017 MB Kim used in a measurement. It
is not a measured failure point. A card that is too small fails loudly and the
song retries on the CPU. On that retry the stems left on "Auto" use what "Auto"
picks on a CPU (`htdemucs_6s`); a model chosen in Settings is kept.

Each song records the models it was made with, and Fill stems reuses them.
Songs separated before this version fill missing stems with the new scaling;
levels can differ slightly. A
choice made in Settings applies to the next song, not to one already running.
Best quality (Settings > Separation) widens the shift averaging of the Demucs
passes only; the Kim pass is unchanged.

### One stem of a finished song

In Advanced mode each of these five lanes has a **Model** button (a
microchip) in its header, in a column of its own between the Key controls and
the M, S, EQ and download buttons. Its name says the model the song's stem was
made with, and a dot on it shows when that is not the model Settings uses for
new songs. It opens a row under the lane, on its own or after the lane's EQ
and effects rows, with the same list as Settings, starting at the song's own
model. **Re-extract** separates that one stem again from the original track with
the chosen model (progress and **Cancel** while it runs); Other is rebuilt so
the stems still add up to the song, and the song reloads with every lane's
volume, mute, solo and EQ kept. **Undo** puts back the stem from before the
last re-extract; **Keep** (pressed twice) discards that earlier version for
good. A Vocals re-extract sets the Lead + Backing pair aside, since it was made
from the old vocals: split again for a new pair, or Undo for the old one. A song whose original is not kept and has no link to fetch it
again cannot be re-extracted, and the row says so. The routes are in
[docs/api.md](api.md).

### Benchmark

The static rule above is a guess about your machine. Settings > Separation has
a **Run benchmark** button that measures it instead. It takes about a minute,
runs only while nothing is separating, uses a short signal StemDeck generates
(none of your audio, and nothing is downloaded) and can be cancelled. It times
`htdemucs_6s` on each device this machine has, and the write speed of the
folder your songs are saved in.

Models that are not downloaded yet are not timed. Their speed is estimated from
the `htdemucs_6s` result and marked as an estimate. An already downloaded
`htdemucs_ft` is timed for real when that takes under about 40 seconds (on a
GPU, not on a CPU); Kim is always estimated. Every speed is for a 4-minute
song: Demucs works in 7.8 s segments, so a 12 s clip is mostly padding, and
its timing is scaled by the segment count. The benchmark then proposes a device and a model per
stem that fits about 3 minutes for a 4-minute song, and nothing changes until
you press **Apply recommendation**. The result is stored in `settings.json`
and is used for "Auto" only while it matches this machine's CPU name and core count, GPU name
and memory, torch version and device list; after a hardware change it is marked stale and
the page asks you to run it again.

## My models (bring your own)

Settings > Models > **Advanced: My models** adds a separation model you
found yourself. StemDeck ships none of these, downloads none on its own, and
checks no licence. The notice there says it plainly: the models come from third
parties, and the model you load, its licence and your right to use it are your
own responsibility. The licence a Hugging Face card declares is shown as the
card states it; StemDeck does not verify it.

**What can be added.** Mel-Band RoFormer and BS-RoFormer models only, for
44.1 kHz stereo. Custom Demucs models are not allowed: a Demucs `.th` file is a
full Python pickle, and loading one runs whatever code it holds.

**Two ways to add one.**

- *Option 1, a Hugging Face link* (`https://huggingface.co/<owner>/<repo>`, or
  a `tree`, `blob` or `resolve` address in it). StemDeck downloads the model
  file and its config file, pinned to the repository's commit at that moment.
  It reaches huggingface.co only, and works whether Online search and link
  import (Settings > Experimental) is on or off: that setting covers the
  yt-dlp features (search, playlists, importing a song from a link), not
  model downloads. A model that needs a Hugging Face account cannot be
  fetched: download it yourself and use Option 2.
- *Option 2, files from your computer*: the model file (`.safetensors`,
  `.ckpt`, `.pth` or `.pt`) **and** its config file (`.yaml`, `.yml` or
  `.json`). The config is required: it says how the model is built, and the
  weights alone cannot.

**Which config a link takes.** A `.yaml` or `.yml` always comes first: the
one named like the model file, else the only one, else the only `config.yaml`.
Only a repository with no `.yaml` at all is searched for a `.json`, and only
for one whose name says it is a config: `config.json`, the model file's own
name (`<model>.json`), or a name ending in `_config`, `-config` or `.config`
(`<model>_config.json` first). Two that fit equally are refused as
"ambiguous" rather than guessed. A `.json` whose name says nothing is never
fetched. For example, `https://huggingface.co/lumabeat/bs-roformer-sw` gives
`bs_roformer_sw.safetensors` and `bs_roformer_sw_config.json`.

**A JSON config** is one flat object (the layout that repository uses), read
with Python's own JSON reader: a repeated key, `NaN` or `Infinity` refuses it.
It is translated, key by key, into the YAML config's blocks, so every check
below is the same for both:

| JSON key | Becomes |
|---|---|
| `architecture` | `bs_roformer` or `mel_band_roformer`, and it must be the one the keys build; any other is "not supported" |
| `chunk_size`, `num_channels`, `sample_rate` | `audio.*` (a Mel-Band RoFormer also gets `model.sample_rate`) |
| `instruments`, `target_instrument` | `training.*` |
| `num_overlap`, `batch_size` | `inference.*` |
| `normalize` | must be `false`: StemDeck gives the model the mix as it is |
| `rotary_base` | must be 10000, the only RoPE base the RoFormer code has |
| `weights_dtype` | `float32`, `float16` or `bfloat16`; dropped, the file's header gives the real type |
| every other key | `model.*`, under the same whitelist; a key it does not know refuses the config |

For the BS-Roformer-SW model, the lumabeat JSON and the original
`BS-Roformer-SW.yaml` give the RoFormer class the same arguments
(`tests/test_user_model_format.py` checks it): equal wherever both name a
value, and where only one does (`flash_attn`, `dim_freqs_in`,
`use_torch_checkpoint` and `skip_connection` in the YAML, `zero_dc` in the
JSON) the value is the class's own default.

You tick the stems the model separates, and the box that says you have read its
licence and may use it. **Add model** stays off, with a line saying what is
still needed, until both are done.

**What is checked before it can be used.**

- Size: at most 2 GiB for the model file and 256 KiB for the config; at most 12
  models; at most 500 million parameters (a 2 GiB fp16 file could hold about a
  billion).
- Format, from the file's own bytes, not its name: safetensors (preferred), or
  a PyTorch checkpoint loaded with `weights_only=True`, whose keys must match
  the model exactly. Anything else, a legacy pickle included, is refused
  unopened. A safetensors file may hold float32, float16 or bfloat16 tensors;
  StemDeck's own reader turns each into float32 as it loads it. One kind of key
  may be absent: the rotary position tables (`...rotary_embed.freqs`), which
  are computed from the config and never trained. Some exports leave them out
  (lumabeat/bs-roformer-sw's float16 file has none of its 24), and StemDeck
  rebuilds them; the rebuilt tables are equal to the ones in the original
  checkpoint. A table marked as learned is never rebuilt: missing, it is a
  `key_mismatch`.
- The config is read as plain YAML (one inert tag, `!!python/tuple`, is read as
  a list; no other tag is ever built) or as JSON (translated as above), then
  every key is checked against a whitelist with ranges. An unknown key under
  `model:` is refused, never ignored.
- A declared stem must be one of the config's `training.instruments`.
- Linear attention (`linear_transformer_depth` above 0) is refused: the
  RoFormer code StemDeck uses cannot build it. A checkpoint trained without the
  attention gates that code always has is refused too (`gates_missing`), rather
  than loaded with parts missing.
- A test run: the model is built and run once on a 3 second generated clip, on
  the CPU, in a separate process with a time limit. The output must have the
  right shape and only finite numbers.

The test run proves that the model loads and runs. It cannot judge how well it
separates, and it cannot tell whether the config's STFT settings are the ones
the model was trained with: those leave no trace in the weights.

**How it is used.** A model you added shows in the stem lists as "{name}
(yours)", only for the stems you declared, and is never recommended or chosen
by "Auto". It runs as its own pass on the whole song, like Kim, and only the
stems it was chosen for are kept; Other is still what is left, so the stems
still add up to the song.

**When it fails at run time.** The song is separated again with `htdemucs_6s`
for that model's stems, on the same device, and the song records it
(`stem_model_fallbacks`). Fill stems never does this: a stem from another model
would not add up with the stems already made, so the fill fails instead, and a
song whose model was removed cannot be filled.

**Disk.** Adding from files briefly needs about twice the file's size (the
upload is received, then copied into place). The models live under the models
folder (see [Configuration](configuration.md#my-models)). On Windows the test
run has no memory cap of its own; the parameter limit is the guard there.

**Removing** a model deletes its files and sets every stem that used it back to
"Auto".

## All-In-One (automatic song sections)

- **Runtime**: `all-in-one-infer` 3.x, the cross-platform inference fork of
  the All-In-One music-structure model.
- **Checkpoint**: `harmonix-all`, downloaded from the upstream Hugging Face
  repository during desktop warmup or on first use elsewhere.
- **License**: MIT for both the original All-In-One project and the
  `all-in-one-infer` runtime.
- **Upstream**: https://github.com/mir-aidj/all-in-one and
  https://github.com/openmirlab/all-in-one-infer

StemDeck runs this model on CPU after separation and passes its existing stems.
The checkpoint is not bundled in StemDeck installers.

## Whisper (lyrics transcription)

- **Runtime**: `openai-whisper` (PyPI, MIT, `openai/whisper`), on the torch
  StemDeck already ships for Demucs.
- **Checkpoints**: `large-v3-turbo` (1.6 GB) on a GPU with room for it,
  `small` (0.5 GB) on a CPU or a smaller GPU. Overridable with
  `STEMDECK_WHISPER_MODEL_GPU` / `STEMDECK_WHISPER_MODEL_CPU`.
- **License**: MIT for both the code and the published weights: the
  repository's README says "Whisper's code and model weights are released
  under the MIT License". StemDeck fetches the files that package names. The
  `openai/whisper-small` card on Hugging Face says Apache-2.0 for its own
  copy in another format, which StemDeck does not use.
- **Upstream**: https://github.com/openai/whisper

Runs only when no lyrics were found for a job and the `transcribe_lyrics`
setting allows it (by default on a GPU only). Weights download on first use
into `<TORCH_HOME>/whisper`, or during desktop setup when transcription would
run, and are verified by Whisper's own SHA-256 check. Not bundled in StemDeck
installers.

## Beat This! (beat grid)

- **Model**: `final0`, the main model of the ISMIR 2024 paper "Beat This!
  Accurate Beat Tracking Without DBN Postprocessing" by Francesco Foscarin,
  Jan Schlüter and Gerhard Widmer (Institute of Computational Perception,
  JKU Linz), PyPI `beat-this`.
- **License**: MIT for the code and the published weights; its README says
  so, and notes that some of its training data is under stricter terms.
- **Upstream**: https://github.com/CPJKU/beat_this
- **Download**: 81,058,141 bytes from the authors' own file share, fetched
  the first time a song needs it into torch.hub's checkpoints folder.

## MIDI from a stem

- **Engine**: Spotify's Basic Pitch 0.4.0 (PyPI `basic-pitch`, released
  2024-08-16, `spotify/basic-pitch`), its ICASSP 2022 model as ONNX
  (`nmp.onnx`, 230 KB), run by the onnxruntime StemDeck already ships for the
  Lead + Backing split. CPU only.
- **Shipped in**: `app/_vendor/transcribe/`, with pretty-midi 0.2.11.post0,
  mir-eval 0.8.2, mido 1.3.3 and importlib-resources 7.1.0, each unpacked
  unchanged from its PyPI wheel and checked against the wheel's sha256 and
  RECORD. Vendored rather than declared in `pyproject.toml`: the PyPI
  package pulls TensorFlow, and a new dependency would change `uv.lock` and
  stop the desktop's in-app update. The folder's `README.md` has the versions,
  hashes and how to update.
- **License**: Apache-2.0 for Basic Pitch's code and its published model
  weights (its `LICENSE` and `NOTICE` ship beside it); MIT for pretty-midi,
  mir-eval and mido; Apache-2.0 for importlib-resources.
- **Upstream**: https://github.com/spotify/basic-pitch

**Training data: not settled.** The weights are published under Apache-2.0,
but Basic Pitch's own dataset loaders (`basic_pitch/data/datasets/`) name the
sets it was trained on: GuitarSet, iKala, MAESTRO, MedleyDB-Pitch and Slakh.
Some of those are distributed for non-commercial use only (MAESTRO and
MedleyDB under CC BY-NC-SA, iKala for non-commercial research, going by their
publishers; not verified for this note). Whether a non-commercial dataset
licence reaches a model trained on it is a legal question with no settled
answer, and Spotify publishes the weights without such a restriction.
StemDeck is free and never sold, which keeps this out of the commercial case
those terms are about; anyone redistributing StemDeck commercially should
check it for themselves.

What it does: the notes of a finished song's stem, on request (the lane's
MIDI chip in the studio, `POST /api/jobs/{id}/midi`), as a standard MIDI file:
every stem but the drums, which it cannot hear. Each stem has its engine
(`transcribe_<stem>_engine`); Basic Pitch is the default for the vocals and the
guitar, and a choice for the bass, piano and other. Each run is a fresh worker
process with no network access, with the pitch range set per stem (piano and
other 27.5 to 4200 Hz, bass 30 to 400 Hz, guitar 60 to 1600 Hz, vocals 65 to
1100 Hz, one note at a time) and one of three detail presets
(`transcribe_detail`). Measured on the CPU of the
development machine: a 6 minute song took 6 to 12 s per stem and about 0.5 GB
of memory, a 30 s excerpt about 6 s, most of it starting the process. Not
available on Intel macOS, whose runtime has no onnxruntime.

Basic Pitch is one model for every instrument. It hears overtones as quiet
extra notes and a held note can come out as several; the file is a starting
point to edit, not a score.

### Second piano engine: ByteDance Piano Transcription (piano_hr)

- **Engine**: ByteDance's high-resolution piano transcription (Kong et al.
  2021, "High-resolution Piano Transcription with Pedals by Regressing Onset
  and Offset Times"), PyPI `piano-transcription-inference` 0.0.6 with
  `torchlibrosa` 0.1.0, run on the torch StemDeck already ships: on the GPU
  when the separation device setting resolves to CUDA and 2 GB of it is free,
  else on the CPU. MPS is not used: it was never measured on a Mac.
- **Shipped in**: `app/_vendor/piano_hr/`, each sdist checked against the
  sha256 PyPI publishes. The class that downloads its own checkpoint with
  `wget` is left out, and the unused matplotlib import and audioread loader
  are patched away; the folder's `README.md` and its patch say exactly what
  changed. No change to `pyproject.toml` or `uv.lock`.
- **Weights**: `CRNN_note_F1=0.9677_pedal_F1=0.9186.pth`, 171,966,578 bytes,
  by Qiuqiang Kong, on Zenodo (record 4034264, doi:10.5281/zenodo.4034264).
  Not bundled: the first piano run with this engine downloads it into
  `<models dir>/piano_hr/`, in a process of its own (the transcription worker
  has no network), with the run's progress and its Cancel. The address, size
  and SHA-256 are pinned in `app/core/config.py`; a file that does not match
  is never used and is downloaded again. Loaded with `weights_only`.
- **License**: MIT for both packages' code (their texts ship beside them);
  CC BY 4.0 for the weights, credited in Settings > Models and in the
  third-party notices.
- **Upstream**: https://github.com/qiuqiangkong/piano_transcription_inference

**Training data**: MAESTRO, which its publisher distributes under CC BY-NC-SA
4.0; the weights are published under CC BY 4.0. The same unsettled question
as Basic Pitch's above, with the same answer for a free StemDeck.

One of the Piano lane's engines in Settings > Transcription
(`transcribe_piano_engine`: `ymt3`, the default, `basic_pitch` or `piano_hr`).
It knows only the piano's 88 keys, so no other lane offers it. Measured with
`scripts/midi_bench.py` (onset F1 at 50 ms, then with offsets too) on the
held-out items (BabySlakh tracks 11 to 20, MAESTRO v3 test pieces, never tuned
on), wav, Detail Balanced:

| Held out | Basic Pitch | ByteDance Piano Transcription |
|---|---|---|
| MAESTRO, the recording | 0.813, 0.236 | 0.972, 0.877 |
| MAESTRO, separated by htdemucs_6s | 0.748, 0.215 | 0.927, 0.810 |
| BabySlakh, the piano stem | 0.868, 0.415 | 0.901, 0.770 |
| BabySlakh, piano separated from the mix | 0.394, 0.121 | 0.350, 0.145 |

Its thresholds were tuned on the BabySlakh tuning tracks only
(`MIDI_PIANO_HR_PRESETS` in `app/core/config.py` has the sweep and the held
out check). On real piano, solo or clearly audible, it is far better at both
when notes start and when they end. On piano separated from a busy pop mix it
writes the other instruments' bleed as notes (precision 0.38 against 0.43),
so it is not the default; YourMT3+ (below) is, which measured better there.

No automatic choice: `scripts/midi_bench.py compare` tested four signals a run
could measure (the piano stem's share of the separated stems, the ratio and
the agreement of the two engines' notes, and the model's own onset
confidence), each rule fitted on the tuning split and then applied unchanged
to held out. With the shipped thresholds none beat simply taking ByteDance
Piano Transcription on the tuning split: the best, its own confidence, picked
the winner on 21 of the 28 tuning units where the engines differ, against 22
for always ByteDance Piano Transcription, though it held up on held out (64 of
70, mean onset F1 0.788 against 0.771 and 0.697). A rule that does no better
than a constant where it was fitted is not one to ship
(`results/compare-engines-tuned.md`).

Speed, through the real worker (its start, the model's load, the run and the
file), measured 2026-11-26 with `score --worker`: on an RTX 3080 with torch
2.6.0+cu124, 3.8 s per minute of audio on the 3 to 4 minute BabySlakh songs:
about 9 s a song to start the process and load the model, then 1.4 s a minute
for the model itself; on a 24-thread CPU with torch 2.6.0, 36.9 s per minute (nine songs,
38 minutes of audio). Basic Pitch takes 1 to 2 s a minute on the CPU.

### Third engine: YourMT3+ (ymt3)

- **Engine**: YourMT3+ (Chang, Benetos, Kirchhoff and Dixon 2024,
  "YourMT3+: Multi-instrument Music Transcription with Enhanced Transformer
  Architectures and Cross-dataset Stem Augmentation"), the YPTF.MoE+Multi
  variant trained without pitch-shift augmentation. It hears every
  instrument at once and names each note's instrument, so a stem's file keeps
  only the notes of the stem's own instrument class (`MIDI_YMT3_CLASSES` in
  `app/core/config.py`): what bleeds in from the other stems is left out. The
  drums' file is General MIDI percussion on channel 10. Run on the torch
  StemDeck already ships: on the GPU (8 segments of 2 s at a time) when the
  separation device setting resolves to CUDA and 3.5 GB of it is free, else
  on the CPU. A run that fails on the GPU is run again, whole, on the CPU.
  MPS is not used: it was never measured on a Mac.
- **Shipped in**: `app/_vendor/ymt3/`: the inference code of the Hugging Face
  Space `mimbres/YourMT3` at a pinned revision, each file checked against its
  git blob id there, two of them patched to take out training code, and
  stand-ins for the parts of `transformers` and `pytorch_lightning` it imports
  (classes copied unchanged from transformers 4.45.1, and small rewrites). The
  folder's `README.md`, manifest and patch say exactly what is there and
  what changed. No change to `pyproject.toml` or `uv.lock`.
- **Weights**: StemDeck hosts no files. The first run with this engine
  downloads the checkpoint the authors published (`last.ckpt`, 561,544,628
  bytes, with the optimizer's state) from huggingface.co/mimbres/YourMT3 at
  the pinned revision `e45ebd70398682d54b7bb1901a5216e18f3b1824`, checks its
  size and SHA-256, then makes it into a weights-only safetensors file of
  188,412,704 bytes on this computer (`app/pipeline/ymt3_convert.py`, the
  run's "prepare" phase, about 5 s), checks that file against its own pinned
  SHA-256, and deletes the checkpoint. The conversion reads the checkpoint
  with torch's weights-only loader, its few pickled objects (the training
  task's tokenizer) given an inert stand-in, so nothing in it runs; the worker
  reads only the safetensors file, without pickle.
  `scripts/ymt3_weights.py` is the same conversion by hand, to reproduce the
  pinned hash.
- **License**: Apache-2.0 for the weights (the model card) and in every
  source file's header and the Space's card; the GitHub repository states
  GPL-3.0. StemDeck (AGPL-3.0) can take either; both are in the third-party
  notices.
- **Upstream**: https://github.com/mimbres/YourMT3

**Training data**: the authors' `all_cross_v7` preset: Slakh2100 (train),
MusicNet, MIR-ST500, ENST-Drums, GuitarSet, E-GMD, URMP, MAESTRO,
IDMT-SMT-Bass and CMedia. Several are distributed for non-commercial use;
the same unsettled question as Basic Pitch's above, with the same answer for
a free StemDeck.

Chosen per lane in Settings > Transcription. It is the default for the
drums, bass, piano and other lanes, the measured winner among the engines
that need no weights the person brings (data/midi-bench/results/
engines-per-stem.md; `MIDI_DEFAULT_ENGINES` in `app/core/config.py` has the
numbers and the reasons); Basic Pitch stays the default for the vocals and
the guitar. Onset F1 at 50 ms on held-out separated stems, through the real
worker (`scripts/midi_bench.py --engine ymt3 eng`):

| Held out | Stem | YourMT3+ | Basic Pitch |
|---|---|---|---|
| Slakh2100 test, separated by htdemucs_6s (48 to 50 songs, 90 s each) | other | **0.442** | 0.145 |
| | piano | **0.509** | 0.425 |
| | bass (octave-aligned) | **0.551** | 0.521 |
| | guitar | **0.481** | 0.330 |
| | drums (hits, five classes) | 0.699 | cannot |
| MDB Drums, separated (23 songs) | drums | 0.704 | cannot |
| Guitar-TECHS, amp and microphone (12) | guitar | 0.550 | **0.684** |
| Guitar-TECHS, direct input (12) | guitar | **0.694** | 0.664 |
| vocadito, separated (40, annotator A1) | vocals | 0.481 | **0.555** |

Every number matches the engine comparison's own run of the same inputs
(data/midi-bench/results/engines-per-stem.md) to within 0.007 on the mean;
the file's ticks and the merging of a repeated note move single songs a
little. The vocals row is YourMT3+ run with the worker's own functions in
the benchmark's process: it is below Basic Pitch on annotator A1 and with
offsets (0.249 against 0.359), above it only on annotator A2 (0.585 against
0.545), so it is not offered for the vocals. Slakh is in-domain for
YourMT3+ (its training set is Slakh's train split, rendered with the same
patches), so those rows are an upper bound; the real recordings (MDB,
Guitar-TECHS) are the ones to weigh.

Speed, through the real worker (its start, the model's load, the run and the
file): measured 2026-11-26 with nothing else running, on 90 s
separated Slakh stems: on an RTX 3080 with torch 2.6.0+cu124, 15.6 s per
minute of audio on drums, 16.2 on bass and 26.4 on a dense piano, about 12 s
of each run being the process's start and the model's load; on a 24-thread
CPU with torch 2.6.0, 52.8 s per minute on bass and 113.6 on a dense piano.
The model decodes token by token, so a dense stem costs more. Settings and
the lane say 20 s a minute on a GPU and 90 on a CPU before the first run.
At batch 8 torch reserved 1.6 to 3.0 GB of GPU memory (a run needs 3.5 GB
free to start there). On the CPU segments run one at a time: batching was no
faster there and one at a time keeps the progress coming every few seconds.
The GPU's notes and the CPU's can differ a little (matrix products at
different precision feeding an autoregressive decoder): on one dense piano
the CPU file scored 0.428 against the GPU's 0.357.

### Fourth engine: MuScriptor (muscriptor), weights the person brings

- **Engine**: MuScriptor (Rouard, Krause, Roebel, Simon-Gabriel and
  Defossez 2026, "MuScriptor: An Open Model for Multi-Instrument Music
  Transcription", arXiv 2607.08168), by Kyutai and Mirelo. A decoder-only
  transformer that writes MT3-style tokens for each 5 s of audio, naming each
  note's instrument group, with drum tokens.
- **Code**: MIT. Version 0.4.0, commit
  `2d8f3289cd65b743fb2aee9ce78131214a744ca4`, vendored in
  `app/_vendor/muscriptor` (its README says what is there and why); one file
  patched so that nothing in it can download.
- **Weights**: CC BY-NC 4.0 (non-commercial), gated on Hugging Face,
  provided primarily for research. **Not shipped and never downloaded by
  StemDeck.** The person accepts the terms on huggingface.co/MuScriptor,
  downloads `muscriptor-small` (412 MB), `-medium` (1.23 GB) or `-large`
  (5.47 GB), and chooses the folder in Settings, Models, accepting the terms
  there too. The size is read from `config.json`; `model.safetensors` is read
  with StemDeck's own safetensors reader (the `safetensors` package is not in
  uv.lock), mapped from the file rather than read into memory, so the large
  model's weights are held once.
- **Stems**: all six. Its vocabulary has drum tokens and a voice group. As for
  YourMT3+, a stem's file keeps only the notes of its own class
  (`config.MIDI_MUSCRIPTOR_CLASSES`); the vocals keep the voice group and the
  two singing programs. Never a default.
- **Beat tracking**: MuScriptor uses beat_this for the file's tempo (StemDeck
  takes it from the song's grid for every engine) and to measure how late its
  onsets are (up to about 25 ms). The lag is measured against the song's own
  beats, tracked with the same beat_this checkpoint ("final0") on the whole
  mix; beat_this is never run again and its checkpoint never fetched. A song
  whose grid came from the librosa fallback, or has none, gets no correction,
  which leaves every note up to about 25 ms late, as MuScriptor's own
  "best-effort" mode does when it finds no tempo.
- **Not measured here**: its accuracy on separated stems, its speed, and the
  GPU memory it needs (the free-memory floors in `config.py` are worked out
  from the model's size). The weights were not available when it was added.


## UVR-MDX-NET Karaoke 2 (on-demand lead/backing vocal split, #275)

- **File**: `UVR_MDXNET_KARA_2.onnx`
- **Distributed via**: `audio-separator` (PyPI, MIT,
  `nomadkaraoke/python-audio-separator`), which bundles/downloads models
  trained as part of the Ultimate Vocal Remover (UVR) project by Anjok07.
- **License**: MIT + attribution, per the `audio-separator` README:
  > "If you choose to integrate this project into some other project using
  > the default model or any other model trained as part of the UVR project,
  > please honor the MIT license by providing credit to UVR and its
  > developers."
- **Trained by**: UVR's core developers, Anjok07 and aufr33. UVR's README
  says they "trained all of the models provided in this package" (except the
  Demucs 4-stem models); no single trainer of Karaoke 2 is named.
- **Credit**: Ultimate Vocal Remover (Anjok07, aufr33) -- https://github.com/Anjok07/ultimatevocalremovergui

This is the shipped default (`VOCAL_SPLIT_MODEL` in `app/core/config.py`,
overridable via `STEMDECK_KARAOKE_MODEL`).

### Rejected alternative: mel_band_roformer_karaoke (aufr33/viperx)

`audio-separator`'s community-trained roformer checkpoint
(`mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt`) has meaningfully
better reported SDR than the MDX-Net Karaoke 2 model above, and was the
originally preferred choice while scoping this feature. It was rejected after
directly verifying:

- No LICENSE file was ever published for this checkpoint, nor a stated
  license anywhere in its distribution.
- It was originally released through UVR's Boosty supporter-paywall page, not
  as a public open release.
- The public Hugging Face mirror (`jarredou/aufr33-viperx-karaoke-melroformer-model`)
  now returns 401 (gated/removed) -- confirmed directly, not secondhand.

Kimberley Jensen's Mel-Band RoFormer vocals model was checked at the same
time and was found to have no LICENSE file in its repository, and it still has
none (checked again 2026-11-26). Its Hugging Face model card does declare MIT
at the pinned revision, so it is offered for vocals; see
"Mel-Band RoFormer vocals (kim_mel_roformer)" above for the pinned revision and
hash that make that declaration safe to rely on.

Since StemDeck is free/non-commercial, the practical risk of using an
unlicensed-but-freely-shared community checkpoint is low -- but a
Boosty-paywall origin is a step past "unlicensed," suggesting the author did
not intend it for free redistribution at all, and its already-dead HF mirror
makes it an unreliable thing to depend on regardless of the licensing
question. `STEMDECK_KARAOKE_MODEL` remains available as an env override for a
deployment that wants to accept that risk itself.
