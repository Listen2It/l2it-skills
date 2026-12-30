---
name: soundtrack-video
description: Add voice-over, sound effects and music to a video file on the user's computer with local ffmpeg and Listen2it audio tools, no upload. Use to score or narrate their own video.
---

# Add a soundtrack to a local video

If you are building this video in code yourself, stop here and use `narrate-coded-video` first: the scenes should be timed to the voice, not the voice fitted to a finished render.

The video can be hundreds of megabytes and never leaves this computer. Only a few small pictures taken from it are looked at, and Listen2it makes the sounds as small audio files. ffmpeg puts them together here. If the video already has speech, only its sound (never the video) may be sent for voice isolation, and only after the user says yes.

## What to ask, and what to work out

The usual request is a video path and a line or two about it. That is enough. Everything else is
either measured from the video or decided here, and a good result must not depend on the user
knowing what to ask for.

**Never ask what the probe already says.** Whether the video has sound or speech, how long it is,
whether it has cuts, how many things appear and when: all of that is in `probe.json`. Read it and
say what you found. Asking the user to describe their own video is the commonest way this goes
wrong.

**Ask at most three things, once, before any work:**

1. What is the video about? One to three lines, or a longer summary if they have one. If they say
   they would rather not, work from the pictures and keep the narration thin.
2. Do they want a narration, and in whose voice? Offer to pick a voice and play a preview.
3. Anything to aim for or avoid in the sound? Offer to pick.

If nobody answers, take the defaults, say in one line which you took, and carry on as far as the
plan: narration on, a neutral explainer voice, tone from the subject. Do not stall a run waiting
for an answer. Paid work still waits for a yes, and that rule does not bend: do everything free
(the probe, the parts, the music briefs, a kit you already have or a made library), then stop and
show the plan with its cost.

Everything below is a default, not a question. A fully specified brief like `PROMPT.txt` still
works and still wins where it disagrees, but it is an example, not what the skill needs.

## Before you start

1. Check that this is a place that can run commands next to the user's video: run `pwd`, and check the video path exists. If the video is not reachable from here, stop and say so. Claude Code and Cowork on a local folder work. A cloud session linked to the desktop app works only for videos in a connected folder (it shows up under `~/mnt/<folder>`). The plain chat tab does not work. For a single audio on a video, `merge_audio_into_video` can be used instead.
2. Check the computer is set up. The user may not be technical, so explain anything missing in plain words, offer to install it, and install only after they say yes.
   - Run `node --version`. If Node is missing or older than 18, it is needed first:
     - Windows: `winget install OpenJS.NodeJS.LTS`. Windows may ask the user to allow it. Until Claude is restarted, run Node as `"C:\Program Files\nodejs\node.exe"`.
     - macOS: the installer from https://nodejs.org, or `brew install node` if Homebrew is there.
     - Linux: the installer from https://nodejs.org (apt often has an old Node).
   - Run `node <scripts>/check_setup.mjs`, where `<scripts>` is this skill's `scripts` folder. It finds ffmpeg even when a fresh install is not on the PATH yet, and lists anything missing with the install command for this computer. Offer that command, run it if the user agrees, then run the check again. Go on only when it says `Ready`.
3. The scripts may not be next to the video (in a sandbox they are not). Copy the whole `scripts` folder of this skill to a new temporary folder first and run them from there. They only need each other.
4. Make sure you know which video file to use, and which organisation and project the audio should be made in (`list_organisations`, `list_projects`).
5. **Check the audio links can be downloaded, before anything is paid for.** Make one short `preview_speech` first (free) and download it with `curl -L -o "<temp>/test.mp3" "<audio_url>"`. If the answer is HTTP 403 or "no rule allows host", the network of this place blocks Listen2it's audio hosts. Tell the user plainly:
   - The blocked hosts are the ones in the link, for example `…-l2ittempaudiobucket-….s3.amazonaws.com` for previews, `…-l2itaudiobucket-….s3.amazonaws.com` for narration and `…-l2itaudiopreviewbucket-….s3.amazonaws.com` for music and effects. All three have to be allowed.
   - An admin can allow them in Organization settings > Capabilities > Code execution > Allow network egress. A change only applies to a new conversation.
   - Until then the user can download each audio link in their browser into a folder you name, with the file names you give (`line1.mp3`, `sfx_door.mp3`, `music_1.mp3`), and you carry on from that folder.

