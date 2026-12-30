---
tool: read
name: web
title: Reading web pages
when: before reading a URL in pieces, or when a fetched page looks incomplete or failed
upstream: pi-coding-agent@19.9.0 src/tools/fetch.ts, src/tools/read.ts, src/web/x.ts, omp://tools/read.md § Web URLs
inject:
  - id: read-web
    tool: read
    parameter: path
    pattern: '^(https?://|www\.)'
---
# Reading web pages

- `http(s)://` and bare `www.` URLs work. A whole read starts with a header (`URL`, `Content-Type`, `Method`, `Notes`, `---`) and keeps up to 300 lines / 50 KiB inline, spilling overflow to `local://<id>.log`.
- Selectors address body lines: `https://x.dev/page:40-120`, one range group only (`:5-10,20-30`, not `:5-10:20-30`). With a port put a slash first: `https://host:8080/:1-50`.
- Every ranged read fetches the page again: ask for all ranges in one read (`:5-10,20-30`), or read the page whole and, when it overflows, page its `local://<id>.log`.
- When the URL without its selector cannot be fetched, is empty, or is shorter than the requested line, the URL is tried with the selector as part of it; a note says so when that result is shown.
- Audio and video links are downloaded (up to 50 MiB) when your model takes that input, then read like local files, `:90-150` clips included (`help://read/media`); otherwise only the type is reported. `:transcript` on a link ending in an audio or video extension works whatever your model takes.
- Non-raw URL reads also support HTTP archive-member reads (`https://…/pkg.whl:pkg/__init__.py`, `…/src.tar.gz:dir/`) and JSON `?q=<jq>` queries (`https://api.example.com/items.json?q=.items[0]`; non-filter `q` passes through to the server).
- `:raw` returns the unprocessed body without the transport header (a failed or empty response keeps the header). Without it the page is converted (site handlers, JSON, feeds, Markdown alternates, readable-HTML extraction); `Method`/`Notes` tell which path ran.
- Bot protection & errors: when plain fetching is blocked by a bot-protection page (Cloudflare, DataDome, PerimeterX), a non-raw read retries through the available remote readers (Parallel, Firecrawl, Jina), not a headless browser (`browser.enabled` is off here); if none clears a 2xx challenge page, the read returns `Method: blocked` with no body. Walled HTTP error statuses return `Method: failed` with the status and cause in `Notes`, not a tool error. Notes about JavaScript gating or conversion failure mean dynamic content was not obtained: use a browser.
- `x.com` / `twitter.com` posts, profiles and searches are read through Grok when an xAI credential resolves (under `--offline` only on the session model's provider). Without one, and for other X pages (home, explore, lists), the URL goes through the generic readers like any page and can return X's login page instead of the content: check `Method` and the body before trusting an X read.
- Default timeout 30 s; no timeout parameter.
