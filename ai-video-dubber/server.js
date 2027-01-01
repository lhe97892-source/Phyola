import express from 'express';
import multer from 'multer';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const app = express();
const PORT = process.env.PORT || 10000;
const upload = multer({ dest: tmpdir(), limits: { fileSize: 300 * 1024 * 1024, fieldSize: 30 * 1024 * 1024 } });
app.use(express.json({ limit: '20mb' }));
app.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); next(); });
app.use(express.static('public', { etag: false, lastModified: false, maxAge: 0 }));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'AI Video Dubber', mode: 'browser-local-transcription-and-export', apiKeyRequired: false }));

function run(command, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error(command + ' အလုပ်လုပ်ချိန် ၂ မိနစ်ကျော်သွားပါသည်။ ဗီဒီယိုဖိုင်ကို ပြန်ရွေးပြီး ထပ်စမ်းပါ။'));
    }, timeoutMs);
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-6000); });
    child.on('error', error => finish(reject, error));
    child.on('close', code => code === 0
      ? finish(resolve)
      : finish(reject, new Error(err.slice(-1800) || command + ' failed (exit ' + code + ')')));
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
  } finally { tts.close(); }
}

// Split long transcripts into safe, readable pieces. Prefer sentence and word
// boundaries; fall back to a hard character boundary for languages without spaces.
function splitTranslationText(value, maxLength = 400) {
  const remaining = String(value || '').trim();
  if (!remaining) return [];
  const chunks = [];
  let rest = remaining;
  while (rest.length > maxLength) {
    let cut = -1;
    const window = rest.slice(0, maxLength + 1);
    for (const marker of ['။', '？', '?', '！', '!', '။', '.', '，', ',', '、', ';', '၊', ' ']) {
      const at = window.lastIndexOf(marker);
      if (at > maxLength * 0.55 && at > cut) cut = at + marker.length;
    }
    if (cut < maxLength * 0.4) cut = maxLength;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

// Retry temporary rate limits and upstream network errors before switching providers.
async function fetchTranslation(url, options = {}, timeoutMs = 18000) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get('retry-after'));
        if (attempt < 2) {
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10000)
            : [2500, 6000][attempt];
          await new Promise(resolve => setTimeout(resolve, waitMs));
          continue;
        }
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, [1500, 4000][attempt]));
    }
  }
  throw lastError || new Error('ဘာသာပြန်ဝန်ဆောင်မှုကို ချိတ်ဆက်မရပါ။');
}

// Translate one short piece using the configured private endpoint or public fallbacks.
async function translateOne(text) {
  const appsScriptUrl = process.env.GOOGLE_APPS_SCRIPT_URL;
  if (appsScriptUrl) {
    const response = await fetch(appsScriptUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: [text] }), signal: AbortSignal.timeout(60000)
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
      url.searchParams.set('client', 'gtx'); url.searchParams.set('sl', 'auto');
      url.searchParams.set('tl', 'my'); url.searchParams.set('dt', 't'); url.searchParams.set('q', text);
      const response = await fetchTranslation(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 18000);
      if (!response.ok) throw new Error('Google Translate HTTP ' + response.status);
      const data = await response.json();
      const translated = Array.isArray(data?.[0]) ? data[0].map(part => part?.[0] || '').join('') : '';
      if (!translated) throw new Error('Google Translate returned empty text');
      return { translated, language: String(data?.[2] || 'unknown') };
    },
    async () => {
      const url = new URL('https://api.mymemory.translated.net/get');
      url.searchParams.set('q', text); url.searchParams.set('langpair', 'autodetect|my');
      const response = await fetchTranslation(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 18000);
      if (!response.ok) throw new Error('MyMemory HTTP ' + response.status);
      const data = await response.json();
      const translated = String(data?.responseData?.translatedText || '');
      if (!translated || data?.responseStatus && Number(data.responseStatus) !== 200) throw new Error(data?.responseDetails || 'MyMemory returned empty text');
      const decoded = translated.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
      return { translated: decoded, language: String(data?.responseData?.match || 'autodetect') };
    },
    async () => {
      const response = await fetchTranslation('https://translate.astian.org/translate', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ q: text, source: 'auto', target: 'my', format: 'text' })
      }, 25000);
      if (!response.ok) throw new Error('LibreTranslate HTTP ' + response.status);
      const data = await response.json();
      const translated = String(data?.translatedText || '').trim();
      if (!translated) throw new Error('LibreTranslate returned empty text');
      return { translated, language: 'auto' };
    }
  ];
  const errors = [];
  for (const provider of providers) {
    try { return await provider(); } catch (error) { errors.push(error.message || String(error)); }
  }
  throw new Error('ဘာသာပြန်ဝန်ဆောင်မှုများက ယာယီကန့်သတ်ထားခြင်း သို့မဟုတ် ချိတ်ဆက်မရခြင်း ဖြစ်နေပါသည်။ အချိန်အနည်းငယ်နားပြီး ပြန်စမ်းပါ။ ' + errors.join(' / '));
}