## Steps

1. **Look at the video.** Run, with a new empty folder inside the folder the user shared (so you can open the pictures) for the pictures:

   ```
   node <scripts>/probe_video.mjs --video "<video>" --out "<folder>/frames" --sheet --per-shot --events | tee "<temp>/probe.json"
   ```

   The result is also saved in `probe.json`: the effects are made from its `events`. Then ask it
   where the parts of the video are:

   ```
   node <scripts>/scene_split.mjs --events "<temp>/probe.json" --duration <seconds> | tee "<temp>/parts.json"
   ```

   It proposes the joins from the video itself: a full screen change, or a pause in the stream of
   events. Pass `--parts 5` when the summary already has that many sections. Each part comes with
   how busy it is and a `suggested_density`. Name the parts from the summary; do not retype the
   times.

   It prints the length, the scene cuts, what kind of sound the video has (`audio_type`), where the speech is (`speech_spans`), contact sheets (a few images that each hold up to 20 small pictures, one per shot, with their times) and `events`: every change on screen, with its time, `source` (`scene` for a change of the whole picture, `local` for something small appearing in one place), `type` (`cut` or `change`), `size` (`large`, `medium`, `small`) and its shape: `motion` (`pop`, `slide`, `draw`, `grow`, `fade`, `transition`), `direction`, `duration`, where it is (`x`, `y`), how big its box is (`w`, `h`) and `salience`. The shape is what lets the right sound be chosen: a label popping in and a map drawing across the screen are both "medium" but they sound nothing alike. Local events are things like an icon popping in, a bubble opening, a label sliding in or a figure walking on, and they are easy to miss because the rest of the picture does not move. There can be up to 150 events, and a busy animation has several per second at its busiest. The top 48 get a picture; the rest still get an effect. The `event_sheets` images show the strongest events as two pictures side by side, just before and just after, so you can see what appeared. Check the opening seconds: many animations pop things in from the very first second. An animated explainer often has no cuts at all, and its events are the only way to see its pace. Look at the sheets and the event sheets. They are the only part of the video you see, and they are sent to Claude: say so, and if the user does not want that, skip the pictures and ask them to describe the video and give the times of the scenes. A long shot (more than about 15 seconds) only gets one picture, so take more from it before you plan: run the probe again on that stretch with `--frames`, or look at the video at the times you need. Do not guess what happens in a shot you saw once. Without `--sheet` it writes single pictures, one from the middle of each long shot (up to 20 with `--frames`, up to 60 with `--per-shot`). The speech spans are a guess from loudness.
2. **Get the dialogue on its own** (skip this for `mute`):
   - `dialogue` (speech with quiet gaps): the video's own sound is the dialogue track. Nothing is sent anywhere.
   - `dialogue_with_bed` (speech over music or noise) or `music_or_noise`: the old music and noise have to go, so the dialogue is separated from them with voice isolation. Say what happens: only the sound is sent (never the video), it costs credits, and the user decides.
     1. `node <scripts>/extract_dialogue.mjs --mode extract --video "<video>" --out "<temp>/audio"` writes flac files of the sound (more than one if it is over 600 s).
     2. `estimate_credits` with feature `voice-isolation` and `duration_seconds`. Tell the user the cost and wait for a yes.
     3. For each file: `create_upload` (purpose `voice_isolation`, media_type `audio`), upload the file, `isolate_voice`, then `get_isolation` until done. Download the **voice** link. Ignore the background one. Download it into `<temp>`.
     4. With several files, join the voice parts: `node <scripts>/extract_dialogue.mjs --mode join --parts a.wav --parts b.wav --out "<temp>/voice.wav"`.
     5. Measure the speech again from the clean voice: `node <scripts>/extract_dialogue.mjs --mode spans --audio "<temp>/voice.wav" --out "<temp>/dialogue_spans.json"`.
     6. If the user says no to isolation, offer two ways on: keep the video's own sound quietly under the new tracks (`keep_video_audio` with a low `video_volume`), or leave the dialogue out.
