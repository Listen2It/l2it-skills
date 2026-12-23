# Skills for working on your own video

Two optional skills let the assistant work on a video file that is on your own
computer, with your own ffmpeg. The video is never uploaded. You do not need them for
anything else in Listen2it.

| Skill                    | What it does                                                                 |
| ------------------------ | ---------------------------------------------------------------------------- |
| `merge-audio-into-video` | Puts a voiceover, dub or music you made onto your video file                 |
| `soundtrack-video`       | Adds narration, sound effects and music to your video, mute or with dialogue |

## Do you need them?

If your video is up to 100 MB, no. Ask the assistant to put the audio on the video and
it gives you an upload link (the `merge_audio_into_video` tool). Use the skills for
bigger files, or when you would rather the video stayed on your computer.

## What they need

- An assistant that can run commands on your computer: Claude Code, or Claude desktop
  with file access. A plain browser chat on claude.ai cannot reach your video, so the
  skills cannot work there.
- [ffmpeg](https://ffmpeg.org/download.html) and ffprobe, a full build that can write H.264
  video (it includes `libx264`). The usual installs below are.
- Node 18 or newer, for both skills.
- The Listen2it connector added and signed in. Add it in Claude under **Settings, Connectors, Add custom connector** with the Listen2it server URL.

You do not have to set these up by hand. The first time a skill runs, the assistant
checks this computer and tells you what is missing, then offers to install it. It only
installs after you say yes. If you would rather do it yourself:

| Computer | ffmpeg                       | Node                                     |
| -------- | ---------------------------- | ---------------------------------------- |
| Windows  | `winget install Gyan.FFmpeg` | `winget install OpenJS.NodeJS.LTS`       |
| macOS    | `brew install ffmpeg`        | the installer from https://nodejs.org    |
| Linux    | `sudo apt install ffmpeg`    | the installer from https://nodejs.org    |

On a Mac without Homebrew, download ffmpeg and ffprobe from a macOS build linked on
https://ffmpeg.org/download.html and put both files in a folder called `.listen2it/bin`
in your home folder. The skills look there. They also find ffmpeg in a folder named by
the `LISTEN2IT_FFMPEG_DIR` setting, and right after a Windows or Homebrew install,
before Claude is restarted. Node needs a restart of Claude to be found.

To check a computer by hand, run `node scripts/check_setup.mjs` from either skill's
folder. It says `Ready`, or what is missing and how to install it.

## Install in Claude (web or desktop)

1. Open the **Releases** page of this repository, and download both files:
   `merge-audio-into-video.zip` and `soundtrack-video.zip`. Or build them yourself with
   `npm run package`, which writes them to `dist/skills/`.

2. Open **Settings**, find **Skills** (under Capabilities, or Customize, depending on
   your version) and turn on **Code execution** if it is off.
3. **Upload** each zip and switch the skill on.

Do not unzip first. Each zip has the skill's folder at the top, which is what the
upload expects.

## Install in Claude Code

This repository is a plugin marketplace, so Claude Code installs both skills from
GitHub in one step (Claude Code 2.1.275 or later):

```
/plugin install listen2it --marketplace Listen2It/l2it-skills
```

On an older Claude Code, add the marketplace first:

```
/plugin marketplace add Listen2It/l2it-skills
/plugin install listen2it@listen2it-skills
```

Updates arrive with `/plugin marketplace update listen2it-skills`. Start a new session
after installing.

Without the plugin, you can still unzip each release file into your skills folder, so
you end up with `~/.claude/skills/soundtrack-video/SKILL.md` and
`~/.claude/skills/merge-audio-into-video/SKILL.md`. On Windows the folder is
`%USERPROFILE%\.claude\skills\`.

## Check it works

Say:

> Add narration and music to the video in my Downloads folder called demo.mp4.

The assistant should say it is using the soundtrack skill, look at the video, and
propose a plan before it makes anything. If it offers an upload link instead, the
skill is not installed or the assistant cannot run commands.

## Privacy

Only audio files and a few small still pictures taken from your video are looked at.
The video itself stays where it is. If your video already has speech and the old music
has to be removed, the assistant asks before it sends only the sound for voice
isolation, which uses credits.
