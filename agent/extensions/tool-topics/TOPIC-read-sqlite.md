---
tool: read
name: sqlite
title: Inspecting SQLite databases
when: before inspecting a `.sqlite`/`.sqlite3`/`.db`/`.db3` database
upstream: pi-coding-agent@19.9.0 src/tools/sqlite-reader.ts, src/tools/read-sqlite.ts, src/tools/read.ts, omp://tools/read.md § SQLite databases
inject:
  - id: read-sqlite
    tool: read
    parameter: path
    pattern: '\.(sqlite3?|db3?)(:|\?|$)'
---
# Inspecting SQLite databases

- `db.sqlite` — tables (excluding `sqlite_%`) with row counts (exact up to 50,000 rows, otherwise estimate or lower bound; max 500 tables). SQLite files without a database extension (e.g. `state.vscdb`) are recognized by header and take the same selectors; `.bndb` is excluded and takes the binary/disassembler route instead.
- `db.sqlite:table` — the CREATE statement plus 5 sample rows.
- `db.sqlite:table:key` — one row by single-column primary key (including on `WITHOUT ROWID` tables), or by `rowid` when the table has no primary key; tables with a composite primary key fail (use `?where=`), as do tables shadowing all `rowid` aliases. A missing row returns `No row found …`.
- `db.sqlite:table?limit=&offset=&order=&where=` — rows; limit defaults to 20 (max 500); `order=col` or `col:desc`; `where` is a SQL predicate without comments, `;`, LIMIT/OFFSET/UNION/INTERSECT/EXCEPT/ATTACH/DETACH/PRAGMA. In query strings `+` stays literal; encode `&` as `%26`.
- `db.sqlite?q=SELECT …` — read-only raw SQL (no `:table`, only `limit`/`offset` beside it). Unpaged it caps at 1000 rows; passing `limit` or `offset` switches to paged mode (default `limit = 20`, max `500`) with a continuation hint (`?q=…&limit=…&offset=…`). Writes are blocked by a query-only connection.
- Page database rows with `limit`/`offset`, not with `:N-M`.
- NULL prints as `NULL`, blobs as `<BLOB size>`; tables wider than 19 columns print one block per row.