3. **Write the plan** and show it to the user to edit before anything is made. For a story video, first ask (see "Story videos" below). The plan shows:
   - **Dialogue**: the speech spans, marked as fixed. Nothing moves them.
   - **Narration**: lines with a start and an end time inside the scene they belong to, and their word counts. About 2.3 words per second, so a 3 second scene takes 7 words. Never describe the picture (see "What the narration says" below). Skip the narration if the user did not ask for a voice. See "Voice coverage" below: the voice should run through most of the video, not only in a few places.
   - **Scenes**: the parts from `scene_split.mjs`, as `scenes`, each with its `start`, `end`, a `mood` you name from the summary, a `palette` and an `avoid` list (see "Choosing the palette" below). Use the `suggested_density` it gave unless the part needs more or less.
   - **Sound effects**: `event_classes` rules, not one line per event (see "Sound effects: the kit and the cue sheet" below). Ten rules and a few exceptions cover a four minute explainer.
   - **Background sound**: one sound per scene that fills the scene.
   - **Music**: one brief per mood (mood, pace, instrument, "no vocals"). A video with one mood needs one piece, as long as the video (up to 240 seconds; longer videos loop it).
   - **Credits**: one total, made of narration words (1 credit per word), each piece of music (`estimate_credits` with feature `music` and its `duration_seconds`), each sound to generate (feature `sound-effect`, times how many) and the isolation, if any.
   - **Check before showing it**: save the narration (with the `text` of each line), dialogue, quiet beats, music, the probe `events` and `"auto_effects": true` (or the hand placed `effects`) as `plan.json` and run `node <scripts>/plan_check.mjs --plan "<temp>/plan.json" --duration <seconds>`. It reports the voice coverage, the longest stretch with no voice, the words per second of every line and the narration credits, and warns about a long silent stretch, a line that describes the picture, a line that is too fast or too slow for its slot, an event with no sound effect, and music that leaves a gap. Fix what it warns about, then show the plan with its coverage and the total credits.
4. **Get the sound kit.** One sound per event gives 150 unrelated noises. A kit gives a vocabulary: a small, dry sound for each kind of thing that happens, in many variants, each knowing where it meets the picture. Three ways to get one, best first.
   - **Reuse one.** The kit lives in a `sfx-kit` folder beside the video unless the user names another. If a `kit.json` is already there, use it and do nothing else. It costs nothing and it makes this video sound like the last one, which is what a house style is. Say which kit you used.
   - **A made library (best for a new kit).** SFX Kit is 320 CC0 sounds built for exactly this, with a recorded sync point, level and rate range for every one. Clone it once, anywhere stable:

     ```
     git clone --depth 1 https://github.com/wyzowl/sfx-kit
     node <scripts>/sfx_kit.mjs --mode import --from "<sfx-kit>" --kit "<kit>"
     ```

     The import reads its catalogue and writes our `kit.json` against the files where they lie. Nothing is copied, nothing is generated, no credits, no ffmpeg. The sounds keep their own sync points, so nothing has to guess where they land, and their own levels, so the mixer leaves them alone. It is about 120 MB and CC0, so no attribution is needed.
   - **Generate one (fallback).** When no library is available. Every sound is charged, so a whole kit is expensive: `node <scripts>/sfx_kit.mjs --mode plan` lists 39 sounds with their prompts and lengths. Leave out the kinds this video does not use, put the cost of the rest (`estimate_credits` with feature `sound-effect`, times how many) in the plan, and wait for the yes in step 5. Then call `generate_sound_effect` for each (pass its `seconds`, never the default of 10), then `get_generated_audio`, and download each into `<kit>/raw/<id>.mp3` under the id the plan gives. Then `node <scripts>/sfx_kit.mjs --mode build --kit "<kit>" --raw "<kit>/raw"` trims the silence off the front, cuts each sound to its length, shapes its band and levels them alike. The generator always returns at least a second with a tail on it; played a hundred times that tail is a wash, so that step is not optional.
   - **Palettes.** With a library, a palette picks a softer or harder sound and nothing is processed, so there is nothing to build. With a generated kit, derive one per scene that needs its own colour: `node <scripts>/sfx_kit.mjs --mode palette --kit "<kit>" --palette sombre`.
