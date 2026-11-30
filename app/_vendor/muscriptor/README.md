# Vendored MuScriptor (muscriptor)

The fourth MIDI engine (app/pipeline/muscriptor.py): MuScriptor, Rouard,
Krause, Roebel, Simon-Gabriel and Defossez 2026, "MuScriptor: An Open Model
for Multi-Instrument Music Transcription" (arXiv 2607.08168), by Kyutai and
Mirelo. Only the worker process (app/pipeline/midi_worker.py, with
`--engine muscriptor`) puts these folders on `sys.path`; the server process
never imports anything in them.

## Why it is vendored

MuScriptor is published as a package (`muscriptor` 0.4.0 on PyPI) whose
dependencies include `safetensors`, `huggingface_hub`, `beat_this` and the
packages of its web server and sheet-music export. Installing it would change
uv.lock, which sends every existing desktop install to a full reinstall (the
desktop-update-gate skill), and would bring a downloader StemDeck must never
use: the weights are the person's own download. Its inference needs only
torch, einops, numpy, packaging, mido and soundfile, all already in uv.lock
or vendored beside Basic Pitch. So the inference code is here, with a
stand-in for the one function it imports from `safetensors`. No change to
pyproject.toml or uv.lock.

## What is here

| Path | What | Licence |
|---|---|---|
| `src/muscriptor/` | 21 files of the package, one of them patched | MIT |
| `shim/safetensors/` | `safetensors.torch.load_file`, written for StemDeck | (StemDeck's) |
| `patches/muscriptor-2d8f328.patch` | the whole of what changed in `src/` | |
| `LICENSE` | the package's MIT licence, byte for byte | |

Source: https://github.com/muscriptor/muscriptor at commit
`2d8f3289cd65b743fb2aee9ce78131214a744ca4` (version 0.4.0). Every file's git
blob id at that commit is in `manifest.json`, with its SHA-256 there and here.
`manifest.json`'s `id` is the first 16 hex characters of the SHA-256 of every
shipped file's path and SHA-256 (one `path:sha256` line each, sorted by path);
every `midi.json` a MuScriptor run writes records it as `vendor_id`.

## What was changed

`patches/muscriptor-2d8f328.patch` is the whole of what changed, and nothing
else was:

- `src/muscriptor/utils/download.py`: rewritten to resolve local files only.
  MuScriptor's own version fetched `hf://` locations with `huggingface_hub`
  and `http(s)://` locations with `urllib` into `~/.cache/muscriptor/`. Here
  every remote location raises `ModelDownloadError`, a missing local file
  raises `FileNotFoundError`, and `download_companion` (which fetched
  `config.json` from the Hub) always returns None. This is the only network
  path the vendored files had: `transcription_model.py` resolves a size
  keyword to an `hf://` location and `utils/beats.py` names the beat_this
  checkpoint as one, and both now reach this refusal, never a download.

The safetensors stand-in reads the file with app/core/tensor_file.py: the
header is checked strictly (offsets in bounds, contiguous, no overlap, no name
twice, known dtypes, a bounded header) before any tensor is made, and the
tensors are views of a read-only map of the file: file cache, not this
process's memory, and not charged against the commit limit (a copy-on-write
map would charge the whole 5.47 GB at once, and fail on a capped page file),
so the large model is this process's only once, in the model it is loaded
into. Its `device` argument is not used: the tensors stay on the CPU,
and MuScriptor's own `load_state_dict` copies each into the model on its
device, so the weights are never held twice in GPU memory.

Left out of the package entirely: the command line (`main.py`,
`__main__.py`), the web server (`server.py`) and its `web/` interface, the
sheet-music export (`utils/sheets.py`, which runs MuseScore), the audio
renderer and its soundfont downloads (`utils/auralization.py`,
`soundfonts.py`), and the tests. StemDeck writes the MIDI file itself
(app/pipeline/midi_file.py), with the song's tempo.

`detect_grid` in `utils/beats.py` (beat_this) is vendored but never called:
StemDeck measures MuScriptor's onset lag against the song's own beats, which
it tracked with the same beat_this checkpoint ("final0") on the whole mix
(app/pipeline/muscriptor.py says why). In the worker `beat_this`,
`huggingface_hub` and `requests` are blocked from importing at all.

`tests/test_muscriptor_vendor.py` checks every file against `manifest.json`,
fails on anything changed, missing or added, checks each unpatched file's git
blob id against the commit's, and takes the patch out of the patched file
again to check it gives back the commit's bytes. `.gitattributes` marks this
folder `-text`, so git never rewrites a line ending in it.

## The weights

Not here, and never fetched. They are CC BY-NC 4.0 (non-commercial), gated on
Hugging Face, and provided primarily for research by Kyutai and Mirelo. The
person accepts the terms at huggingface.co/MuScriptor, downloads one of
`muscriptor-small` (412 MB), `muscriptor-medium` (1.23 GB) or
`muscriptor-large` (5.47 GB), a folder with `model.safetensors` and
`config.json`, and points StemDeck at it in Settings, Models, after accepting
the terms there too. The size is read from `config.json`; a file that is none
of the three published architectures is refused (app/core/muscriptor_weights.py).
StemDeck reads the files where they are and never copies them.

## How to update

1. Pick the new commit of github.com/muscriptor/muscriptor. Check the licence.
2. Copy the files listed in `manifest.json` (and any new one the inference
   now imports) from that commit's git blobs (LF line endings, not a Windows
   checkout's) into `src/`, apply the patch again (rewrite it if the file
   moved), and check that no other file gained a network path.
3. Rewrite `manifest.json` (every file's blob id and both hashes, the patch's
   hash, the shim's hashes, the new `id`) and this README.
4. Run `uv run pytest tests/test_muscriptor_vendor.py tests/test_muscriptor_engine.py`.
