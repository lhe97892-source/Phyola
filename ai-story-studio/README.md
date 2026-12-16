# AI Story Studio

Mobile-first Burmese AI storyboarding prototype for iPad Safari.

## Current prototype
- Write a story and split it into editable scenes by paragraphs.
- Create a character bible with fixed face/hair/body/clothing descriptions and voice assignment.
- Generate reusable photorealistic 9:16 image prompts per scene.
- Edit/reorder content manually, add/delete scenes, save locally in the browser, export script as TXT.
- Browser speech preview works only if the device/browser exposes a Burmese speech voice.

## Important limitations
This prototype does not yet generate actual AI images or downloadable Burmese AI voice files. Those require a server-side image-generation provider and Burmese TTS provider. Configure provider keys only as server environment variables; never put secret keys in the browser. The UI deliberately does not claim that media was generated when no provider is connected.

## Render Static Site deployment
Create a new **Static Site** in Render using this repository:
- Branch: `ai-story-studio`
- Root Directory: `ai-story-studio`
- Build Command: leave empty
- Publish Directory: `.`

The app entry point is `index.html`.
