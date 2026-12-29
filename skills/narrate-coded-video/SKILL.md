---
name: narrate-coded-video
description: Narrate a video you are building in code (Remotion, three.js, HTML, Manim) with Listen2it. Voice first, scenes timed to it, one render. Not for a video file that is already finished.
---

# Narrate a video built in code

You are writing the video, so you decide how long each scene is. Make the voice first and cut the scenes to it. Fitting speech to a finished render drifts, and every change of words means fitting it again.

For a video file that already exists, use `merge-audio-into-video` (one audio on it) or `soundtrack-video` (narration, effects and music) instead.

## Before you start

1. Check the computer is set up. Run `node --version` (18 or newer), then `node <folder of this file>/scripts/check_setup.mjs`. If something is missing it says how to install it. Explain it in plain words, and install only after the user says yes.
2. Settle the organisation and project with `list_organisations` and `list_projects`. The free plan stores 3 audios in all and each line is one audio, so on that plan say so before anything is made: a script of more lines will be refused part way.
3. Make a `narration` folder inside the video's code, with an `audio` folder in it.

## Steps

1. **Write the script** with the user, one line per scene, in `narration/script.json`:

   ```json
   {
     "voice": "ta-IN-ValluvarNeural",
     "language": "ta-IN",
     "fps": 30,
     "lead_in": 0.5,
     "gap": 0.3,
     "lines": [
       { "id": "hook", "text": "..." },
       { "id": "shop_bill", "text": "...", "gap_after": 1.2 }
     ]
   }
   ```

   `lead_in` is the silence before the first line, `gap` the pause after every line, and `gap_after` changes that pause for one line, for a scene that needs longer on screen. All are in seconds. For a voice made in Listen2it give `custom_voice_id` instead of `voice` and `language`.
   - Say what the picture cannot. Do not read out text that is on screen.
   - If something has to land on a word, such as a number appearing as it is said, split the line there and give the first part a `gap_after` of 0.
2. **Choose the voice.** `list_voices` with the language code, then `preview_speech` (free) with a real line from the script. Pick one with a number, a date or an abbreviation in it. If the voice reads it badly, write it out in words, the way a person would say it. Voices made with clone, design or mix speak no Indian language but Hindi, so for Tamil, Telugu and the others take a voice from `list_voices`.
3. **See what has to be made:**

   ```
   node <folder of this file>/scripts/narration.mjs plan --dir "<folder>/narration"
   ```

   `to_make` is the lines with no audio yet, or whose words or voice changed. `words` is the cost, 1 credit per word. Check it with `estimate_credits` (feature `speech`), tell the user, and wait for a yes.
4. **Make the audio** for the `to_make` lines only, with `create_audio_batch`, up to 12 lines a call. Then `get_audio_status` for each until it is ready. If a line comes back `unknown`, look for it with `list_audio` before making it again.
5. **Download each one** under its id: `curl -fL -o "<folder>/narration/audio/<id>.mp3" "<audio_url>"`. If the network of this place blocks the link, tell the user which host to allow, or ask them to download the files into that folder themselves.
6. **Time the scenes**, right after the download and before any other change to the script. This is what records which words each file was made from:

   ```
   node <folder of this file>/scripts/narration.mjs build --dir "<folder>/narration"
   ```

   It measures the sound itself and writes two files. Read the times from `narration.json` in the code. Never copy them in by hand, or the next change of words breaks the timing.
   - `narration.json`: `fps`, `total_frames`, `duration_seconds`, and for each line `start` and `end` (when it is spoken), `scene_start` and `scene_end`, and the same in frames as `scene_start_frame` and `scene_frames`.
   - `narration.wav`: every line on one track that matches those times, with the silence speech files carry at both ends cut off. Use this track, not the mp3 files, which are a little longer than the times say.
7. **Animate and render.** Each scene starts at its `scene_start_frame` and lasts `scene_frames`. The video is `total_frames` long.
   - **Remotion:** `total_frames` is the composition's `durationInFrames`, each scene a `<Sequence from={scene_start_frame} durationInFrames={scene_frames}>`, and `narration.wav` one `<Audio>` at the start.
   - **three.js, canvas or HTML, captured frame by frame:** work out the picture from `frame / fps`, never from the real clock. Capture `total_frames` frames, then add the sound without touching the picture: `ffmpeg -n -i silent.mp4 -i narration.wav -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k video.mp4`
   - **Anything else:** the same two files. Set the lengths from the first and use the second as the sound.
8. **Check it before you show it.** The length should be `duration_seconds`, and a frame from just after each `scene_start` should show that scene.

## Changing the words

Edit the line in `script.json` and go again from step 3. Only that line is made and paid for. The other scenes move by themselves, because their times come from `narration.json`.

## Music and effects

`generate_music` and `generate_sound_effect` use credits: music by its length, an effect a fixed amount each. Check with `estimate_credits` (features `music` and `sound-effect`) and add it to the cost the user agrees to. Ask for music as long as `duration_seconds` with `instrumental` true, keep it well under the voice, and place effects by the scene times. For a full score, render first and give the finished file to the `soundtrack-video` skill.

## Rules

- Do not upload the video and do not call `merge_audio_into_video`. The sound goes in when you render.
- Nothing paid before the user has agreed to the cost, and never the same line twice.
- `audio_url` can be a signed link. Do not print it more than needed, and do not put it in the code: use the downloaded file.
- If a script prints an error, say it in plain words. Do not retry in a loop.

## Not covered here

The time of every word, for captions that light up word by word. The times here are per line.
