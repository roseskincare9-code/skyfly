# AI video editing and the content-to-campaign workflow: findings and proposal (for approval)

6 December 2026. Investigation only: **no Skyfly code was changed**. The rendering tests below ran in this session's sandbox on synthetic footage, not on production and not with any customer video.

## 1. What exists today (checked in the code at `e68ae93`)

| # | Capability | Today | Evidence |
|---|---|---|---|
| 1 | Accept uploaded videos | **Yes** | Creative Library: MP4 / MOV / WebM up to 40 MB, stored per business in `ad_creatives` (PostgreSQL). It plays on iPhone (byte ranges, verified live M1–M4). Other businesses get 404 |
| 2 | Inspect and understand video content | **No** | `reviewCreative` sends only *images* to the AI. For a video it tells the model "You cannot see the file itself (only its name and notes)", and the AI answers with a checklist |
| 3 | Extract or analyse scenes | **No** | No ffmpeg or other video library in the app (`package.json`: only `sharp` for images) |
| 4 | Identify the strongest moments | **No** | — |
| 5 | Trim and rearrange footage | **No** | — |
| 6 | Combine clips | **No** | — |
| 7 | Captions and subtitles | **No** (text only) | Cloudy's creative briefs and Claudia's strategy write *scripts, scenes, voiceover and caption text*. Nothing turns them into video |
| 8 | Text overlays, headlines, CTAs | **No** (text only) | Same |
| 9 | Background music and voiceovers | **No** | — |
| 10 | Branding, logos, product images on video | **No** | Logos can be uploaded (`kind = 'logo'`) but are not used in any rendering |
| 11 | Aspect ratios and formats | **No** | — |
| 12 | Export finished MP4 | **No** | — |
| 13 | Save edited videos to the Media Library | **No** | Nothing produces them |
| 14 | Multiple ad variations | **Text only** | Briefs and plans propose several ads, but as copy, not as videos |

**Media Buyer side:**
- The campaign plan writer and builder use **images only**: PNG or JPG from the library, uploaded to Meta as `adimages`. There is **no video ad support**: no `advideos` upload, no `video_data` creative.
- Library items have **no approval status**, so the Media Buyer cannot tell approved from unapproved creatives.
- Performance is reported per Meta ad (analysis "winning / weak ads", Buyer quality per ad), but it is **not linked back to the library creative** used in the ad.
- Isolation is sound: every library query is scoped to the business, verified live and in the CI isolation sweep.

**Answer:** Cloudy cannot edit video today. It can store and play the business's videos, write scripts and briefs, and review *images*. Nothing in the code renders, cuts or understands video.

## 2. Feasibility test: FFmpeg rendering (sandbox, synthetic footage)

Inputs: two synthetic 1080×1920 phone-style clips with sound (12 s and 10 s), a logo PNG and a music track.

**Pipeline, one FFmpeg command per variation:**
1. scene detection (it found the cut at exactly 6.0 s);
2. a contact sheet of keyframes, which is what an AI vision model would look at;
3. trim the best 5 s of each clip and join them;
4. burned-in captions from a subtitle file;
5. a headline box, and a call to action from second 6;
6. the logo overlay;
7. music mixed under the original sound at 25 %;
8. export as H.264 / AAC MP4, yuv420p, "faststart" (the format Meta accepts).

| Output | Size | Render time (this machine) | Peak memory |
|---|---|---|---|
| 9:16 1080×1920, 10 s | 5.7 MB | 3.4 s (all cores) / 3.8 s (1 thread) | 508 MB (all cores) / **341 MB (1 thread)** |
| 4:5 1080×1350, 10 s | 4.8 MB | 2.7 s | — |
| 1:1 1080×1080, 10 s | 3.9 MB | 2.5 s | — |
| 9:16 720×1280, 10 s | 1.9 MB | 3.2 s (1 thread) | **256 MB (1 thread)** |

**Result:** every editing step in the list (trim, rearrange, combine, captions, overlays, logo, music, formats, MP4) is achievable with **free, open-source FFmpeg**. No paid service is needed for the editing itself.

**Lessons:**
- **Layout needs per-format templates.** In 9:16 the logo overlapped the headline. The call to action sat in the bottom area where Reels and Stories draw their own buttons; Meta's safe zones keep roughly the top 14 % and bottom 35 % clear of text.
- **Memory is the real constraint.** Production runs on Render's **free** web plan (512 MB, 0.1 CPU, sleeps after 15 minutes idle).
  - A 1080p render (341 MB) alongside the web app (around 150 MB) could exhaust memory and restart the site.
  - A render started just before the service sleeps would be lost.
  - Rendering must not run inside the free web service.

## 3. What is missing, and how to build it safely and cheaply

