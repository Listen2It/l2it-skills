# merge-audio-into-video

A Claude skill that puts a Listen2it audio onto a video on the user's own computer with the local ffmpeg. The video is never uploaded, which is the point: the Studio export moves up to 500 MB each way, this moves only the audio.

## What is in the folder

- `SKILL.md`: what Claude reads. Steps, options and rules.
- `scripts/merge_audio_video.mjs`: the command line tool Claude runs. Plain Node, no install step, needs `ffmpeg` and `ffprobe` on the PATH.
- `scripts/merge_audio_video.test.mjs`: tests that build small videos with ffmpeg and run the script on them. They skip when ffmpeg is not installed. `npm test` runs them.

## Install

- **Claude Code:** copy this folder to `~/.claude/skills/merge-audio-into-video/` (Windows: `%USERPROFILE%\.claude\skills\`), or to `.claude/skills/` inside a project. It can also ship inside a plugin.
- **claude.ai or Claude Desktop:** zip the folder and upload it under Customize > Skills. Code execution has to be on, and on a team plan an owner has to allow skills.

## What works where

| Where | Works? |
|---|---|
| Claude Code (terminal or IDE) | Yes. It has a shell and the user's files. |
| Claude Desktop | Not confirmed. A shell is not documented there. Test it, see the decision note. |
| claude.ai in the browser | No. It cannot reach files on the computer. Use the Studio export instead. |
| Cursor and other editors | Not confirmed. They usually have a shell. |

## Needs

- `ffmpeg` and `ffprobe` installed: Windows `winget install Gyan.FFmpeg`, macOS `brew install ffmpeg`, Linux `sudo apt install ffmpeg`.
- Node 18 or newer.
