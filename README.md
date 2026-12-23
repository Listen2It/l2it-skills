# Listen2it skills

Two Claude skills that work on a video file on your own computer, with your own ffmpeg.
The video is never uploaded.

| Skill | What it does |
|---|---|
| [`merge-audio-into-video`](skills/merge-audio-into-video) | Puts a voiceover, dub or music you made in Listen2it onto your video |
| [`soundtrack-video`](skills/soundtrack-video) | Adds narration, sound effects and music to your video, mute or with dialogue |

They use the Listen2it connector for the sounds, so add that first. In Claude Code, both
skills install from this repository as one plugin:

```
/plugin install listen2it --marketplace Listen2It/l2it-skills
```

For the Claude app, and what the skills need, see [INSTALL.md](INSTALL.md).

## Working on the skills

```
npm test           # runs the skill tests (they skip if ffmpeg is missing)
npm run package    # builds one zip per skill in dist/skills/
```

`package` fails if a skill's `description` is over 200 characters, which is the limit for
uploading a skill in the Claude web app.

A release bumps `version` in `package.json` and `.claude-plugin/plugin.json` together (a
test checks they match). Claude Code only offers an update to plugin users when that
version changes. Check the manifests with `claude plugin validate --strict .`.

## Licence

MIT, see [LICENSE](LICENSE).