| Need | Recommended (free / existing) | Paid alternative (needs your approval) |
|---|---|---|
| FFmpeg on Render | `ffmpeg-static` npm package (a bundled static FFmpeg with x264, libass, freetype), or Render's Docker runtime with the system FFmpeg. Bundle an open-licence font (e.g. Inter) | — |
| Where rendering runs | A separate **Render Background Worker** in the same Render account, reading a render queue in the existing PostgreSQL. The web service stays responsive. One render at a time, single-threaded, 1080p ≈ 340 MB | Larger worker (Standard, 2 GB) only if volume grows |
| Video understanding | **Local first:** scene detection, silence and loudness detection, motion and brightness scores (FFmpeg), plus a few keyframes. **Then** an optional AI look at 6–10 small keyframes per video through the **existing OpenAI key** (the same provider and key already used for image review; only stills, never the full video) | A video-native model (e.g. Gemini): a new provider, so it needs approval; not required |
| Captions | From the **script** Cloudy writes (free), or from the speech in the video | Speech-to-text via the existing OpenAI key (roughly a fraction of a US cent per minute; please confirm current pricing), or local whisper.cpp (free, but slow on a small CPU) |
| Voiceover | Optional | OpenAI text-to-speech on the existing key (cents per video), or local Piper TTS (free, decent English, no Nigerian accent). Or the owner records their own voice (free; often converts best) |
| Music | The business's own uploaded tracks, plus a small built-in set of CC0 (no-attribution) tracks | No paid music API |
| Logos and product images | Already in the library (`logo`, `image`); composited by FFmpeg | — |
| Video ads in Meta | Extend the builder: upload to `act_…/advideos`, wait for Meta's processing, create `video_data` creatives (with a thumbnail), still everything PAUSED. **Verifiable only once Meta is connected** (same blocker as today) | — |
| Approval of creatives | A status on library items (draft → approved / rejected) with owner preview; only *approved* creatives are offered to the plan writer and builder | — |
| Creative ↔ campaign ↔ performance | Record which library creative each built ad uses (the builder already names Meta images after the library ID); join Meta ad insights and Buyer quality per ad back to the creative | — |
| Generative video (AI-made footage) | **Not recommended**: expensive, and not needed to edit real product footage | Runway, Veo and similar: per-second pricing; only with explicit approval |

**Privacy:**
- Raw videos and rendered videos stay inside Skyfly's own Render services and database.
- Nothing is sent to an outside service except:
  - (optionally) a few still frames, and the audio for transcription, to the AI provider Skyfly already uses;
  - the final approved videos, to the business's own Meta ad account at build time.
- Each external step is a visible setting, off by default.
- Business isolation is the same pattern as today: every row and file is keyed by `business_id`, the worker re-checks it, and other businesses get 404. The isolation sweep would cover the new routes.

## 4. Proposed workflow and architecture

```
Owner uploads raw video (Creative Library, existing)
  → Analyse (worker): probe, scene detection, loudness/silence, keyframes; optional AI look at keyframes
  → Cloudy writes 2–4 concepts (hook, cut list from the detected scenes, captions, headline, CTA, format)
      using the profile, products, approved research and strategy (existing context)
  → Render (worker, FFmpeg): each concept × chosen formats (9:16, 4:5, 1:1) with safe-zone templates
  → Saved to the Media Library as "draft" videos, linked to the source video and concept
  → Owner previews (existing player) and approves / rejects each variation
  → Approved videos are offered to the Media Buyer's plan writer (with their format and concept)
  → Plan (draft) assigns videos to ad sets / audiences; owner approves the plan
  → Build in Meta: video uploaded, creatives and ads created PAUSED (needs the Meta connection)
  → Owner authorises the budget and launches (existing launch step)
  → Reports: performance and delivered customers per creative
```

**New pieces:**
1. A `video_jobs` queue table and a Background Worker (`src/worker.js`) with FFmpeg.
2. Analysis and rendering services, with templates per format.
3. An approval status and lineage on `ad_creatives` (source, concept, format).
4. Cloudy concept generation.
5. Video support in the plan writer and builder.
6. A creative performance view.

Each would come as its own PR with tests:
- unit tests;
- a browser test with a stand-in Meta;
- an FFmpeg render test in CI on tiny synthetic clips.

## 5. Cost

| Item | Cost |
|---|---|
| FFmpeg, fonts, CC0 music, Piper (if used) | Free |
| Render Background Worker (Starter: 512 MB, 0.5 CPU) | About **$7 / month** (Render pricing; please confirm) |
| Database storage for videos | Each 10 s 1080p variation is about 4–6 MB. 3 concepts × 3 formats is about 45 MB per source video. Render PostgreSQL storage is billed per GB (cents per GB per month); old drafts can be cleaned up automatically |
| Optional AI on keyframes (existing OpenAI key) | Roughly 1–5 US cents per analysed video |
| Optional transcription / text-to-speech (existing OpenAI key) | Roughly under 2 US cents per video |
| Generative video APIs | Not proposed |

Also recommended, separately: move the web service to Render Starter (about $7 / month) so it no longer sleeps. Without it, uploads and approvals hit a cold start, and background work stops when the service sleeps.

## 6. What needs your approval before any implementation

1. The architecture above (FFmpeg in a separate Render Background Worker, queue in the existing database).
2. The Render Background Worker (about $7 / month). The **zero-cost alternative**: render at 720p, single-threaded, one at a time inside the web service (256 MB). It is workable for a pilot, but it risks restarting the site under load, and renders stop when the free service sleeps. I don't recommend it for production.
3. Whether to use the existing OpenAI key for:
   - (a) keyframe analysis;
   - (b) transcription;
   - (c) voiceover.

   Each would be a per-business setting, off by default. The free fallbacks are script-based captions, owner-recorded voice and local analysis only.
4. Meta video ads are built and tested with the stand-in Meta, but they can only be **verified** once the Meta connection exists (same blocker as in the audit).
