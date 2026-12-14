import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { GoogleGenerativeAI } from '@google/generative-ai';
import ffmpegPath from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
app.use(cors({ origin: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(process.cwd(), 'public')));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.GEMINI_API_KEY;

function requireKey(_req, res, next) {
  if (!API_KEY) return res.status(503).json({ error: 'Server တွင် GEMINI_API_KEY မသတ်မှတ်ရသေးပါ။' });
  next();
}

async function extractWav(videoBytes) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mm-dubber-'));
  const input = path.join(dir, 'input-video');
  const output = path.join(dir, 'audio.wav');
  try {
    await writeFile(input, videoBytes);
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, ['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-t', '900', '-f', 'wav', output]);
      let err = '';
      child.stderr.on('data', d => { err += d.toString(); });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(err.slice(-1200) || 'ffmpeg exit ' + code)));
    });
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function parseJson(text) {
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last < first) throw new Error('AI မှ JSON စာသား မရရှိပါ။');
  return JSON.parse(text.slice(first, last + 1));
}

app.get('/api/health', (_req, res) => res.json({ ok: true, apiKeyConfigured: Boolean(API_KEY) }));

app.post('/api/transcribe-translate', requireKey, upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ဗီဒီယိုဖိုင် မရရှိပါ။' });
  try {
    const wav = await extractWav(req.file.buffer);
    if (wav.length > 18 * 1024 * 1024) return res.status(413).json({ error: 'အသံဖိုင်ကြီးလွန်းနေပါသည်။' });
    const genAI = new GoogleGenerativeAI(API_KEY);
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
    const prompt = 'Identify the language or languages spoken in this video automatically. It may be ANY language (for example Chinese, English, Thai, Japanese, Korean, Hindi, or others). Transcribe the actual spoken words in their original language, then translate every spoken segment into natural, clear Burmese (Myanmar language). Burmese must be the target language for every segment regardless of the source language. Preserve meaning, names, tone, and conversational context; do not leave the translation in the original language. Return ONLY valid JSON in this exact shape: {"segments":[{"start":0.0,"end":2.4,"speaker":"speaker 1","source":"original-language transcript","burmese":"မြန်မာဘာသာပြန်"}]}. Times are seconds from the beginning. Keep segments chronological and concise enough to match the speaker timing. Do not invent speech. Omit music and sound effects. If there is no intelligible speech, return {"segments":[]}.';
    const result = await model.generateContent([
      { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } },
      { text: prompt }
    ]);
    const parsed = parseJson(result.response.text());
    if (!Array.isArray(parsed.segments)) throw new Error('AI ရလဒ်တွင် segments မပါဝင်ပါ။');
    const segments = parsed.segments.map((s, i) => ({
      id: i + 1,
      start: Math.max(0, Number(s.start) || 0),
      end: Math.max(Number(s.start) || 0, Number(s.end) || (Number(s.start) || 0) + 2),
      speaker: String(s.speaker || 'speaker ' + (i + 1)),
      source: String(s.source || ''),
      burmese: String(s.burmese || ''),
      voice: /female|woman|girl/i.test(String(s.speaker || '')) ? 'Kore' : 'Puck'
    }));
    res.json({ ok: true, segments, note: 'အချိန်အမှတ်အသားများကို ပြန်စစ်ဆေးပါ။' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'ဘာသာပြန်မအောင်မြင်ပါ: ' + err.message });
  }
});

app.post('/api/tts', requireKey, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    const voiceName = String(req.body?.voiceName || 'Kore');
    const allowed = new Set(['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir']);
    if (!text) return res.status(400).json({ error: 'အသံထုတ်ရန် စာသားမရှိပါ။' });
    if (text.length > 1200) return res.status(400).json({ error: 'စာသားသည် စာလုံး ၁၂၀၀ ထက် မကျော်ရပါ။' });
    const genAI = new GoogleGenerativeAI(API_KEY);
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash-preview-tts' });
    const result = await model.generateContent({
      contents: [{ role: 'user', parts: [{ text: 'Read this exact Burmese text naturally. Do not translate, add, or omit words: ' + text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: allowed.has(voiceName) ? voiceName : 'Kore' } } }
      }
    });
    const part = result.response.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
    if (!part) throw new Error('TTS audio data မရရှိပါ။');
    res.json({ ok: true, mimeType: part.inlineData.mimeType || 'audio/pcm;rate=24000', audioBase64: part.inlineData.data });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'မြန်မာအသံထုတ်မရပါ: ' + err.message });
  }
});

app.listen(PORT, () => console.log('Myanmar Dubber backend listening on ' + PORT));