5. **Make the sounds** only after the user agrees to the plan and the cost:
   - Narration is paid. Call `estimate_credits` for the isolation, count the words for the narration, tell the user the total with the music and effects in it, then `create_audio` for each line (or `create_audio_batch` for many lines) and check each until ready. Choose the voice with the user. Never make the same line twice.
   - `generate_sound_effect` for each background sound, and `generate_music` for each cue `music_brief.mjs` wrote, passing its `prompt` and `seconds` with `instrumental` true. Then `get_generated_audio` until ready. Both use credits, so make each one once. The effects themselves come from the kit in step 4, not from here. Background sounds up to 30 seconds are repeated smoothly to fill their scene.
6. **Download the audio** into a temporary folder with `curl -L -o "<temp>/<name>.mp3" "<audio_url>"`. The links can be signed and temporary: do not print them more than needed. Check each file is not empty.
7. **Build the cue sheet**, which decides what is actually heard:

   ```
   node <scripts>/cue_sheet.mjs --events "<temp>/probe.json" --plan "<temp>/plan.json" \
     --kit "<kit>" --duration <seconds> --out "<temp>/cues.json"
   ```

   **Optionally, lock the effects to the music.** The brief stated a tempo, so nothing has to work it out, but the model may not have held it. Check each music cue and snap only where it did:

   ```
   node <scripts>/beat_grid.mjs --audio "<temp>/music1.mp3" --bpm 80 --out "<temp>/beats1.json"
   ```

   Add `start` and `end` to each grid, put them in one list, and pass it as `--beats`. A cue moves at most 70 ms, and only onto a grid the music confirmed, so a held pad or a tempo the model ignored leaves every cue where the picture put it. Snapping to the wrong grid is worse than not snapping, so it fails closed. The report says how many moved.

   It gives every event a class, picks a variant that is never the file played before it, moves the pitch and the level a little, pans it to where the thing appeared, stretches a drawing sound to the length of the drawing, and then thins what is left: one lead per moment, the rest under it or not at all. It prints how many cues it made, how they split by class, the busiest second and how much of the video has no effect in it. Run `plan_check.mjs` again with `--cues "<temp>/cues.json"` and fix what it warns about.

8. **Write `timeline.json`** in the temporary folder and run the mix:

   ```
   node <scripts>/mix_timeline.mjs --video "<video>" --timeline "<temp>/timeline.json"
   ```

   ```json
   {
     "cues_file": "<temp>/cues.json",
     "tracks": [
       { "kind": "dialogue", "file": "<temp>/voice.wav", "spans_file": "<temp>/dialogue_spans.json" },
       { "kind": "voice", "file": "<temp>/line1.mp3", "start": 5.0, "end": 8.0 },
       { "kind": "ambience", "file": "<temp>/wind.mp3", "start": 0, "end": 40, "fade_in": 1, "fade_out": 1 },
       { "kind": "sfx", "file": "<temp>/thud.mp3", "start": 7.5, "volume": 0.8 },
       { "kind": "music", "file": "<temp>/calm.mp3", "start": 0, "end": 40, "crossfade": 2 },
       { "kind": "music", "file": "<temp>/warm.mp3", "start": 40, "end": 90 }
     ],
     "duck_db": 6,
     "keep_video_audio": false
   }
   ```

   For a voice, `start` and `end` are the scene's slot. The script trims the silence, keeps the line out of the dialogue, speeds a line up by at most 7% if it is a little long, lets it run into the gap after it, starts it a little earlier, or moves it up to 1.5 s into a free gap. If a line still does not fit it says so in `warnings`, with how much room it needs and which dialogue it runs into: tell the user which line, and offer to shorten the text (never cut it yourself) or move it.