app.post('/api/translate', async (req, res) => {
  const texts = req.body?.texts;
  if (!Array.isArray(texts) || !texts.length || texts.length > 100) return res.status(400).json({ error: 'ဘာသာပြန်မည့်စာသားများ မမှန်ကန်ပါ။' });
  try {
    const translations = [];
    let detectedLanguage = 'unknown';
    for (const value of texts) {
      const original = String(value || '').trim();
      if (!original) { translations.push(''); continue; }
      const pieces = splitTranslationText(original);
      const translatedPieces = [];
      for (const piece of pieces) {
        const result = await translateOne(piece);
        translatedPieces.push(result.translated);
        if (detectedLanguage === 'unknown' && result.language) detectedLanguage = result.language;
      }
      translations.push(translatedPieces.join(' '));
    }
    res.json({ translations, detectedLanguage });
  } catch (error) {
    console.error('Translation error:', error);
    res.status(502).json({ error: 'မြန်မာဘာသာပြန်မရပါ။ ခဏနားပြီး ပြန်စမ်းပါ။ ' + (error.message || '') });
  }
});

app.post('/api/tts', async (req, res) => {
  const segments = req.body?.segments;
  if (!Array.isArray(segments) || !segments.length || segments.length > 80) return res.status(400).json({ error: 'အသံပြောင်းမည့် စာပိုဒ်များ မမှန်ကန်ပါ။' });
  try {
    const clips = new Array(segments.length); let next = 0; let failed = null;
    const worker = async () => {
      while (true) {
        const index = next++; if (index >= segments.length || failed) return;
        const segment = segments[index]; const text = String(segment?.text || '').trim();
        if (!text) { clips[index] = null; continue; }
        if (text.length > 1200) { failed = new Error('အသံဖန်တီးမည့် စာပိုဒ်တစ်ခု အလွန်ရှည်နေပါသည်။'); return; }
        const voice = segment.voice === 'male' ? 'my-MM-ThihaNeural' : 'my-MM-NilarNeural';
        try { clips[index] = { start: Math.max(0, Number(segment.start) || 0), audio: await synthesize(text, voice) }; }
        catch (error) { failed = new Error('မြန်မာအသံဖန်တီးမှု အပိုင်း ' + (index + 1) + ' တွင် မအောင်မြင်ပါ။ ' + (error.message || 'TTS connection failed')); return; }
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

app.post('/api/extract-audio', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ဗီဒီယိုဖိုင် မရရှိပါ။' });
  const wavPath = req.file.path + '.wav';
  try {
    await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', req.file.path, '-vn', '-threads', '1', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', wavPath], 120000);
    res.download(wavPath, 'speech.wav', async () => { await rm(req.file.path, { force: true }); await rm(wavPath, { force: true }); });
  } catch (error) {
    await rm(req.file.path, { force: true }); await rm(wavPath, { force: true });
    res.status(422).json({ error: 'MP4 ထဲမှ အသံထုတ်မရပါ။ ' + (error.message || '') });
  }
});

app.post('/api/render', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ဗီဒီယိုဖိုင် မရရှိပါ။' });
  let dir;
  try {
    const clips = JSON.parse(req.body?.clips || '[]');
    if (!Array.isArray(clips) || !clips.length || clips.length > 80) throw new Error('အသံအပိုင်းများ မမှန်ကန်ပါ။');
    dir = await mkdtemp(join(tmpdir(), 'myanmar-dub-'));
    const source = join(dir, 'source.mp4'); const output = join(dir, 'result.mp4');
    await writeFile(source, await readFile(req.file.path));
    const filters = []; const labels = []; const args = ['-y', '-i', source];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i]; if (!clip?.audio) continue;
      const audioPath = join(dir, 'voice' + i + '.mp3');
      await writeFile(audioPath, Buffer.from(clip.audio, 'base64')); args.push('-i', audioPath);
      const label = 'a' + i; const delay = Math.max(0, Math.round((Number(clip.start) || 0) * 1000));
      filters.push('[' + (labels.length + 1) + ':a]adelay=' + delay + '|' + delay + ',aresample=48000[' + label + ']'); labels.push('[' + label + ']');
    }
    if (!labels.length) throw new Error('မြန်မာအသံဖိုင် မရှိပါ။');
    filters.push(labels.join('') + 'amix=inputs=' + labels.length + ':duration=longest:normalize=0,alimiter=limit=0.95[dub]');
    args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', '[dub]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output);
    await run('ffmpeg', args);
    res.download(output, 'myanmar-dubbed.mp4', async () => { await rm(req.file.path, { force: true }); if (dir) await rm(dir, { recursive: true, force: true }); });
  } catch (error) {
    await rm(req.file.path, { force: true }); if (dir) await rm(dir, { recursive: true, force: true });
    console.error('Render error:', error); res.status(500).json({ error: 'MP4 ပြုလုပ်မရပါ။ ' + (error.message || '') });
  }
});

app.post('/api/dub', upload.single('video'), async (req, res) => {
  if (req.file) await rm(req.file.path, { force: true });
  return res.status(410).json({ error: 'ယခု App သည် iPad Browser အတွင်းတွင် အဓိကလုပ်ဆောင်ပါသည်။' });
});

app.listen(PORT, '0.0.0.0', () => console.log('AI Video Dubber listening on ' + PORT));
