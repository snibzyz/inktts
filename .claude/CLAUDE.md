# INKTTS: desktop app (Electron, React) that turns Thai `.txt` chapters into `.m4a` audio with free voice services, for customers

## Commands
| Job | Command |
|---|---|
| Run | `pnpm dev` (Vite 5473) |
| Test | `pnpm test` |
| Real engine check | `pnpm --filter @inktts/desktop-shell smoke:tts edge|google|rv|bing` |
| Merge and queue check | same filter: `smoke:merge`, `smoke:queue` |
| Build, package | `pnpm build`, `pnpm package:win` |
| Release (only on the owner's order) | write `docs/release-notes-vX.Y.Z.md`, `pnpm release [patch|minor|x.y.z]`, `pnpm verify:release`, then sign |
| Sign | `node "E:/Mega Project/INKOS/scripts/sign-program-release.mjs" --program inktts --version X.Y.Z --upload` |

## Map
- `.app/shell/electron/tts/`: `runner.cjs` (queue, `ENGINES`), one file per engine, `ffmpeg.cjs`, `merge.cjs`.
- `.app/shell/electron/helpers/voiceRemoteConfig.cjs`: voice settings from INKOS `/api/v1/voice_config`.
- `.old/`: the earlier Python app, reference only.

## Rules
- Default service is Bing (voices Premwadee, Niwat).
- Export: mono AAC, 56 kbps, 24 kHz (`ffmpeg.cjs`), the INKREALM upload standard.
- Change `voiceRemoteConfig.cjs` in INKIDEA first, then copy it here.
- An engine change needs `smoke:tts` for it with a real `.m4a` over 1 KB before commit.
- An update installs only after it is signed: sign right after every release.

## Traps
| Symptom | Cause and action |
|---|---|
| Edge returns empty files | Microsoft side: use Bing |
| Bing HTTP 500 | Too many at once: about 10 is clean, 40 fails about 11% |
| Bing "เปิด session ไม่ได้" | The translator page changed: fix `parseSessionPage` in `bingTts.cjs` |
| Bing retries hang a chunk | Keep its total budget (50 s) under the runner timeout (60 s) |
