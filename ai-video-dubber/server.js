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
app.use(express.static('public'));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'AI Video Dubber', apiKeyConfigured: Boolean(process.env.OPENAI_API_KEY) }));

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let err = '';
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(err.slice(-1800) || command + ' failed')));
  });
}

async function openAITranscribe(audioPath) {
  const form = new FormData();
  const bytes = await readFile(audioPath);
  form.append('file', new Blob([bytes], { type: 'audio/mpeg' }), 'audio.mp3');
  form.append('model', 'gpt-4o-transcribe-diarize');
  form.append('response_format', 'diarized_json');
  form.append('chunking_strategy', 'auto');
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY },
    body: form
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || 'Speech recognition failed');
  return data;
}

async function translateToMyanmar(text) {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.TRANSLATION_MODEL || 'gpt-4o-mini',
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'Translate the supplied spoken dialogue into natural, conversational Burmese (Myanmar). Preserve meaning, names, emotion and intent. Return only the Burmese translation. Do not add explanations.' },
        { role: 'user', content: text }
      ]
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || 'Myanmar translation failed');
  return String(data.choices?.[0]?.message?.content || '').trim();
}

async function synthesize(text, voice, outPath) {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 15000, synthesisTimeoutMs: 60000 });
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = await tts.toStream(text);
    await pipeline(audioStream, createWriteStream(outPath));
  } finally {
    tts.close();
  }
}

app.post('/api/dub', upload.single('video'), async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    if (req.file) await rm(req.file.path, { force: true });
    return res.status(503).json({ error: 'Server မှာ OPENAI_API_KEY မထည့်ရသေးပါ။ Render Environment မှာ API key ထည့်ရန်လိုပါတယ်။' });
  }
  if (!req.file) return res.status(400).json({ error: 'ဗီဒီယိုဖိုင်ကို အရင်ရွေးပါ။' });
  const work = await mkdtemp(join(tmpdir(), 'myanmar-dub-'));
  const input = join(work, 'input' + (extname(req.file.originalname).toLowerCase() || '.mp4'));
  const audio = join(work, 'source.mp3');
  const output = join(work, 'dubbed.mp4');
  try {
    await pipeline(createReadStream(req.file.path), createWriteStream(input));
    await run('ffmpeg', ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audio]);
    const transcript = await openAITranscribe(audio);
    const segments = (transcript.segments || []).filter(s => s.text?.trim() && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end)) && Number(s.end) > Number(s.start));
    if (!segments.length) throw new Error('စကားပြောသံ မတွေ့ပါ။ အသံပါတဲ့ ဗီဒီယိုကို စမ်းကြည့်ပါ။');
    const speakerIds = [...new Set(segments.map(s => s.speaker || 'speaker_1'))];
    const voiceMap = {};
    speakerIds.forEach((id, index) => {
      voiceMap[id] = req.body?.['voice_' + id] === 'male' ? 'my-MM-ThihaNeural'
        : req.body?.['voice_' + id] === 'female' ? 'my-MM-NilarNeural'
        : index % 2 === 0 ? 'my-MM-NilarNeural' : 'my-MM-ThihaNeural';
    });
    const tracks = [];
    const report = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const originalText = String(seg.text).trim();
      const translated = await translateToMyanmar(originalText);
      if (!translated) continue;
      const clip = join(work, 'voice-' + i + '.mp3');
      await synthesize(translated, voiceMap[seg.speaker || 'speaker_1'], clip);
      tracks.push({ path: clip, start: Math.max(0, Number(seg.start)) });
      report.push({ speaker: seg.speaker || 'speaker_1', source: originalText, burmese: translated, start: seg.start, end: seg.end });
    }
    if (!tracks.length) throw new Error('မြန်မာအသံဖိုင် မထုတ်နိုင်ပါ။');
    const args = ['-y', '-i', input];
    tracks.forEach(t => args.push('-i', t.path));
    const filters = tracks.map((t, i) => '[' + (i + 1) + ':a]adelay=' + Math.round(t.start * 1000) + '|' + Math.round(t.start * 1000) + ',aresample=48000[a' + i + ']').join(';');
    filters.push(tracks.map((_, i) => '[a' + i + ']').join('') + 'amix=inputs=' + tracks.length + ':duration=longest:normalize=0,alimiter=limit=0.95[dub]');
    args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', '[dub]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-shortest', output);
    await run('ffmpeg', args);
    const info = await stat(output);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', 'attachment; filename="myanmar-dubbed-' + randomUUID().slice(0, 8) + '.mp4"');
    res.setHeader('Content-Length', info.size);
    res.setHeader('X-Dub-Segments', String(report.length));
    await pipeline(createReadStream(output), res);
  } catch (error) {
    console.error('Dubbing error:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message || 'ဗီဒီယိုပြုလုပ်ရာတွင် အမှားရှိနေသည်။' });
    else res.destroy(error);
  } finally {
    await rm(req.file.path, { force: true }).catch(() => {});
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
});

app.listen(PORT, '0.0.0.0', () => console.log('AI Video Dubber listening on ' + PORT));
