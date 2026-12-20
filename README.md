# Blockout

**Free, open-source B-roll, archive and graphics assistant for Premiere, Resolve and Final Cut.**

Blockout reads your script, finds material for each moment, and builds a draft timeline you finish yourself. It does not generate footage or images. It does the legwork (searching your B-roll, gathering archive, filling in your templates, placing clips) and leaves the creative decisions to you.

There is no subscription and no account. If you want an AI model to read the script, you plug in your own key, or run a free local model. Without any AI it still works, using keyword matching.

> Status: early. Version 0.3 added the presenter track and 0.4 a new window, several picks per spot, YouTube links and paid libraries. The rest of this page still describes the 0.2 planner, which is being replaced step by step (see the brief).

## New in 0.5

- **A viewer you can play.** The cut plays with picture and sound, straight through every join. Space plays and pauses, Up and Down jump between cuts, Left and Right step a frame. Subtitles show on the picture, and so does whatever covers the presenter.
- **A proper timeline.** Each piece shows frames from its clip and its waveform. The playhead can be dragged anywhere. Split (S), Trim start (Q), Trim end (W) and Delete sit above the timeline and act at the playhead.
- **Choice of sound.** Hear the camera or the prompter mic, or the clean or raw voiceover.
- **PiPrompter folders fill themselves in.** Choose the folder and Blockout lists the cut-down, synced timeline, subtitles, script and footage it found, and saves the draft to a Blockout folder inside it. The last session opens again when Blockout starts.
- **File pickers remember** the last folder you used.
- Camera proxies (Sony `S03`, or a `Proxy` folder beside the clip) are used for smoother playback when they exist.

## New in 0.4

- **A new window.** Setup sits in a panel on the left, the timeline along the bottom with a ruler, a cursor you can drag, a zoom slider (or Ctrl and the mouse wheel) and Fit, and the details of whatever you select in the middle.
- **Several picks per spot.** Tick every candidate you might use. The first goes on the cover track. The others are stacked on tracks above it at the same place, switched off, so you can try them in your editor. Only ticked items are downloaded. "Find more" searches again with your own words and adds to the candidates.
- **YouTube, as links only.** Blockout never downloads from YouTube. Without a key you get one link per spot that opens the search on YouTube. With your own free YouTube Data API key you get the videos themselves as links. A ticked link goes on the marker and in the rights report, flagged to check the rights.
- **More libraries, on your own key.** Pexels (free photos and video), Getty Images and Shutterstock. Paid libraries give watermarked previews, flagged "licence needed" in the rights report: you buy the licence from the library and relink. Keys are stored encrypted on your computer and sent only to that library.

Not yet checked against the real services: the Pexels, Getty, Shutterstock and YouTube key searches are written from their documentation and tested with canned replies, because no keys were available. The Library of Congress is currently turning away automated searches.

## Presenter track (new in 0.3)

The presenter track is the spine of your timeline: your pieces to camera, cut down in Blockout before anything goes over them.

- **From PiPrompter:** under *Presenter track*, choose the session folder (the one with `session_<date>.json` and the Cutdown XML, after Conform in Autocue Edit). Each chosen take becomes a piece, named as PiPrompter named it ("Line 4 take 1"), with its camera sound and the prompter mic linked. The words under it come from PiPrompter's take timings, so nothing is transcribed.
- **From a synced timeline:** choose an AnySync or Premiere XML instead. Its first video track becomes the presenter track, with its linked sound. If a captions file (.srt) timed to that timeline is chosen under *Your files*, it becomes the subtitles.

Then cut it down:

| To | Do this |
|---|---|
| Reorder | Drag a piece left or right, or select it and press Alt+Left or Alt+Right |
| Trim | Drag either end of a piece. Everything after it closes up. Ends snap to the gaps between words |
| Trim to a word | Click a word in the panel below the timeline, then *Start here* or *End here* |
| Nudge | The In and Out buttons move a piece's ends by a frame or a second |
| Split | Click in a piece (or on a word) to place the cursor, then press S |
| Delete | Select a piece and press Delete |
| Undo, redo | Ctrl+Z, Ctrl+Y (or Ctrl+Shift+Z) |

Orange lines on the presenter track mark jump cuts: a cut between two pieces from the same camera where the picture does not carry on. Fixing them (angle switch or punch-in) is the next step.

**Build the draft timeline** writes `<session>_Blockout.xml`, an FCP7 sequence of the cut as it stands, with picture and sound linked, and `<session>_Blockout.srt`, its subtitles. Plan the draft still works on top: it plans from the words under the cut.

From the command line:

```
node bin/blockout.js --session "D:\Autocue\autocue_2026-12-04_01-43-42" --out D:\Draft
node bin/blockout.js --presenter synced.xml --script synced.srt --out D:\Draft
```

