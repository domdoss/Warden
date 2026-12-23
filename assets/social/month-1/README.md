# Warden OS / Aion Systems — Month 1 social pack

198 scheduled items, Dec 22 2026 – Jan 20 2027 (30 days, America/Vancouver).
Channels: x 60, facebook 37, instagram 37, linkedin 30, video 16, email 10, blog 8.

Draft-only gate: nothing here is published, sent or scheduled until Param gives the manual go.

## Files

- `warden-month-1-posts-and-image-prompts.md` — schedule + every post's copy, image prompt, negative, size, seed, alt.
- `warden-month-1-schedule.csv` — posting schedule.
- `warden-month-1-image-specs.json` — all 198 image specs (slug, prompt, negative, seed, width, height, caption, alt + post metadata).
- `email-to-dom.txt` — original handoff note.
- `images/<slug>.png` — artwork for every scheduled item (198 PNGs).
  - 184 generated locally with Qwen-Image 2.1 Turbo via ComfyUI.
  - 14 `SERIES-*` slots use the existing industry-series artwork (`day-01-fb.png` … `day-07-ig.png`).
- `images/manifest.json` — caption / alt / prompt / seed / bytes per slug (all 198 entries).

Note: the `SERIES-real-estate-overnight` spec lists 1280x1024, but the existing locked artwork is 1024x1024 (Prompt 1 square 1:1) — kept as-is.
