---
tool: read
name: media
title: Images, SVG, audio and video
when: before reading an image, SVG, audio or video file, asking a question about an image, or transcribing speech
upstream: pi-coding-agent@19.9.0 src/tools/read.ts, src/utils/video.ts, src/utils/audio.ts, src/utils/audio-preview.ts, src/utils/media-transcript.ts, src/utils/image-question.ts, src/tools/settings.ts, omp://tools/read.md § Images, § Video, § Transcripts
---
# Images, SVG, audio and video

- Raster images read directly (no selector): an image-capable model sees the picture; a text-only model gets MIME, size, dimensions and a hint to ask a question instead. HEIC/AVIF/HEIF (decoded via ffmpeg 8.1 or newer) and BMP/TIFF (transcoded to PNG) decode as images rather than failing as binary. Images over 20 MiB are refused.
- `image.png?q=<question>` asks a vision model and returns its answer as text (timeout via `images.questionTimeoutMs`, default 300 s; `0` disables) — works for raster images, `file.svg:img`, `attachment://<N>`, `local://` images and PDF page images. Not for text, audio or video.
- `.svg` and `.svgz` read as text by default; `:img` rasterizes local `.svg`/`.svgz` files only, `:raw` keeps the original text. `:img` on PNG/JPEG or non-file-backed URLs is an error.
- Audio (`.mp3 .wav .m4a .ogg .opus .flac .aac .aiff .aif .wma`) and video (`.mp4 .mov .mkv .webm .m4v .avi .wmv`) need ffmpeg/ffprobe. A bare read sends the recording itself to a model that takes it; otherwise audio gives metadata only, and video gives metadata plus, for image-capable models, a preview grid of 6 frames without sound.
- `:<start>-<end>` reads that part of a recording (`:90-150`, `:1:30-2:30`, `:90s-2m`; a bare number is seconds, both ends are required). Use it for long files: one audio read covers at most 20 minutes, and a video over the provider's request size comes back as a preview grid with a note to read a clip.
- Video frames: `:412` / `:f412` is one frame by index; `:90s`, `:01:23`, `:1h5m42s`, `:1.5` a frame at a timestamp.
- `:transcript`, or `:<start>-<end>:transcript` for a part (`talk.mp3:10:00-12:00:transcript`), returns the speech of an audio file or a video's soundtrack as `[mm:ss.s] text` lines, timed from the start of the file, at most 20 minutes per read. Each read is one request to your model if it takes audio, else to the first model that does among those configured for the `vision` role, then `default` (`modelRoles`, `retry.fallbackChains`); with none it fails. `images.questionTimeoutMs` applies. A silent recording is reported without a request. Follow the closing note when the transcript stops at the model's output limit.
