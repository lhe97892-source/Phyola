import express from 'express';
import multer from 'multer';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

const app = express();
const PORT = process.env.PORT || 10000;
const upload = multer({ dest: tmpdir(), limits: { fileSize: 300 * 1024 * 1024 } });
app.use(express.json({ limit: '4mb' }));
// Prevent Safari from retaining the previous API-driven page after deployments.
app.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); next(); });
app.use(express.static('public', { etag: false, lastModified: false, maxAge: 0 }));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'AI Video Dubber', mode: 'browser-local-transcription-and-export', apiKeyRequired: false }));

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let err = '';
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(err.slice(-1800) || command + ' failed')));
  });
}

async function synthesize(text, voice) {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 15000, synthesisTimeoutMs: 60000 });
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = await tts.toStream(text);
    const chunks = [];
    for await (const chunk of audioStream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('base64');
  } finally {
    tts.close();
  }
}

// Speech recognition and translation run in the user's browser. This endpoint
// only creates the Burmese voice clips; it does not receive the original video.
app.post('/api/tts', async (req, res) => {
  const segments = req.body?.segments;
  if (!Array.isArray(segments) || !segments.length || segments.length > 80) {
    return res.status(400).json({ error: 'အသံပြောင်းမည့် စာပိုဒ်များ မမှန်ကန်ပါ။' });
  }
  try {
    const clips = [];
    for (const segment of segments) {
      const text = String(segment?.text || '').trim();
      if (!text) continue;
      if (text.length > 1200) return res.status(400).json({ error: 'စာပိုဒ်တစ်ခု အလွန်ရှည်နေပါသည်။' });
      const voice = segment.voice === 'male' ? 'my-MM-ThihaNeural' : 'my-MM-NilarNeural';
      clips.push({ start: Math.max(0, Number(segment.start) || 0), audio: await synthesize(text, voice) });
    }
    res.json({ clips });
  } catch (error) {
    console.error('TTS error:', error);
    res.status(502).json({ error: 'မြန်မာအသံထုတ်မရပါ။ ခဏနားပြီး ပြန်စမ်းပါ။ ' + (error.message || '') });
  }
});

// Legacy endpoint retained for backward compatibility; it is no longer used by the app.
app.post('/api/dub', upload.single('video'), async (req, res) => {
  if (req.file) await rm(req.file.path, { force: true });
  return res.status(410).json({ error: 'ယခု App သည် iPad Browser အတွင်းတွင် အဓိကလုပ်ဆောင်ပါသည်။' });
});

app.listen(PORT, '0.0.0.0', () => console.log('AI Video Dubber listening on ' + PORT));
