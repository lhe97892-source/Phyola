import express from 'express';
import multer from 'multer';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

const app = express();
const PORT = process.env.PORT || 10000;
const upload = multer({ dest: tmpdir(), limits: { fileSize: 300 * 1024 * 1024, fieldSize: 30 * 1024 * 1024 } });
app.use(express.json({ limit: '20mb' }));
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

// Translate detected source languages into Burmese. Try Google first, then MyMemory
// as a fallback because free public translation endpoints can be temporarily unavailable.
async function translateOne(text) {
  // A user-owned Google Apps Script endpoint avoids shared Render-IP rate limits.
  const appsScriptUrl = process.env.GOOGLE_APPS_SCRIPT_URL;
  if (appsScriptUrl) {
    const response = await fetch(appsScriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: [text] }),
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) throw new Error('ကိုယ်ပိုင် Google ဘာသာပြန်စနစ် HTTP ' + response.status);
    const data = await response.json();
    const translated = String(data?.translations?.[0] || '');
    if (!translated) throw new Error(data?.error || 'ကိုယ်ပိုင် Google ဘာသာပြန်စနစ်မှ စာမရပါ။');
    return { translated, language: String(data?.detectedLanguage || 'auto') };
  }

  const providers = [
    async () => {
      const url = new URL('https://translate.googleapis.com/translate_a/single');
      url.searchParams.set('client', 'gtx');
      url.searchParams.set('sl', 'auto');
      url.searchParams.set('tl', 'my');
      url.searchParams.set('dt', 't');
      url.searchParams.set('q', text);
      const response = await fetch(url, { signal: AbortSignal.timeout(18000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!response.ok) throw new Error('Google Translate HTTP ' + response.status);
      const data = await response.json();
      const translated = Array.isArray(data?.[0]) ? data[0].map(part => part?.[0] || '').join('') : '';
      if (!translated) throw new Error('Google Translate returned empty text');
      return { translated, language: String(data?.[2] || 'unknown') };
    },
    async () => {
      const url = new URL('https://api.mymemory.translated.net/get');
      url.searchParams.set('q', text);
      url.searchParams.set('langpair', 'autodetect|my');
      const response = await fetch(url, { signal: AbortSignal.timeout(18000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!response.ok) throw new Error('MyMemory HTTP ' + response.status);
      const data = await response.json();
      const translated = String(data?.responseData?.translatedText || '');
      if (!translated || data?.responseStatus && Number(data.responseStatus) !== 200) {
        throw new Error(data?.responseDetails || 'MyMemory returned empty text');
      }
      const decoded = translated
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#(\\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
      return { translated: decoded, language: String(data?.responseData?.match || 'autodetect') };
    },
    async () => {
      // LibreTranslate is an independent fallback when Google/MyMemory rate-limit Render.
      const response = await fetch('https://translate.astian.org/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ q: text, source: 'auto', target: 'my', format: 'text' }),
        signal: AbortSignal.timeout(25000)
      });
      if (!response.ok) throw new Error('LibreTranslate HTTP ' + response.status);
      const data = await response.json();
      const translated = String(data?.translatedText || '').trim();
      if (!translated) throw new Error('LibreTranslate returned empty text');
      return { translated, language: 'auto' };
    }
  ];
  const errors = [];
  for (const provider of providers) {
    try { return await provider(); }
    catch (error) { errors.push(error.message || String(error)); }
  }
  throw new Error('Google နှင့် MyMemory ဘာသာပြန်ဝန်ဆောင်မှု နှစ်ခုလုံး မရနိုင်ပါ။ ' + errors.join(' / '));
}

app.post('/api/translate', async (req, res) => {
  const texts = req.body?.texts;
  if (!Array.isArray(texts) || !texts.length || texts.length > 100) {
    return res.status(400).json({ error: 'ဘာသာပြန်မည့်စာသားများ မမှန်ကန်ပါ။' });
  }
  try {
    // Send the whole batch in one request to the user's own Google Apps Script.
    if (process.env.GOOGLE_APPS_SCRIPT_URL) {
      const cleanTexts = texts.map(value => String(value || '').trim());
      if (cleanTexts.some(value => value.length > 450)) throw new Error('စာပိုဒ်တစ်ခု အလွန်ရှည်နေပါသည်။');
      const response = await fetch(process.env.GOOGLE_APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts: cleanTexts }),
        signal: AbortSignal.timeout(60000)
      });
      if (!response.ok) throw new Error('ကိုယ်ပိုင် Google ဘာသာပြန်စနစ် HTTP ' + response.status);
      const data = await response.json();
      if (!Array.isArray(data?.translations) || data.translations.length !== cleanTexts.length) {
        throw new Error(data?.error || 'ကိုယ်ပိုင် Google ဘာသာပြန်စနစ်မှ ရလဒ်မပြည့်စုံပါ။');
      }
      return res.json({ translations: data.translations, detectedLanguage: data.detectedLanguage || 'auto' });
    }
    const translations = [];
    let detectedLanguage = 'unknown';
    for (const value of texts) {
      const text = String(value || '').trim();
      if (!text) { translations.push(''); continue; }
      if (text.length > 450) throw new Error('စာပိုဒ်တစ်ခု အလွန်ရှည်နေပါသည်။');
      const result = await translateOne(text);
      translations.push(result.translated);
      if (detectedLanguage === 'unknown' && result.language) detectedLanguage = result.language;
    }
    res.json({ translations, detectedLanguage });
  } catch (error) {
    console.error('Translation error:', error);
    res.status(502).json({ error: 'မြန်မာဘာသာပြန်မရပါ။ ခဏနားပြီး ပြန်စမ်းပါ။ ' + (error.message || '') });
  }
});