9. **Tell the user** where the new file is: `<video name>-soundtrack.mp4` beside the original. Mention the warnings. If the result needs changes (louder voice, quieter music, different timing), change the timeline and run again with `--out` for a new name. Mixing again costs nothing, as the audio is already made. Ask before deleting the temporary files, and only then delete them (including the frames folder you made in the user's folder).
10. **Offer to save it to the project**, only if the voice was made in Listen2it: `create_upload` with purpose `video_save`, then `save_video_to_project` (see the `merge-audio-into-video` skill, step 6). Ask first, as it uploads the finished video once.

## Choosing the palette, the ban list and the music

These are decided from the subject and the pictures, never asked for.

**Palette per part.** Look at what the contact sheets show first, then at what the summary says the
part is about:

| What the part shows | Palette |
|---|---|
| maps, documents, history, archive footage, anything about the past | `paper` |
| charts, data, interfaces, product, anything technical | `clean` |
| people, communities, personal stories, anything warm | `warm` |
| conflict, pressure, a situation getting worse | `tense` |
| loss, cost, consequence, an ending | `sombre` |
| onboarding, a light promo, anything cheerful | `playful` |

A video with one subject throughout needs one palette, and that is a fine answer. Where two fit,
take the one that matches the part's place in the story: an opening is rarely `sombre` and a
closing about human cost never `playful`.

**The ban list is a default, not a request.** When a video is about real violence, death, illness,
disaster or crime, put this on every scene without being asked:

```json
"avoid": ["gunfire", "gunshot", "explosion", "blast", "screams"]
```

Add to it where the subject warrants: a medical explainer bans `bone`, `squelch` and `drill`; a
video about a crash bans `crash` and `siren`. The point is that the sound must not re-enact what
the video is about. Say in one line that you did it, so the user can loosen it if they meant
something else. For a subject with no such weight, leave `avoid` out.

**Music comes from `music_brief.mjs`**, one cue per part, crossfaded, always instrumental:

```
node <scripts>/music_brief.mjs --parts "<temp>/parts.json" --plan "<temp>/plan.json"
```

A text-to-music model answers five questions whether you ask them or not: genre, mood,
instrumentation, tempo and production. Every one left open it answers with the most average choice,
which is why a line of prose like "sombre, very slow, low strings" comes back sounding like library
music. The script states all five in the plain caption language these models are trained on, and
works the tempo out from how busy the part is, which `scene_split.mjs` already measured. A still
palette stays still: `sombre` barely speeds up however busy the screen gets.

Give `generate_music` the `prompt` and `seconds` it returns, with `instrumental` true. It warns when
a part is longer than the 240 s one piece can be: split that part into two cues rather than letting
a shorter piece loop under it, which is audible.

## Story videos

For an AI-made story or episode with many short shots:

- **Ask before writing the plan**: a 1 to 3 line synopsis, the names of the characters (you can see them but not name them), the tone, the narrator voice and the language.
- **Script rules**:
  - A storyteller voice, past tense, about 2.2 to 2.5 words per second.
  - Say what the picture cannot: feelings, why something matters. Do not caption what is on screen.
  - Lines may run across cuts but never over a character speaking.
  - Leave a few silent beats.
  - Mark an emotion on each line.
- **Sound rules**:
  - Music: one cue per act or change of mood (calm, then tense, then warm). The cues are crossfaded.
  - Sound effects come in two layers: a background sound for each scene, and single effects timed to actions you can see in the pictures.
  - Everything is lowered under speech, the characters' and the narrator's.

## Voice coverage

Often the only input is a short summary of the video. Write the narration from that summary and the pictures:

- Split the video into sections at the shots and events. Give each section a word budget from its length (about 2.3 words per second) and write one line, or a few, for it.
- Aim for the voice to cover about 70% of the video unless the user asks for less. The plan shows the coverage and the credits so the user can lower them.
- Leave headroom on the pace. A line that `plan_check.mjs` puts near the fast end of its range comes out faster still once it is made, and then it has to be sped up to fit. Aim at about 2.3 words per second, not at the ceiling.
- Keep silence for a reason: at a change of section, after a strong moment, and at the ending. Mark those in `plan.json` as `quiet_beats`. A stretch of more than 10 seconds with no voice and no marked quiet beat is a gap to fill.
- The pace is not always 2.3 words per second. Make the first line, measure its real speed (the Listen2it English voice is about 3.3 words per second, Hindi and other languages differ), and size every line to its slot at that speed. Tell the user the real coverage, not only what `plan_check` says.
- For a language other than English (for example Hindi in Devanagari): keep the terms people say in English (UPI, QR code, brand names), show an English translation beside each line in the plan so the user can check it, choose a voice of that language (`list_voices` with the language code), and check the lines for describing the picture by hand, because `plan_check`s picture-word warnings only work for English.
- Use the summary for the facts, the pictures only for the order and the pace (where a part starts and ends). Do not invent facts the summary does not give. If a part of the video is not in the summary, say less or leave a quiet beat. Never fill it by describing what is shown.

## What the narration says

The viewer can already see the screen. The voice is there to explain, not to caption.

- Never say what is on screen. Not what appears ("a black flag filled the screen"), not its colour, shape or position, not "we see", "here is" or "the map shows", and not text that is already written on screen.
- Say what the picture cannot: the cause, the consequence, why it mattered, what came before or after, what people felt. A good line still makes sense with the picture turned off.
- Test each line: if a viewer could learn it by looking, cut it and say what it means instead. "A black flag filled the screen" becomes "As the group gained ground, fear spread faster than its fighters."
- Use only what the summary or the user told you. If you do not know what it means, say nothing there.
- Put the text of each line in `plan.json` (`text`). `plan_check.mjs` warns when a line describes the picture. Fix every warning before showing the plan.

## Sound effects: the kit and the cue sheet

Three things decide what a viewer hears, and they are kept apart on purpose: the probe says **when** something happened and what kind of movement it was, the plan says **what** it is and which scene it belongs to, and `cue_sheet.mjs` decides **which sound**, how loud and how wide.

**Classes.** A change gets one of: `pop_in`, `slide_in`, `draw_on`, `grow`, `fade_in`, `text_type`, `count_tick`, `emphasis`, `impact`, `exit`, `camera_move`, `transition_wipe`, `transition_cut`, or `none` for silence. With no rule, the `motion` the probe found decides, so a plan with no rules at all still sounds right in kind. Rules are for what the pictures tell you and the detector cannot: that this screen is a chart, that this moment is heavy.

**Write rules, not cues.** Look at the event sheets and write `event_classes` in `plan.json`. Matched top down, last match wins, so put the broad rule first and correct single moments after it:

```json
{
  "scenes": [
    { "start": 0, "end": 58, "mood": "reflective", "palette": "paper", "avoid": ["gunfire", "explosion"] },
    { "start": 58, "end": 275, "mood": "sombre", "palette": "sombre" }
  ],
  "event_classes": {
    "rules": [
      { "scene": 1, "motion": "pop", "class": "pop_in" },
      { "range": [45, 52], "motion": "draw", "class": "draw_on" },
      { "at": 12.4, "class": "impact" },
      { "at": 198.0, "class": "none" }
    ]
  }
}
```

A rule can match on `scene`, `range`, `at` (with an optional `near`, default 0.2 s), `motion`, `type` and `size`.

**`none` is a real choice.** An explainer where every movement makes a noise is as tiring as one where nothing does. The cue sheet aims to leave a quarter to two thirds of the seconds with no effect in them at all, and `plan_check.mjs` says when it has not.

**Palettes.** Each scene names one. It sets the level, how busy the layer may get, and which classes do not belong there at all: `sombre` drops `pop_in` and `emphasis`, `playful` drops `impact`. With a library kit it also picks a softer or harder sound from the class, which is always better than filtering one; it only does that where enough sounds are left to vary between, so a preference never turns into two files repeating. Pick by what the scene shows and how it should feel: `paper` for maps and documents, `clean` for charts and product, `warm` for people, `tense` for pressure, `sombre` for consequence, `playful` for light promos.

**The `avoid` list is enforced.** A scene about real violence can say `"avoid": ["gunfire", "explosion", "screams"]`, and the cue sheet refuses to place a sound described with any of those words. Put it in the scene, not in a note to yourself.

**What happens without you.** Every sound lands by its hit, not by the start of its file. A variant is never the one played before it. The pitch and the level move a little each time, from the event time, so a re-run is identical. A drawing sound is stretched to the length of the drawing. A moment with five changes in it plays one at full level, two under it, and drops the rest. A pop next to a transition is dropped. None of this needs a setting.

**By hand.** An `sfx` track in `tracks` still works and still lands where you put it, for the one moment that deserves something the kit does not have.

## Timeline options

| Field | Meaning |
|---|---|
| `kind` | `dialogue`, `voice`, `ambience`, `sfx` or `music` |
| `file` | Path of the audio file (for `dialogue` it can be the video itself when its sound is clean) |
| `start` | Seconds into the video. Needed for voice and sfx. Music and ambience start at 0 unless given |
| `end` | Voice: the end of the slot the line must fit. Ambience and music: where it stops |
| `spans`, `spans_file` | Dialogue only: where the speech is, as `[{start, end}]` or a file made by `--mode spans` |
| `volume` | 0 to 4, default 1 |
| `fade_in`, `fade_out` | Seconds. Ambience defaults to 0.5 each |
| `crossfade` | Music cue only: seconds it blends into the cue before it, default 2 |
| `duck_under_speech` | Sound effect only: lower it under speech. On by default when there is a dialogue track |
| `duck_db` | How far the music drops while someone speaks, default 8 (ambience 4, effects 4) |
| `music_lufs`, `voice_lufs`, `ambience_lufs`, `target_lufs` | Loudness targets, defaults -24, -16, -34, -16. The music sits 8 LU under the voice in the gaps and about 16 under it while someone speaks |
| `keep_video_audio`, `video_volume` | Keep the video's own sound under the new tracks |
| `pan` | Sound effect only: -1 to 1, where it sits across the picture. A balance, never a boost |
| `pitch` | Sound effect only: semitones, -12 to 12 |
| `stretch` | Sound effect only: a speed, 0.5 to 2. Under 1 makes the sound longer |
| `hit` | Sound effect only: seconds into the file where it meets the picture. Given, nothing measures it |
| `match_peak` | Sound effect only, default true. False leaves the sound's own level alone, for a library that is already levelled |
| `cues_file`, `cues` | The cue sheet from `cue_sheet.mjs`, as a path or a list. These are added to `tracks` |
| `auto_effects` | The older, simpler way: `{ "events_file": "<temp>/probe.json", "sounds": { "transition": ..., "large": ..., "medium": ..., "small": ... }, "lead": 0.04 }`. One effect per event, chosen by size alone. Use a kit and a cue sheet instead unless you have a reason not to |

Music or background sound shorter than its slot is repeated. The picture is copied untouched when it is H.264 or H.265, otherwise it is re-encoded. A timeline can hold up to 120 tracks, enough for a three minute story. The mix is set to the target loudness in two passes, and the result lists `levels`: the measured loudness of the finished file and how far the music sits under the voice. Sound effects are matched in loudness before mixing, so `volume` on an effect is relative to that.

## Rules

- Never upload the video, and never send it to any tool or website, except when the user asks to save the finished mp4 to their Listen2it project (step 8). The only other thing that may leave the computer is the sound for voice isolation, after a yes.
- Never overwrite a file. If the script says the output exists, pick another name with `--out`.
- Do not run ffmpeg yourself with other commands unless a script fails and the user agrees.
- If a script prints an error, show it in plain words. Do not retry in a loop.
- Do not start paid work (narration, isolation, music, generated sound effects) before the user has agreed to the plan and the cost. Each paid call happens once per line or recording.
- Do not print signed audio links more than needed.

## Not covered here

Transcripts, captions, reframing, and music that is cut to the beat of the scenes. Speech spans from the probe are a guess; the clean voice gives better ones. The Listen2it Studio does captions and reframing on the server.
