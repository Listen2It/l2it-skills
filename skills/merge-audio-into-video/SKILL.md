---
name: merge-audio-into-video
description: Put a Listen2it audio (speech, dubbing, music) onto a video file on the user's computer with local ffmpeg, no upload. Use to add, replace or mix audio into their own video.
---

# Merge a Listen2it audio into a local video

If you are building this video in code yourself, stop here and use `narrate-coded-video` first: the scenes should be timed to the voice, not the voice fitted to a finished render.

The video can be hundreds of megabytes, the audio is a few. So the video never leaves the computer: only the audio is downloaded, and ffmpeg runs here.

## Before you start

1. Check the computer is set up. The user may not be technical, so explain anything missing in plain words, offer to install it, and install only after they say yes.
   - Run `node --version`. If Node is missing or older than 18, it is needed first:
     - Windows: `winget install OpenJS.NodeJS.LTS`. Windows may ask the user to allow it. Until Claude is restarted, run Node as `"C:\Program Files\nodejs\node.exe"`.
     - macOS: the installer from https://nodejs.org, or `brew install node` if Homebrew is there.
     - Linux: the installer from https://nodejs.org (apt often has an old Node).
   - Run `node <folder of this file>/scripts/check_setup.mjs`. It finds ffmpeg even when a fresh install is not on the PATH yet, and lists anything missing with the install command for this computer. Offer that command, run it if the user agrees, then run the check again. Go on only when it says `Ready`.
2. Make sure you know which video file on the computer to use. Ask if it is not clear.

## Steps

1. **Get the audio link.**
   - An audio made earlier: `list_audio` then `get_audio`, and use its `audio_url`.
   - A new one: `create_audio`, then `get_audio_status` until it says ready. Tell the user the cost first, as that tool says.
   - A dubbing: the `output_url` of a language from `get_dubbing_job`. A voice change: `audio_url` from `get_voice_change`.
2. **Download only the audio** into a temporary folder, for example `curl -L -o "<temp>/voice.mp3" "<audio_url>"`. Some links are signed and temporary: do not print them more than needed and do not save them anywhere. Check the file is not empty.
3. **Choose the options** with the user. The defaults are fine for most requests: replace the video's sound, stop at the shorter of the two.
4. **Run the script** that sits next to this file, in `scripts/`:

   ```
   node <folder of this file>/scripts/merge_audio_video.mjs --video "<video>" --audio "<temp>/voice.mp3"
   ```

   It prints one line of JSON with the output path, whether the video was copied or re-encoded, and the length.
5. **Tell the user** where the new file is. It is called `<video name>-with-audio.mp4` beside the original. Offer to delete the temporary audio.
6. **Offer to save it to the project**, only if the audio was made in Listen2it. Nothing in Listen2it knows about a video merged here, so the project shows no video on that audio until it is saved. Saving uploads the finished video once, so ask first and do not do it by default:
   - Call `create_upload` with purpose `video_save` and media_type `video`, and let the user upload the new mp4 (an mp4 up to 100 MB).
   - Then call `save_video_to_project` with the `audio_id`, the `upload_id`, and `duration_seconds` from the script's output.
   - If the audio already has a video it refuses. Tell the user, and pass `replace_existing` true only if they agree.
   - It does not work for an audio file that did not come from Listen2it, because there is no project item to attach the video to.

## Options

| Option | Meaning |
|---|---|
| `--mode replace` (default) | The new audio is the only sound. |
| `--mode mix` | Keep the video's own sound and add the new audio. Falls back to replace when the video has no sound. |
| `--audio-volume 1`, `--video-volume 1` | Loudness from 0 to 2. The video volume only matters when mixing. |
| `--delay 2` | Start the video 2 seconds late, holding its first frame, so the audio can begin first. |
| `--start 3 --end 20` | Use only that part of the video. |
| `--length shortest` (default) | Stop at the shorter of audio and video. |
| `--length longest` | Keep all of the audio and hold the last frame if the video ends first. |
| `--out other.mp4` | Choose the output name. |
| `--reencode` | Re-encode the picture even when it could be copied. |

A plain swap copies the picture untouched, which is fast and loses no quality. A delay, a trim, `--length longest` or a video that is not H.264 or H.265 is re-encoded to H.264, which takes longer but is still done here.

## Rules

- Never upload the video, and never send it to any tool or website, except when the user asks to save the finished mp4 to their Listen2it project (step 6).
- Never overwrite a file. The script refuses an output name that exists. If it says so, pick another name with `--out`.
- Do not run ffmpeg yourself with other commands unless the script fails and the user agrees.
- If the script prints an error, show it to the user in plain words. Do not retry in a loop.

## Not covered here

Captions, changing the picture shape (16:9, 9:16, square) and reframing are done in the Listen2it Studio, which uses the server. Say so if the user asks for them.
