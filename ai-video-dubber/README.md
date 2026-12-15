# AI Video Dubber (Myanmar)

Standalone app lives in this folder so it does not replace the existing StreamHub Mya service.

## Deploy on Render
1. Create a **new** Web Service using repository `lhe97892-source/Phyola`.
2. Select branch: `ai-video-dubber`.
3. Set **Root Directory** to `ai-video-dubber`.
4. Runtime: **Docker**. Render will use this folder's Dockerfile.
5. Add environment variable `OPENAI_API_KEY` in Render. Never put the key in browser code or commit it to GitHub.
6. Deploy. Open the Render URL to use the app.

## What it does
- Extracts audio from the uploaded video.
- Uses OpenAI transcription with speaker labels.
- Translates each spoken segment into conversational Burmese.
- Generates Burmese speech using Microsoft Edge neural voices (Nilar / Thiha).
- Places each dubbed segment at its original timestamp and exports MP4 with the original video stream unchanged and original audio removed.

## Important
- API usage may incur charges. Set billing/usage limits in your OpenAI account.
- Current speaker diarization uses `gpt-4o-transcribe-diarize`, which OpenAI has announced will be shut down on 2027-02-26. Replace it with a supported diarization provider before that date.
- Voice gender is assigned alternately by detected speaker order as a starting default; it is not a reliable gender classifier. The source code can be extended with per-speaker controls.
- This initial version is intended for short test clips. Longer videos can take several minutes and may require larger server resources.
- Microsoft Edge neural TTS is an online service and may be subject to service availability and usage policies.
