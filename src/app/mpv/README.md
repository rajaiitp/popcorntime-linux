# mpv config for the player inside the app window

On Linux, Popcorn Time plays video with mpv drawn inside its own window
(`lib/device/mpv.js`, X11/XWayland `--wid`). mpv is started with
`--config-dir` pointing to this folder, so the player looks and behaves the same
for everyone, whatever their own mpv config:

- `mpv.conf`: player settings (hardware decoding, no mpv OSC).
- `input.conf`: the built-in player's keys mapped to mpv commands. The app
  forwards key presses to mpv; `script-message popcorn-*` commands go back to the
  app (Back, fullscreen, Esc, next episode, the subtitle menu). `#!` lines make up
  the menu.
- `script-opts/uosc.conf`: the control bar and title bar.
- `scripts/uosc/`, `fonts/`: [uosc](https://github.com/tomasklaen/uosc) 5.13.0
  (LGPL-2.1, `scripts/uosc/LICENSE`), the controls UI. Taken from the release's
  `uosc.zip` (sha256 4be9da3289285300fa374496c3f1bfd7bb20ac08e890d25bd5a06b28eebe4882)
  without `scripts/uosc/bin` (the `ziggy` helper binaries, ~18 MB, used only for
  uosc's own subtitle downloader, clipboard and updater, which this player doesn't use).

To update uosc: replace `scripts/uosc` and `fonts` from a new `uosc.zip`, delete
`scripts/uosc/bin`, and check `script-opts/uosc.conf` against the new release's
`uosc.conf`.

The separate-window mode (macOS, or Linux without X11) uses the user's own mpv
config instead.
