# End-to-end player checks

These start a separate dev instance of the app (NW.js from `cache/`, its own profile and
temp folder) and drive it over the DevTools protocol. mpv is Popcorn Time's player: on
Linux it draws inside the app window, silent in these runs (`POPCORN_MPV_OPTIONS`). They
are not part of `yarn test`: they open an app window and take about five minutes.

```sh
test/e2e/run.sh
```

| Suite | Checks |
|---|---|
| `mpv_in_window.js` | mpv draws into the app's own X11 window with the app's mpv config (uosc controls); keys sent to the app reach mpv and the app's own shortcuts don't run meanwhile; the fullscreen button; the subtitle menu, closed by Esc; Back and Esc end playback |
| `mpv_playback.js` | mpv is the "Popcorn Time" player, selected; plays HEVC 10-bit + E-AC3 from the app's stream; status reaches the Loading view; the app's pause, seek, ±30 s; Cancel closes mpv and saves the resume point; playing again resumes; the end of file closes mpv and clears the resume point; the user closing mpv returns the app to browsing; a file dropped while playing replaces the playback; no error notifications |
| `mpv_next_episode.js` | a fake show around the local clip: Ctrl+N plays the next episode in the same mpv; Cancel while it connects closes mpv; the preload near the end; the handoff at the end of an episode |
| `mpv_remote.js` | the remote-control API (JSON-RPC over HTTP, on its own port) drives mpv: status, play/pause and the notification long-poll, volume and mute, seek, subtitles, crop, fullscreen |
| `mpv_metadata.js` | a guessed title: the player asks, and "No, it's not that" plays on as a plain file |
| `mpv_trailer.js` | a YouTube trailer plays in mpv (yt-dlp) without touching the movie's resume point; one that can't play opens in the browser. Needs the network: only with `PT_E2E_NETWORK=1` |
| `mpv_app_killed.js` | killing the app quits its mpv. Kills the instance, so it runs last |

Settings (environment): `PT_E2E_DIR` (default `/tmp/pt-e2e`, deleted and recreated),
`PT_E2E_PORT` (default 9333), `PT_E2E_API_PORT` (default 18008), `PT_E2E_NETWORK`,
`PT_E2E_LAUNCH` (a command that launches the script it is given, instead of running it
directly). For example, to keep the window on a hidden Hyprland workspace (Lua config),
save this as `/tmp/hypr-hidden.sh` and make it executable:

```sh
#!/bin/sh
hyprctl dispatch "hl.dsp.exec_cmd(\"$1\", { workspace = \"special:pttest silent\" })"
```

then run `PT_E2E_LAUNCH=/tmp/hypr-hidden.sh test/e2e/run.sh`. A hidden window gets no
frames from the compositor, which is why the runs set `--opengl-swapinterval=0`.

The macOS build checks the bundled mpv in CI instead (`.github/workflows/build-mac.yml`:
`test/mpv_ipc.js` against the signed bundle, and `MPV_EXPECT=bundled` in the smoke test).
