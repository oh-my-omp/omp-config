---
tool: read
upstream: pi-coding-agent@19.9.0 src/prompts/tools/read.md, src/prompts/tools/read-sources.md, src/tools/read.ts, src/internal-urls/router.ts
---
`read` is an almost universal reading tool: files/directories, archives, structured data, documents/notebooks, images, audio/video, web pages and remote/internal resources.
Pass one `path`. Common selectors: `file:20-60` (lines), `file:-20` (tail), `file:raw` (exact text without edit anchors). Repeat the selector on every paged call; follow returned omissions and continuation hints. Before anchored edits, read non-raw and copy the returned `[FILENAME#TAG]` snapshot header; never invent anchors.
Supports `http://`, `https://`, `file://`, and all protocols listed in `# Internal URLs`: built-in schemes (`skill://`, `rule://`, `memory://`, `agent://`, `history://`, `session://`, `local://`, `proc://`, `cfg://`, `ssh://`, `security://`, `vault://`, `issue://`, `pr://`, `mr://`, `git://`, `mcp://`, `omp://`, `help://`, `attachment://`, `conflict://`), active extension/plugin schemes (such as `term://`, `peer://`, `playbook://`, `dispatch://`), and MCP-advertised schemes.
Built-in references: read `help://read/sources` for concise selectors across SQLite, archives, JSON queries, executables, audio/video clips and frames, SVG `:img`, merge conflicts, and `write` archive/SQLite targets; read `help://read/media` for `:transcript`; read `help://read/urls` for internal-URL sub-paths, queries and limits.
Use `read` for static web content; use a browser when interaction or rendered page state is required.
