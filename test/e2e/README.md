# End-to-end player checks

These start a separate dev instance of the app (NW.js from `cache/`, its own profile and
temp folder) and drive it over the DevTools protocol, with mpv running headless.
They are not part of `yarn test`: they open an app window and take about three minutes.

```sh
test/e2e/run.sh
```

| Suite | Checks |
|---|---|
| `mpv_playback.js` | mpv found and made the default on first run; plays HEVC 10-bit + E-AC3 from the app's stream; status reaches the Loading view; the app's pause, seek, ±30 s; Cancel closes mpv and saves the resume point; playing again resumes; the end of file closes mpv and clears the resume point; the user closing mpv returns the app to browsing; a file dropped while playing replaces the playback; no error notifications |
| `builtin_player.js` | the built-in (video.js) player still plays H.264 and resumes, on the shared playback session |
| `mpv_next_episode.js` | a fake show around the local clip: Ctrl+N plays the next episode in the same mpv; Cancel while it connects closes mpv; the preload near the end; the handoff at the end of an episode |

Settings (environment): `PT_E2E_DIR` (default `/tmp/pt-e2e`, deleted and recreated),
`PT_E2E_PORT` (default 9333), `PT_E2E_LAUNCH` (a command that launches the script it is
given, instead of running it directly). For example, to keep the window on a hidden
Hyprland workspace (Lua config), save this as `/tmp/hypr-hidden.sh` and make it executable:

```sh
#!/bin/sh
hyprctl dispatch "hl.dsp.exec_cmd(\"$1\", { workspace = \"special:pttest silent\" })"
```

then run `PT_E2E_LAUNCH=/tmp/hypr-hidden.sh test/e2e/run.sh`.

The macOS build checks the bundled mpv in CI instead (`.github/workflows/build-mac.yml`:
`test/mpv_ipc.js` against the signed bundle, and `MPV_EXPECT=bundled` in the smoke test).
