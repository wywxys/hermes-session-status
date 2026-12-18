# hermes-session-status

![hermes-session-status](./assets/banner.png)

Shows what a Hermes session has touched so far: files, generated media, web
pages and searches, skills, shell commands, and how many times each tool ran.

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
- `MEDIA:` paths and file-output URLs in tool results
- web search queries and `http(s)` URLs (other schemes are dropped)
- skill names from `skill_view` and `skill_manage`
- shell commands from `terminal`, cut at 500 characters, with exit code and status when the result has them
- per-tool call counts and a turn counter

Shell commands are stored as written. If you paste a token into a command, it
ends up in the record. Delete a session's record any time with
`DELETE /api/plugins/session-status/materials?session_id=<id>`.

Data lives in `$HERMES_HOME/plugin-data/session-status/`, one file per session
(named by a hash of the session id, mode `0600`). The plugin keeps the latest
100 sessions and up to 200 items per category. It makes no network calls, reads
no API keys, and registers no tools.

## New in 0.2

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
