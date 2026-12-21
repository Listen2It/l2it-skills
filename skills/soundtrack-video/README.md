# soundtrack-video

A Claude skill that adds a voice-over, sound effects and music to a video on the user's own computer. The video is never uploaded. Claude looks at a few small pictures taken from it, Listen2it's existing tools make the sounds (small audio files), and the local ffmpeg mixes them.

It works on mute videos and on videos that already have dialogue (it keeps only the dialogue, adds narration in the gaps, background sound, effects and music that follows the story).

## What is in the folder

- `SKILL.md`: what Claude reads. The flow, the timeline format and the rules.
- `scripts/probe_video.mjs`: length, scene cuts, the kind of sound (mute, dialogue, dialogue_with_bed, music_or_noise), a guess of where the speech is, and pictures: single 512 px ones, or contact sheets (`--sheet`, up to 60 shots with `--per-shot`). With `--events` it also finds changes that are not cuts, including small things popping in (it watches small areas of the picture, not only the whole frame), and writes a before and after picture of the strongest ones. `--min-change` and `--max-events` thin the list for a very busy video.
- `scripts/extract_dialogue.mjs`: takes the sound out of the video for voice isolation (split under 50 MB and 600 s), joins the clean voice parts, and measures speech spans from the clean voice.
- `scripts/plan_check.mjs`: checks a draft plan before anything is paid for: voice coverage, the longest silent stretch, words per second of each line, credits, music gaps, narration that describes the picture, and events with no sound effect.
- `scripts/local_events.mjs`: finds small things appearing, for `probe_video.mjs`.
- `scripts/audio_spans.mjs`: the loudness based speech finder used by the two scripts above.
- `scripts/mix_timeline.mjs`: reads a timeline of dialogue, voice lines, background sound, sound effects and music cues and writes `<video>-soundtrack.mp4`. Music, background sound and effects are ducked under all speech.
- `scripts/fit_lines.mjs`: fits voice lines into their scene slots (speed up by at most 7%, use the gap after, start earlier, move up to 1.5 s, or flag), and keeps them out of dialogue.
- `scripts/common.mjs`: ffprobe and ffmpeg helpers.
- `scripts/soundtrack.test.mjs`: tests that build small videos with ffmpeg and run the scripts. They skip when ffmpeg is not installed. `npm test` runs them.

## Install

Same as `merge-audio-into-video`: copy the folder to `~/.claude/skills/soundtrack-video/` for Claude Code, or zip it (without the test file) and upload it under Customize > Skills with code execution on.

## What works where

| Where | Works? |
|---|---|
| Claude Code (terminal or IDE) | Yes. It has a shell and the user's files. |
| Cowork on a local folder | Yes for a mute video (tested). Check that the shell can download the audio links. |
| Cloud session linked to the desktop app | Yes for a video in a connected folder (`~/mnt/<folder>`). The scripts must be copied into the sandbox first, pictures go in a folder inside the connected one, and the audio hosts must be allowed (see below). |
| claude.ai chat tab | No. Commands run in Anthropic's cloud sandbox, not on the user's computer. |

## Needs

`ffmpeg`, `ffprobe` and Node 18 or newer. No npm packages. The filters used exist in ffmpeg 4.4 (the desktop app sandbox has 4.4.2). Contact sheet labels need `drawtext`; without it the times are in the JSON.

The audio links are raw S3 hosts. Networks that block them (HTTP 403, "no rule allows host") need an admin to allow them under Organization settings > Capabilities > Code execution > Allow network egress, and the change only applies to a new conversation. The skill tests this with a free 1 second sound before any paid work.

## Where the numbers come from

The loudness targets (voice -16 LUFS, music -18, duck 6 dB, attack 0.15 s, release 0.45 s, hold 0.2 s) and the line placement rules come from the soundtrack research engine (`l2it_v2a_mcp.zip`, `engine/config/engine.yaml`, `voice_mix.py`, `s22_narr_place.py`). The ducking here is a gain envelope from the known voice times instead of the engine's numpy mixer.
