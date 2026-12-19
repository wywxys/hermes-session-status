# hermes-session-status

![hermes-session-status](./assets/banner.png)

See what is eating your context, why prompt cache dropped, which MCP server
bloats your schema, and every file/URL/command the session touched.

One plugin, five core hooks, no network calls:

- **MCP schema attribution**: tool-schema tokens per `mcp:<server>`, `connectors:<app>` and built-in group, with a schema-change flag.
- **Prompt cache hit/drop diagnosis**: per-call hit %, and a drop reason (`compaction`, `schema_changed`, `model_changed`, `ttl_or_prefix_miss`).
- **Tool latency**: real per-tool `duration_ms`, and how much of tool time is `terminal`.
- **Compaction lineage**: rotating compactions (`old_session_id` to new) stay one session.
- **Speed & cost**: real output speed (`avg_tps` over the last 10 calls, `latest_tps`, in tok/s) and a public list-price estimate `est_cost_usd` (an estimate from a built-in rate card, not a bill).
- **Materials (live + historical backfill)**: files, media/images, web links & searches, skills, shell commands and tool counts — backfilled automatically from `session.history` for older conversations and merged with live hooks.

## Install

[Install in Hermes](hermes://plugin/install?repo=wywxys/hermes-session-status&enable=1)

Needs Hermes 1.0.0 or newer.

## Screenshots

Dark theme (overview & expanded context details):

![Dark overview](./assets/screenshot-dark-overview.png)
![Dark details](./assets/screenshot-dark-details.png)

Light theme:

![Light overview](./assets/screenshot-light-overview.png)

## What it records

For every session, after each tool call, the plugin saves:

- file paths passed to `read_file`, `write_file`, `patch` and `search_files`
- `MEDIA:` paths and file-output URLs in tool results, `::preview{file="..."}` and markdown `![](https://...)` images, and `vision_analyze` / `image_url` / `image_path` arguments (local paths and `http(s)` only, never `data:`)
- web search queries and `http(s)` URLs (other schemes are dropped)
- skill names from `skill_view` and `skill_manage`
- shell commands from `terminal`, cut at 500 characters, with exit code and status when the result has them
- per-tool call counts, durations and a turn counter

Shell commands are stored as written. If you paste a token into a command, it
ends up in the record. Delete a session's record any time with
`DELETE /api/plugins/session-status/materials?session_id=<id>`.

Data lives in `$HERMES_HOME/plugin-data/session-status/`, one file per session
(named by a hash of the session id, mode `0600`). The plugin keeps the latest
100 sessions and up to 200 items per category. It makes no network calls, reads
no API keys, and registers no tools.

## New in 1.1

- **`cache_profile`** on `GET /materials`: `summary`, `schema_groups`, `recent_turns` (last 100 API calls) and `tool_latency`. Existing fields are unchanged.
- Hooks: `pre_api_request`, `post_api_request` and `post_compaction` join `on_session_start` and `post_tool_call`. `turns` now counts distinct `turn_id`s seen in `post_api_request`; `on_session_start` no longer increments it.
- Large requests that core truncates (over 50k chars) keep the last known schema groups; a changed `tool_count` still flags a schema change.
- A small `_lineage.json` (mode `0600`, up to 500 aliases) maps compaction child sessions and `conversation_id`s to the root session, so `GET`/`DELETE /materials` work with any id in the chain.
- Only token and cache counts, tool names, schema sizes and timings are stored from API calls. Prompt text is never stored.

- **Clear Session Materials** button: removes the current session's record from disk after an inline confirmation. It calls `DELETE /materials` for that session; other sessions are not touched.
- **Copy Markdown**: copies the current session's context breakdown and touched materials to the clipboard as Markdown, ready to paste into notes or an issue. Review before sharing, since shell commands are included as recorded.

## Dashboard API

Mounted at `/api/plugins/session-status/`:

| Route | Purpose |
| --- | --- |
| `GET /health` | liveness check |
| `GET /materials?session_id=&stored_session_id=` | recorded materials for a session |
| `DELETE /materials?session_id=` | clear one session's record; returns `{"ok": true, "cleared": true}`, or `cleared: false` if the ID has no record. `session_id` is required |

## Develop

```
PYTHONPATH=/path/to/hermes python -m pytest tests/test_session_status_plugin.py
```

## License

MIT
