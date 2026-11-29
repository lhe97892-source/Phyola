# StreamHub TikTok LIVE Bridge (starter)

This deploy-ready starter exposes a small web dashboard, HTTP endpoints, and WebSocket chat events.

## Deploy on Render (phone-friendly)
1. Upload this project to a GitHub repository (the ZIP can be extracted on a computer; on mobile, GitHub upload may be limited).
2. In Render, choose **New → Blueprint**, connect the repository, and approve deployment of `render.yaml`.
3. Wait for deploy. Open the service URL. `/health` should return JSON with `ok: true`.
4. Use the hosted page to enter the TikTok LIVE username (without `@`) and connect. The page can display chat and test browser speech.

## API
- `GET /health` — status JSON
- `POST /connect` — JSON body `{ "username": "creator" }
- `POST /disconnect`
- WebSocket `/ws` — emits `status`, `comment`, and `error` JSON messages


## Local run
Requires Node.js 20+.
```bash
npm install
npm start
```
Open `http://localhost:3000`.


## Notes
- TikTok LIVE connection uses the unofficial `tiktok-live-connector` library. It may break if TikTok changes its protocol, and connection/signing requirements can vary. Do not assume stable or official support.
- The hosted dashboard is a bridge test page. StreamHub Creator Studio's 3D scene still needs its frontend WebSocket integration to use these events. That integration has not been completed in this starter.
- Browser speech synthesis is a demo and Burmese voice availability depends on the device/browser. This package does not store usernames or comments.
