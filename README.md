# Steam Collection Management Tool

A local web tool for managing Steam library collections quickly: add and remove games with a grid of checkboxes, reorder collections (with automatic number prefixes), hide games, and keep two accounts' collections in sync. Non-Steam games (shortcuts) are included too.

It talks to the running Steam client through its CEF remote-debugging port (`localhost:8080`) and uses Steam's own collection store, so changes are saved and cloud-synced by Steam itself.

## Requirements

- Windows, Steam installed at `C:\Program Files (x86)\Steam` (override with `STEAM_DIR`)
- Node.js 22+ (no dependencies)

## Run

Double-click `Steam Collections.bat`, or:

```
node server.mjs
```

It opens `http://localhost:5717`. The tool creates Steam's `.cef-enable-remote-debugging` flag file; if Steam was started before the tool, use the **Restart Steam** button in the banner.

### Choosing accounts

By default every Steam account that has logged in on this PC is shown. To pick specific accounts (and which one is the main one), create a `config.json` next to `server.mjs`:

```json
{ "accounts": ["MainAccountName", "SecondAccountName"] }
```

`config.json` is git-ignored.

### Options (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `ACCOUNTS` | all accounts on this PC | Steam display or login names to manage, comma-separated; the first is the main account |
| `PORT` | `5717` | Web UI port |
| `STEAM_DIR` | `C:/Program Files (x86)/Steam` | Steam install folder |
| `NO_OPEN` | | Set to skip opening the browser |

## Notes

- Only the logged-in account can be changed live. Changes for the other account are queued and applied when it logs in while the tool is running.
- "Keep both accounts the same" makes the other account an exact copy of the current one (games it doesn't own are skipped).
- Backups of the collection layout are written to `backups/` before bulk changes; local state is in `data/`. Both are git-ignored.
