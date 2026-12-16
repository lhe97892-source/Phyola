# AI Story Studio

Burmese mobile-first storyboarding app for iPad Safari.

## Features
- Ask AI to write a Burmese story from a title or short idea, then split it into editable scenes.
- Write your own story and split it into editable scenes.
- Create a character bible with fixed appearance and clothing.
- Select which characters appear in each scene.
- Generate a separate 9:16 character image for each selected character.
- The first generated portrait is reused as a visual reference for later scenes featuring that character.
- Save the project in the browser and download generated images.

## Image generation backend
The Node server exposes:
- `GET /health` — service and provider status.
- `POST /generate-story` — writes a Burmese 6–8 scene story with Gemini text generation.
- `POST /generate-image` — generates a 9:16 image with Gemini and returns a data URL.

Set `GEMINI_API_KEY` as a private Render environment variable. The default image model is `gemini-3.1-flash-image`; optionally set `GEMINI_IMAGE_MODEL` to another supported Gemini image model. Story writing defaults to `gemini-2.5-flash`; optionally set `GEMINI_TEXT_MODEL`. Never put the API key in the browser or commit it to GitHub.

Image generation is not guaranteed to be free. Check Google's current pricing and account limits before use. Render's free web service may sleep when idle.

## Render deployment
A separate blueprint file is provided at repository root: `render-ai-story-studio.yaml`. It intentionally does not replace the existing `render.yaml`, which belongs to another project.

When creating a Render Blueprint, select `render-ai-story-studio.yaml` as the Blueprint Specification file. Add the `GEMINI_API_KEY` environment variable when prompted. The service uses `ai-story-studio/` as its root directory and serves the app and API from one Node web service.