## What it does

Every feature is a switch. Nothing runs unless you turn it on.

| Switch | What happens |
|---|---|
| **Search my B-roll folder** | Finds clips in your own footage by file name, folder name and notes files. Runs on your computer. |
| **Find archive pictures and film** | Searches Wikimedia Commons, Library of Congress, NASA and the Internet Archive. Records source, licence and credit for every result. |
| **Suggest shots for me to film** | Where nothing existing fits, adds a marker and a line in a shot list. |
| **Fill in my graphics templates** | Picks one of your templates for dates, names and figures, and works out the text. |

You then review the plan on Blockout's own timeline. Each proposal is a block on a track (graphics, B-roll and archive, shots to film) above your script. Drag a block to move it, drag its ends to make it cover more or less, swap candidates, edit text, or delete it. Then build:

- `..._Blockout.xml`: FCP7 XML timeline. If you gave it your synced timeline (for example from AnySync), your tracks are untouched and Blockout adds a B-roll/archive track and a graphics track above, with a marker on every choice explaining why and listing alternatives.
- `rights_report.csv`: every archive item with source page, licence as stated by the source, and credit.
- `shot_list.csv`: the shots to film.
- `graphics.csv`: the text for each template.
- `archive/`: the downloaded archive pictures.

## Install on Windows

Download `Blockout-Setup-x.y.z.exe` from the [latest release](https://github.com/sleeypyshoes/Blockout/releases/latest) and run it. It installs for your user only (no admin needed) and adds Blockout to the Start menu and the desktop.

The installer is not code-signed yet, so Windows SmartScreen may say it is from an unknown publisher: choose **More info**, then **Run anyway**.

**Updates are automatic.** Blockout checks for a new release when it starts and every few hours, downloads it in the background, and installs it the next time you close Blockout. A green "Restart to update" button appears in the top bar if you want it straight away. Your settings and keys are kept.

## Run from source

You need [Node.js](https://nodejs.org) 20 or newer.

```
npm install
npm start
```

1. **Script or captions.** Best: export captions as `.srt` from the sequence you are cutting (Premiere: Text panel > Captions > Export to SRT file. Resolve: Timeline > Create Subtitles from Audio, then export). A plain `.txt` script also works, with timings estimated from reading speed.
2. **Synced timeline** (optional). In Premiere: File > Export > Final Cut Pro XML.
3. Switch on what you want, press **Plan the draft**, review, then **Build the draft timeline**.
4. Import the XML into your edit. In Premiere: File > Import.

Try it with the files in `sample/`.

### Making your B-roll searchable

Blockout matches words, so names matter: `B-roll/Factory/soldering closeup.mp4` is found by "soldering" and "factory". For clips with camera names like `C0012.MP4`, put a text file with the same name next to it (`C0012.txt`) containing a description.

### Graphics templates

Put your templates in a folder. Video and picture files (a lower third `.mov` with alpha, a title card `.png`) are placed on the timeline. `.mogrt` and `.aep` templates cannot travel through an XML file, so you get a marker and the text to paste. Add a `templates.json` to describe them (see `sample/templates/templates.json`).

### AI providers

Under **AI helper** choose Claude, OpenAI, Gemini, a local model through Ollama, or any OpenAI-compatible service. Only the text of your script (and your template names) is sent. Footage and file names are not. Keys are kept on your computer, encrypted with the system keychain where one exists.

### Command line

```
node bin/blockout.js --script sample/microprocessors.srt --broll sample/broll --templates sample/templates --film --archive --out draft
```

## Honest limits in phase one

- B-roll search is by words, not by looking at the pictures. Visual search is the next big step.
- Archive stills are downloaded and placed. Archive film from the Internet Archive is given as a link on a marker for you to fetch.
- Licence text is what the source states. Check it before you publish or deliver.
- B-roll goes on the timeline as video only, taking the middle of each clip.
- No transcription built in yet. Use your edit suite's own captions export.
- Final Cut Pro users need to convert the FCP7 XML (for example with SendToX) for now.

## Releasing (maintainers)

1. Bump `version` in `package.json` and commit.
2. `npm run dist:win` builds `dist/Blockout-Setup-<version>.exe` and `latest.yml` to try locally.
3. `gh release create v<version> dist/Blockout-Setup-<version>.exe dist/Blockout-Setup-<version>.exe.blockmap dist/latest.yml --title "Blockout <version>" --notes "..."`. Installed copies pick it up from `latest.yml`.

## Development

```
npm test          # engine tests, run offline with canned archive replies and a sample PiPrompter session
npm run package:win
```

The engine is in `src/core` and has no dependence on the app window, so it can be reused elsewhere.

MIT licence.
