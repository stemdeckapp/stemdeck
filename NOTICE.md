# Notice

StemDeck is free software under the GNU Affero General Public License, version 3 only
(AGPL-3.0-only). The full text is in [LICENSE](LICENSE), and the source code is at
<https://github.com/stemdeckapp/stemdeck>.

This file lists the outside data, services and models StemDeck uses. The software packed into
each download has its own list: `THIRD_PARTY_NOTICES.txt` and the `licenses/` folder there.

"See their terms" means StemDeck's own files do not establish a license for that source. Read the
linked page before you reuse its data.

## Song details and lyrics

| Source | Used for | License or terms |
|---|---|---|
| [AcoustID](https://acoustid.org) | Naming a song from its audio fingerprint, only with an AcoustID key set | Fingerprint database CC BY-SA 3.0, links to MusicBrainz CC0: [their license page](https://acoustid.org/license) |
| [MusicBrainz](https://musicbrainz.org) | Song, artist, album and work names | Core data CC0, supplementary data CC BY-NC-SA 3.0: [their license page](https://musicbrainz.org/doc/About/Data_License) |
| [Wikidata](https://www.wikidata.org) | Members, albums and links in the artist box | CC0: [their license page](https://www.wikidata.org/wiki/Wikidata:Licensing) |
| [Wikipedia](https://www.wikipedia.org) | The history and synopsis text in the artist box, shortened from the article | CC BY-SA: [their terms](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use) |
| [Wikimedia Commons](https://commons.wikimedia.org) | The pictures in the artist box | Each picture has its own license, on its own page. The app links to that page |
| [Discogs](https://www.discogs.com) | Artist profiles, only with a Discogs token set | See [their terms](https://support.discogs.com/hc/en-us/articles/360009334593-API-Terms-of-Use) |
| [LRCLIB](https://lrclib.net) | Lyrics | No license found for the lyrics (not verified). The words belong to their writers and publishers |

The artist box credits Wikipedia, Wikidata, Wikimedia Commons and Discogs beside what they supplied.

## Search, links and fonts

| Source | Used for | License or terms |
|---|---|---|
| YouTube, SoundCloud and other sites, through [yt-dlp](https://github.com/yt-dlp/yt-dlp) | Online search and importing from a link, off until you turn them on, and the thumbnails | See the terms of each site. yt-dlp itself is under the Unlicense |
| [Google Fonts](https://fonts.google.com) | Inter, JetBrains Mono and Space Grotesk, loaded from Google | See each font's page (not verified) |
| [GitHub](https://github.com) | Checking for a new StemDeck version | See [their terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) |

## Models

Basic Pitch ships with StemDeck. The others are downloaded when needed, or you supply them
yourself. [docs/models.md](docs/models.md) has the details and any open questions about each.

| Model | Author | License of the weights |
|---|---|---|
| [HT Demucs](https://github.com/facebookresearch/demucs) (6 stems, fine-tuned) | Meta AI | MIT |
| [Mel-Band RoFormer (Kim)](https://huggingface.co/KimberleyJSN/melbandroformer) | Kimberley Jensen | MIT, as its model card declares |
| [UVR-MDX-NET Karaoke 2](https://github.com/Anjok07/ultimatevocalremovergui) | Ultimate Vocal Remover | MIT, with credit to UVR |
| [Stem Fission](https://huggingface.co/facebook/stem-fission) (v1-Small, v1-Large) | Meta | MIT, as its model card says. The audio encoder weights are derived from PupuM2D and also covered by its MIT license |
| [DeFormer](https://huggingface.co/facebook/DeFormer), you supply the weights | Meta AI | CC BY-NC 4.0, non-commercial |
| [All-In-One](https://github.com/mir-aidj/all-in-one) (song sections) | mir-aidj | MIT for the project. The weights are not stated separately (not verified) |
| [Beat This!](https://github.com/CPJKU/beat_this) | Foscarin, Schlüter and Widmer (JKU Linz) | MIT |
| [Whisper](https://github.com/openai/whisper) (lyrics transcription) | OpenAI | MIT |
| [Basic Pitch](https://github.com/spotify/basic-pitch) | Spotify | Apache-2.0 |
| [Piano Transcription](https://zenodo.org/records/4034264) | Qiuqiang Kong (ByteDance) | CC BY 4.0 |
| [YourMT3+](https://huggingface.co/mimbres/YourMT3) | Sungkyun Chang | Apache-2.0 |
| [MuScriptor](https://huggingface.co/MuScriptor), you supply the weights | Kyutai and Mirelo | CC BY-NC 4.0, non-commercial |
