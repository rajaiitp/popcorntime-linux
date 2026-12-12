## Which file?

| System | Download |
|---|---|
| Windows 10/11 | `…-win64-Setup.exe` (installer) or `…-win64.zip` |
| macOS, Apple Silicon (M1 and later) | `…-osxarm64.zip` |
| macOS, Intel | `…-osx64.zip` |
| Linux | `…-linux64.AppImage`, `…-amd64.deb` or `…-linux64.zip` |

Files ending in `-0.44.5` use an older NW.js runtime, for older systems such as Windows 7 and 8.

### macOS: first launch

The Mac apps are not notarized by Apple, so macOS blocks the first launch:

1. Unzip, and move `Popcorn-Time.app` to Applications.
2. Open it once. When macOS says it can't verify the app, open **System Settings → Privacy & Security** and click **Open Anyway**.

Or, in Terminal: `xattr -dr com.apple.quarantine /Applications/Popcorn-Time.app`