// Speech recognition and translation run in the user's browser. This endpoint
// only creates the Burmese voice clips; it does not receive the original video.
app.post('/api/tts', async (req, res) => {
  const segments = req.body?.segments;
  if (!Array.isArray(segments) || !segments.length || segments.length > 80) {
    return res.status(400).json({ error: 'အသံပြောင်းမည့် စာပိုဒ်များ မမှန်ကန်ပါ။' });
  }
  try {
    const clips = new Array(segments.length);
    let next = 0;
    let failed = null;
    // Synthesize a few clips at once so a long video does not wait
    // for every Edge TTS connection in sequence.
    const worker = async () => {
      while (true) {
        const index = next++;
        if (index >= segments.length || failed) return;
        const segment = segments[index];
        const text = String(segment?.text || '').trim();
        if (!text) {
          clips[index] = null;
          continue;
        }
        if (text.length > 1200) {
          failed = new Error('စာပိုဒ်တစ်ခု အလွန်ရှည်နေပါသည်။');
          return;
        }
        const voice = segment.voice === 'male' ? 'my-MM-ThihaNeural' : 'my-MM-NilarNeural';
        try {
          const audio = await synthesize(text, voice);
          clips[index] = { start: Math.max(0, Number(segment.start) || 0), audio };
        } catch (error) {
          failed = new Error('မြန်မာအသံဖန်တီးမှု အပိုင်း ' + (index + 1) + ' တွင် မအောင်မြင်ပါ။ ' + (error.message || 'TTS connection failed'));
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, segments.length) }, () => worker()));
    if (failed) throw failed;
    res.json({ clips: clips.filter(Boolean) });
  } catch (error) {
    console.error('TTS error:', error);
    res.status(502).json({ error: 'မြန်မာအသံထုတ်မရပါ။ အင်တာနက်ချိတ်ဆက်မှုကို စစ်ပြီး ပြန်စမ်းပါ။ ' + (error.message || '') });
  }
});

// Extract audio on the server so iPad Safari does not need to download/run FFmpeg WASM.
app.post('/api/extract-audio', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ဗီဒီယိုဖိုင် မရရှိပါ။' });
  const wavPath = req.file.path + '.wav';
  try {
    await run('ffmpeg', ['-y', '-i', req.file.path, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', wavPath]);
    res.download(wavPath, 'speech.wav', async () => {
      await rm(req.file.path, { force: true });
      await rm(wavPath, { force: true });
    });
  } catch (error) {
    await rm(req.file.path, { force: true });
    await rm(wavPath, { force: true });
    res.status(422).json({ error: 'MP4 ထဲမှ အသံထုတ်မရပါ။ ' + (error.message || '') });
  }
});

// Render the final MP4 on the server; no FFmpeg/WASM download on iPad.
app.post('/api/render', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ဗီဒီယိုဖိုင် မရရှိပါ။' });
  let dir;
  try {
    const clips = JSON.parse(req.body?.clips || '[]');
    if (!Array.isArray(clips) || !clips.length || clips.length > 80) throw new Error('အသံအပိုင်းများ မမှန်ကန်ပါ။');
    dir = await mkdtemp(join(tmpdir(), 'myanmar-dub-'));
    const source = join(dir, 'source.mp4');
    const output = join(dir, 'result.mp4');
    await writeFile(source, await readFile(req.file.path));
    const filters = [];
    const labels = [];
    const args = ['-y', '-i', source];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      if (!clip?.audio) continue;
      const audioPath = join(dir, 'voice' + i + '.mp3');
      await writeFile(audioPath, Buffer.from(clip.audio, 'base64'));
      args.push('-i', audioPath);
      const label = 'a' + i;
      const delay = Math.max(0, Math.round((Number(clip.start) || 0) * 1000));
      filters.push('[' + (labels.length + 1) + ':a]adelay=' + delay + '|' + delay + ',aresample=48000[' + label + ']');
      labels.push('[' + label + ']');
    }
    if (!labels.length) throw new Error('မြန်မာအသံဖိုင် မရှိပါ။');
    filters.push(labels.join('') + 'amix=inputs=' + labels.length + ':duration=longest:normalize=0,alimiter=limit=0.95[dub]');
    args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', '[dub]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output);
    await run('ffmpeg', args);
    res.download(output, 'myanmar-dubbed.mp4', async () => {
      await rm(req.file.path, { force: true });
      if (dir) await rm(dir, { recursive: true, force: true });
    });
  } catch (error) {
    await rm(req.file.path, { force: true });
    if (dir) await rm(dir, { recursive: true, force: true });
    console.error('Render error:', error);
    res.status(500).json({ error: 'MP4 ပြုလုပ်မရပါ။ ' + (error.message || '') });
  }
});

// Legacy endpoint retained for backward compatibility; it is no longer used by the app.
app.post('/api/dub', upload.single('video'), async (req, res) => {
  if (req.file) await rm(req.file.path, { force: true });
  return res.status(410).json({ error: 'ယခု App သည် iPad Browser အတွင်းတွင် အဓိကလုပ်ဆောင်ပါသည်။' });
});

app.listen(PORT, '0.0.0.0', () => console.log('AI Video Dubber listening on ' + PORT));
