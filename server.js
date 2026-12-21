import authRouter, { requireLogin } from './auth.js';
import express from 'express';
import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TikTokLiveConnection, WebcastEvent } from 'tiktok-live-connector';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const MYANMAR_TEXT = /[\u1000-\u109F\uAA60-\uAA7F]/u;
async function translateToMyanmar(text) {
  if (MYANMAR_TEXT.test(text)) return text;

  const url = 'https://api.mymemory.translated.net/get?q=' +
    encodeURIComponent(text) + '&langpair=en|my';

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error('ဘာသာပြန်ဝန်ဆောင်မှု ချိတ်ဆက်မရပါ');
  }

  const data = await response.json();
  const translated = String(
    data?.responseData?.translatedText || ''
  ).trim();

  if (!translated || Number(data?.responseStatus) !== 200) {
    throw new Error('မြန်မာဘာသာပြန်မရပါ');
  }

  return translated;
}
app.use(express.json());
app.use(authRouter);
let connection = null;
let activeUsername = '';
let connecting = false;
const clients = new Set();
const greetedMembers = new Set();
const viewerConversationHistory = new Map();
function getAvatarUrl(user = {}, event = {}) {
  const found = [];
  const seen = new Set();
  const directKeys = [
    'avatarUrl', 'profilePictureUrl', 'profile_picture_url',
    'profilePicture', 'avatarLarger', 'avatarLarge',
    'avatarMedium', 'avatarThumb', 'avatarThumbUrl'
  ];

  function scan(value, imageContext = false, depth = 0) {
    if (value == null || depth > 9) return;
    if (typeof value === 'string') {
      const url = value.replace(/\\u002F/g, '/').replace(/\\\//g, '/');
      if (imageContext && /^https?:\/\//i.test(url)) found.push(url);
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) scan(item, imageContext, depth + 1);
      return;
    }

    for (const [key, child] of Object.entries(value)) {
      const imageKey = /avatar|profile.?picture|picture|image|url.?list|uri/i.test(key);
      scan(child, imageContext || imageKey, depth + 1);
    }
  }

  for (const source of [user, event]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of directKeys) {
      if (source[key] != null) scan(source[key], true, 0);
    }
    scan(source);
  }

  return found.find(url => /^https?:\/\//i.test(url)) || '';
}

const dashboard = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StreamHub TikTok Bridge</title>
<style>body{font-family:system-ui;background:#10131b;color:#f3f5f9;margin:0;padding:18px}main{max-width:720px;margin:auto}h1{margin:.3em 0;color:#b9c8ff}p{color:#bac1d1}.card{background:#1b2130;padding:16px;border-radius:14px;margin:14px 0}input,button{font:inherit;padding:12px;border-radius:9px;border:0}input{width:min(60%,280px);background:#fff}button{background:#647cff;color:white;font-weight:700;margin:4px;cursor:pointer}.status{font-weight:700}.feed{height:52vh;overflow:auto;display:flex;flex-direction:column;gap:8px}.comment{background:#252d3f;padding:10px;border-radius:10px;overflow-wrap:anywhere}.who{color:#aebfff;font-weight:700}.muted{font-size:13px;color:#a8b1c3}</style>
<main><h1>StreamHub TikTok Bridge</h1><p>Test LIVE chat connection and browser voice from this page.</p><div class="card"><input id="user" placeholder="TikTok LIVE username (no @)" autocomplete="off">

<button id="connect">Connect</button>

<label>မြန်မာအသံ</label>

<select id="voice">
  <option value="my-MM-NilarNeural">အမျိုးသမီးအသံ - Nilar</option>
  <option value="my-MM-ThihaNeural">အမျိုးသားအသံ - Thiha</option>

</select>

<button id="test">မြန်မာအသံ စမ်းသပ်ရန်</button><button id="disconnect">Disconnect</button><!-- <button id="test">Test voice</button> --><p class="status" id="status">Disconnected</p><label><input id="speak" type="checkbox" checked style="width:auto"> Speak new comments</label><!-- <button id="test">Test voice</button> --><p class="muted">Browser voice is a test feature. For a LIVE overlay, StreamHub frontend must still be connected to this bridge.</p></div><div class="card">
  <button id="mute">🔇 အသံပိတ် / ဖွင့်</button>
  <button id="skip">⏭️ Comment ကျော်ရန်</button>
  <button id="clear">🗑️ Comment အကုန်ရှင်းရန်</button>
</div><div class="card feed" id="feed"></div></main>
<button id="testComment">Comment စမ်းသပ်ရန်</button>
<label>အသံအမြန်နှုန်း</label>
<select id="speed">
  <option value="0.75">ဖြည်းဖြည်း 0.75x</option>
  <option value="1" selected>ပုံမှန် 1x</option>
  <option value="1.25">မြန် 1.25x</option>
  <option value="1.5">မြန်မြန် 1.5x</option>
</select>
<script>
const status=document.getElementById('status'),feed=document.getElementById('feed'),speak=document.getElementById('speak');let ws;
const voiceSelect=document.getElementById('voice');
const speedSelect=document.getElementById('speed');
const speechQueue = [];
let isMuted = false;
let speaking = false;
let audioContext = null;
let activeSource = null;

document.getElementById('mute').onclick = () => {
  isMuted = !isMuted;

  if (isMuted) {
    speechQueue.length = 0;
    if (activeSource) {
      try { activeSource.stop(); } catch (e) {}
    }
  }

  document.getElementById('mute').textContent =
    isMuted ? '🔇 အသံပိတ်ထားသည်' : '🔊 အသံဖွင့်ထားသည်';
};

document.getElementById('skip').onclick = () => {
  if (activeSource) {
    try { activeSource.stop(); } catch (e) {}
  } else {
    speechQueue.shift();
    playNext();
  }
};

document.getElementById('clear').onclick = () => {
  speechQueue.length = 0;
  feed.innerHTML = '';

  if (activeSource) {
    try { activeSource.stop(); } catch (e) {}
  }
};
function say(text, el) {
  if (isMuted) return;
  if (speechQueue.length >= 20) speechQueue.shift();
  speechQueue.push({ text, el });
  playNext();
}

async function playNext() {
  if (isMuted || speaking || !speechQueue.length) return;
  speaking = true;
  const item = speechQueue.shift();

  try {
    const response = await fetch('/voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: item.text,
        voice: voiceSelect.value
      })
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'အသံထုတ်မရပါ');
    }

    const blob = await response.blob();
    const bytes = await blob.arrayBuffer();

    if (!audioContext) {
      const AudioContextClass =
        window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) {
        throw new Error('ဒီ Browser မှာ အသံဖွင့်စနစ် မရပါ');
      }
      audioContext = new AudioContextClass();
    }

    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    const audioBuffer = await audioContext.decodeAudioData(bytes);
    const source = audioContext.createBufferSource();
   activeSource = source;
    source.buffer = audioBuffer;
    source.playbackRate.value = Number(speedSelect.value || 1);
    source.connect(audioContext.destination);

    await new Promise(resolve => {
      source.onended = resolve;
      source.start(0);
    });

  } catch (error) {
    status.textContent = 'အသံဖတ်စနစ် အမှား: ' + error.message;
} finally {
    speaking = false;
    activeSource = null;
    if (!isMuted && speechQueue.length) playNext();
  }
}
function connectSocket(){
  if(ws && ws.readyState === 1) return;

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(protocol + '//' + location.host + '/ws');

  ws.onmessage = (e) => {
    const d = JSON.parse(e.data);

    if(d.type === 'status'){
      status.textContent = d.connected
        ? 'Connected: @' + d.username
        : 'Disconnected';

      status.style.color = d.connected ? '#73e6a0' : '#ffb3b3';
} else if(d.type === 'member'){
  const name = d.nickname || d.username || 'Viewer';
  const welcome = "မင်္ဂလာပါ " + name + " ရေ၊ StreamHub Mya LIVE မှ ကြိုဆိုပါတယ်။";
  const el = document.createElement('div');
  el.className = 'comment';
  el.textContent = '👋 ' + welcome;
  feed.prepend(el);

  if(speak.checked) say(welcome, el);
    } else if(d.type === 'comment'){
      const el = document.createElement('div');
      el.className = 'comment';

      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = '@' + d.username;

      const body = document.createElement('div');
      body.textContent = d.text;

      el.append(who, body);
      feed.prepend(el);

      if(speak.checked) say(d.text, el);

    } else if(d.type === 'error'){
      status.textContent = 'Error: ' + d.message;
    }
  };

  ws.onclose = () => {
    status.textContent = 'WebSocket ပြတ်တောက်သွားသည်';
  };
}
connectSocket();

document.getElementById('connect').onclick=async()=>{
  connectSocket();
  const username=document.getElementById('user').value.trim().replace(/^@/,'');

  if(!username){
    alert('Enter TikTok username');
    return;
  }

  status.textContent='Connecting…';

  try{
    const r=await fetch('/connect',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username})
    });

    const j=await r.json();
    if(!r.ok)throw Error(j.error||'Connection failed');

    status.textContent='Connected: @'+username;

  }catch(e){
    status.textContent='Connection failed: '+e.message;
  }
};

document.getElementById('disconnect').onclick=async()=>{
  await fetch('/disconnect',{method:'POST'});
  if(ws)ws.close();
  status.textContent='Disconnected';
  connectSocket();
};

document.getElementById('test').onclick = async () => {
  try {
    const AudioContextClass =
      window.AudioContext || window.webkitAudioContext;

    if (!audioContext) {
      audioContext = new AudioContextClass();
    }

    await audioContext.resume();

    say('မင်္ဂလာပါ။ StreamHub မြန်မာအသံ စမ်းသပ်ခြင်း ဖြစ်ပါတယ်။', null);
  } catch (error) {
    status.textContent = 'အသံဖွင့်ခွင့် အမှား: ' + error.message;
  }
};
document.getElementById('testComment').onclick = async () => {
  try {
    const AudioContextClass =
      window.AudioContext || window.webkitAudioContext;

    if (!audioContext) audioContext = new AudioContextClass();
    await audioContext.resume();

    const text = 'မင်္ဂလာပါ။ ဒါက StreamHub Comment စမ်းသပ်ခြင်း ဖြစ်ပါတယ်။';
    const el = document.createElement('div');
    el.className = 'comment';
    el.textContent = 'Test Viewer: ' + text;
    feed.prepend(el);

    if (speak.checked) say(text, el);
  } catch (error) {
    status.textContent = 'အသံဖွင့်ခွင့် အမှား: ' + error.message;
  }
};
</script></html>`;
app.get(['/login', '/signin'], (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="my">
<head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>StreamHub Mya</title>
<style>
body{font-family:Arial;background:#10131b;color:white;padding:25px}
main{max-width:400px;margin:60px auto;background:#1b2130;padding:24px;border-radius:16px}
input,button{box-sizing:border-box;width:100%;padding:14px;margin:8px 0;border:0;border-radius:9px;font-size:16px}
button{background:#647cff;color:white;font-weight:bold}
.register{background:#27364d}
</style>
</head>
<body>
<main>
<h2>🌙 StreamHub Mya</h2>
<p>ကိုယ်ပိုင်အကောင့်ဖြင့် ဝင်ရောက်ပါ</p>
<input id="username" placeholder="Username" autocomplete="username">
<input id="password" type="password" placeholder="Password" autocomplete="current-password">
<button onclick="auth('login')">Login ဝင်မည်</button>
<button class="register" onclick="auth('register')">အကောင့်အသစ်ဖွင့်မည်</button>
<p id="message"></p>
</main>
<script>
const tiktokUsername=new URLSearchParams(location.search).get('tiktok')||'';
async function auth(mode){
 const message=document.getElementById('message');
 message.textContent='ခဏစောင့်ပါ...';
 try{
  const response=await fetch('/'+mode,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({
    username:document.getElementById('username').value,
    password:document.getElementById('password').value
   })
  });
  const data=await response.json();
  if(!response.ok){
   message.textContent=data.error || 'မအောင်မြင်ပါ';
   return;
  }
  const nextPath=new URLSearchParams(location.search).get('next');
  location.href=nextPath==='/dog-motion' ? '/dog-motion' : '/studio/'+(tiktokUsername?'?tiktok='+encodeURIComponent(tiktokUsername):'');
 }catch(error){
  message.textContent='အင်တာနက်ချိတ်ဆက်မှုကို စစ်ဆေးပါ';
 }
}
</script>
</body>
</html>`);
});
  app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    connected: !!connection?.isConnected,
    username: activeUsername
  });
});

function broadcast(data) {
  const packet = JSON.stringify(data);
  for (const c of clients) {
    if (c.readyState === 1) c.send(packet);
  }
}
app.get('/', (_req, res) => {
  res.status(200).type('html').send(
    '<!doctype html><html lang="my"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StreamHub Mya</title><body style="font-family:system-ui;background:#10131b;color:white;padding:30px;text-align:center"><h2>🌙 StreamHub Mya</h2><p>အကောင့်ဝင်ရန် အောက်ကခလုတ်ကို နှိပ်ပါ</p><a href="/login" style="display:inline-block;padding:14px 24px;background:#647cff;color:white;border-radius:10px;text-decoration:none;font-weight:bold">Login ဝင်ရန်</a></body></html>'
  );
});

app.get(['/dog-motion', '/dog-motion/'], async (req, res) => {
  const cookieHeader = req.headers.cookie || '';
  const token = cookieHeader.split(';').map(part => part.trim())
    .find(part => part.startsWith('streamhub_session='))
    ?.slice('streamhub_session='.length);
  try {
    if (!token || !process.env.SESSION_SECRET) throw new Error('Login required');
    jwt.verify(token, process.env.SESSION_SECRET);
  } catch {
    return res.redirect('/login?next=%2Fdog-motion');
  }
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.sendFile(join(__dirname, 'dog-motion.html'));
  } catch (error) {
    console.error('Dog page error:', error);
    res.status(500).send('ခွေး AI စာမျက်နှာ ဖွင့်မရပါ။');
  }
});

app.get('/bridge', requireLogin, (_req, res) => {
  res.type('html').send(dashboard);
});
// StreamHub Mya PWA
app.get('/studio', requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

app.get('/studio/', requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

app.get('/studio/index.html', requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

app.get(['/gps-finder', '/gps-finder/'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(join(__dirname, 'gps-finder.html'));
});

app.get(['/secret-world-3d', '/secret-world-3d/'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(join(__dirname, 'secret-world-3d.html'));
});

app.get(['/secret-world', '/secret-world/'], requireLogin, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(join(__dirname, 'secret-world-live.html'));
});

app.get(['/laser', '/laser/'], requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'laser-live.html'));
});

app.get('/border-collie.glb', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('model/gltf-binary').sendFile(join(__dirname, 'border-collie.glb'));
});

app.get('/dog-bedroom.gif', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('gif').sendFile(join(__dirname, 'dog-bedroom.gif'));
});

app.get(['/dog-live', '/dog-live/'], requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'dog-live.html'));
});

app.get(['/tiktok-plotter', '/tiktok-plotter/'], requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'tiktok-plotter.html'));
});

app.get('/studio/live-stage.html', requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'live-stage.html'));
});

app.get('/studio/russia-live.html', requireLogin, (_req, res) => {
  res.sendFile(join(__dirname, 'russia-live.html'));
});

app.get('/studio/manifest.webmanifest', (_req, res) => {
  res.type('application/manifest+json')
    .sendFile(join(__dirname, 'manifest.webmanifest'));
});

app.get('/studio/sw.js', (_req, res) => {
  res.setHeader('Service-Worker-Allowed', '/studio/');
  res.type('application/javascript')
    .sendFile(join(__dirname, 'sw.js'));
});

app.get('/studio/icon.svg', (_req, res) => {
  res.type('image/svg+xml')
    .sendFile(join(__dirname, 'icon.svg'));
});
const server = app.listen(process.env.PORT || 3000, () => {
  console.log('StreamHub Bridge Started');
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/ws') {
    socket.destroy();
    return;
  }

  const cookieHeader = req.headers.cookie || '';
  const token = cookieHeader
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('streamhub_session='))
    ?.slice('streamhub_session='.length);

  try {
    if (!token || !process.env.SESSION_SECRET) {
      throw new Error('Login required');
    }
    req.user = jwt.verify(token, process.env.SESSION_SECRET);
  } catch {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  clients.add(ws);

  ws.send(JSON.stringify({
    type: 'status',
    connected: !!connection?.isConnected,
    username: activeUsername
  }));

  ws.on('close', () => {
    clients.delete(ws);
  });

  ws.on('error', (error) => {
    console.error('WebSocket error:', error);
    clients.delete(ws);
  });
});

app.post('/ai-reply', requireLogin, async (req, res) => {
  const text = String(req.body?.text || '').trim().slice(0, 350);
  const username = String(req.body?.username || 'မိတ်ဆွေ').trim().slice(0, 40);
  const dogName = String(req.body?.dogName || 'နှင်းဖြူ').trim().slice(0, 24);

  if (!text) return res.status(400).json({ error: 'Comment မရှိပါ' });
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({ error: 'OPENAI_API_KEY မရှိသေးပါ' });
  }

  try {
    const historyKey = username.toLowerCase();
    const history = viewerConversationHistory.get(historyKey) || [];
    const developerPrompt = [
      'You are ChatGPT-quality conversational intelligence embodied as ' + dogName + ', a friendly AI dog hosting a Burmese TikTok LIVE.',
      'Understand the meaning and intent of the exact viewer message before replying. Do not merely match keywords or guess from one familiar phrase.',
      'Understand natural Burmese, colloquial Burmese, regional expressions, phonetic spellings, spelling mistakes, omitted spaces, repeated letters, Burmese-English mixtures, English, emojis, jokes, teasing, questions, requests, and statements.',
      'Use the current comment and the recent conversation with this same viewer to resolve references such as "ဟိုဟာ", "အဲဒါ", "ဘာလို့လဲ", and follow-up questions. Do not confuse one viewer with another.',
      'Answer the actual question or react specifically to the statement. If a word has several meanings, use context; if there is not enough context, ask one short, natural Burmese clarification question. Never invent an interpretation.',
      'Speak in natural, grammatically correct conversational Burmese. Even if the viewer writes English, answer in Burmese. Do not translate the comment word-for-word and do not repeat it as the answer.',
      'Keep the spoken reply concise, usually one or two natural sentences. Vary wording naturally; avoid generic thanks, greetings, or repeated filler unless they fit the comment.',
      'Address the viewer as ' + username + ' only when it sounds natural; do not prepend their name mechanically to every reply.',
      'Stay in character as an AI dog. Be honest that you are an AI character; do not claim real-world experiences, senses, or actions.',
      'For requests to tell a joke or short story, create a brief original one. For unsafe or high-stakes questions, respond safely and briefly.',
      'Output only the exact Burmese reply to be spoken. No labels, analysis, quotation marks, markdown, or explanations.'
    ].join(' ');

    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-6.2-sol',
        reasoning: { effort: 'low' },
        input: [
          { role: 'developer', content: developerPrompt },
          ...history,
          { role: 'user', content: text }
        ],
        max_output_tokens: 180
      }),
      signal: AbortSignal.timeout(25000)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('AI reply API error:', response.status, data?.error?.message || '');
      return res.status(502).json({ error: 'AI ဝန်ဆောင်မှုက အဖြေမပေးနိုင်ပါ' });
    }

    const reply = (data.output || [])
      .flatMap(item => item.content || [])
      .filter(item => item.type === 'output_text')
      .map(item => item.text || '')
      .join('\n')
      .trim()
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .slice(0, 700);

    if (!reply || !/[\u1000-\u109F]/u.test(reply)) {
      console.error('AI reply was empty or not Burmese');
      return res.status(502).json({ error: 'သဘာဝကျသော မြန်မာအဖြေ မရရှိပါ' });
    }

    history.push(
      { role: 'user', content: text },
      { role: 'assistant', content: reply }
    );
    viewerConversationHistory.set(historyKey, history.slice(-12));

    if (viewerConversationHistory.size > 100) {
      const oldestKey = viewerConversationHistory.keys().next().value;
      viewerConversationHistory.delete(oldestKey);
    }

    res.json({ ok: true, reply });
  } catch (error) {
    console.error('AI reply error:', error);
    res.status(502).json({ error: 'AI ဖြေဆိုမှု ခဏတာမရနိုင်ပါ' });
  }
});

app.post('/voice', requireLogin, async (req, res) => {
  const rawText = String(req.body?.text || '').trim();

  if (!rawText) {
    return res.status(400).json({
      error: 'ဖတ်ရန်စာသား မရှိပါ'
    });
  }

  const voice =
    req.body?.voice === 'my-MM-ThihaNeural'
      ? 'my-MM-ThihaNeural'
      : 'my-MM-NilarNeural';

  let tts;

  try {
    const myanmarText = await translateToMyanmar(rawText.slice(0, 450));

    tts = new MsEdgeTTS({
      connectionTimeoutMs: 10000,
      synthesisTimeoutMs: 30000
    });

    await tts.setMetadata(
      voice,
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
    );

    const { audioStream } = await tts.toStream(myanmarText);

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');

    audioStream.on('error', (error) => {
      console.error('Voice error:', error);
      tts?.close();
      if (!res.headersSent) {
        res.status(502).json({
          error: 'မြန်မာအသံထုတ်မရပါ'
        });
      } else {
        res.destroy(error);
      }
    });

    audioStream.on('end', () => tts?.close());
    res.on('close', () => tts?.close());

    audioStream.pipe(res);

  } catch (error) {
    tts?.close();
    console.error('Voice error:', error);

    if (!res.headersSent) {
      res.status(502).json({
        error: String(error?.message || error)
      });
    }
  }
});

app.post('/connect', requireLogin, async (req, res) => {
  const username = String(req.body?.username || '')
    .replace(/^@/, '')
    .trim();

  if (!username) {
    return res.status(400).json({
      error: 'username is required'
    });
  }

  if (connecting) {
    return res.status(409).json({
      error: 'Connection attempt already in progress'
    });
  }

  connecting = true;

  try {
    if (connection) {
      try {
        await connection.disconnect();
      } catch {}
    }

    activeUsername = username;

    const options = {};

if (process.env.EULER_SIGN_API_KEY) {
  options.signApiKey = process.env.EULER_SIGN_API_KEY;
}

connection = new TikTokLiveConnection(username, options);

connection.on('connected', () => {
  greetedMembers.clear();
  broadcast({
    type: 'status',
    connected: true,
    username
  });
});

connection.on('disconnected', () => {
  broadcast({
    type: 'status',
    connected: false,
    username
  });
});

connection.on('error', (e) => {
  broadcast({
    type: 'error',
    message: String(e?.message || e)
  });
});

// Listen by the documented event name so the join event is not missed
// if the package's enum export changes between compatible versions.
connection.on(WebcastEvent.MEMBER, (event) => {
  console.log('TIKTOK MEMBER EVENT:', JSON.stringify(event));

  // Connector versions can expose the viewer either at event.user
  // or directly on the event object.
  const user = event?.user || event?.member?.user ||
    event?.member || event?.data?.user || event || {};
  const memberId = String(
    user?.uniqueId || event?.uniqueId ||
    user?.displayId || event?.displayId ||
    user?.userId || event?.userId || ''
  ).replace(/^@/, '').trim();

  if (!memberId || greetedMembers.has(memberId)) return;
  greetedMembers.add(memberId);

  const avatarUrl = getAvatarUrl(user, event);
  const nickname = String(
    user?.nickname || event?.nickname || user?.displayId ||
    event?.displayId || memberId
  ).trim();

  console.log('TIKTOK VIEWER JOIN DETECTED:', memberId, 'avatar:', avatarUrl ? 'found' : 'missing');

  broadcast({
    type: 'member',
    username: memberId,
    nickname,
    avatarUrl
  });
});

connection.on(WebcastEvent.LIKE, (event) => {
  const user = event?.user || {};
  const username = String(user.uniqueId || user.displayId || user.userId || '').trim();
  if (!username) return;
  const avatarUrl = getAvatarUrl(user, event);
  broadcast({
    type: 'like',
    username,
    nickname: user.nickname || username,
    avatarUrl,
    likeCount: Number(event?.likeCount || 1),
    totalLikeCount: Number(event?.totalLikeCount || 0)
  });
});

connection.on(WebcastEvent.GIFT, (event) => {
  // TikTok connector versions expose gift details under slightly different keys.
  // Log the raw event so a missing/renamed field can be diagnosed from Render logs.
  console.log('TIKTOK GIFT EVENT:', JSON.stringify(event));

  const details = event?.giftDetails || event?.gift || {};
  const extended = event?.extendedGiftInfo || event?.extendedGift || {};
  const user = event?.user || event?.gifter || event?.data?.user || {};
  const username = String(
    user?.uniqueId || user?.unique_id || user?.displayId ||
    user?.username || user?.userId || event?.uniqueId ||
    event?.displayId || 'Viewer'
  ).replace(/^@/, '').trim();
  const giftName = String(
    details?.giftName || details?.name || extended?.name ||
    event?.giftName || event?.gift_name || event?.name || 'Gift'
  ).trim();
  const giftType = Number(details?.giftType ?? event?.giftType ?? 0);

  // Repeated gifts are sent once at the end of the streak with the final count.
  if (giftType === 1 && event?.repeatEnd !== true) return;

  const avatarUrl = getAvatarUrl(user, event);
  const giftCount = Math.max(1, Number(
    event?.repeatCount || event?.giftCount || event?.count || 1
  ));
  console.log('TIKTOK GIFT DETECTED:', username, giftName, giftCount);

  broadcast({
    type: 'gift',
    username,
    nickname: user?.nickname || username,
    giftName,
    giftCount,
    giftId: details?.giftId ?? event?.giftId ?? extended?.id ?? null,
    avatarUrl
  });
});

connection.on(WebcastEvent.SOCIAL, (event) => {
  const user = event?.user || event?.member?.user || event || {};
  const username = String(
    user?.uniqueId || user?.displayId || user?.userId || ''
  ).replace(/^@/, '').trim();
  if (!username) return;
  const avatarUrl = getAvatarUrl(user, event);
  broadcast({
    type: 'social',
    username,
    nickname: user?.nickname || username,
    avatarUrl,
    action: String(event?.displayType || event?.label || 'social')
  });
});

const recentChatEvents = new Set();
function forwardTikTokChat(event) {
  console.log('TIKTOK CHAT EVENT:', JSON.stringify(event));
  const user = event?.user || event?.data?.user || event?.commenter || event?.data?.commenter || {};
  const commentText = String(
    event?.comment ?? event?.content ?? event?.text ??
    event?.message ?? event?.data?.comment ?? event?.data?.content ??
    event?.data?.text ?? event?.data?.message ?? ''
  ).trim();
  if (!commentText) {
    console.log('TIKTOK CHAT EVENT IGNORED: no comment text field found');
    return;
  }
  const username = String(
    user?.uniqueId || user?.unique_id || user?.displayId ||
    user?.username || user?.userId || event?.uniqueId || 'Viewer'
  ).replace(/^@/, '').trim();
  const key = username + '|' + commentText;
  if (recentChatEvents.has(key)) return;
  recentChatEvents.add(key);
  if (recentChatEvents.size > 300) recentChatEvents.clear();
  console.log('TIKTOK COMMENT FORWARDING:', username, commentText.slice(0, 160));
  broadcast({
    type: 'comment', username,
    nickname: user?.nickname || username || 'Viewer',
    avatarUrl: getAvatarUrl(user, event),
    text: commentText, timestamp: Date.now()
  });
}
connection.on(WebcastEvent.CHAT, forwardTikTokChat);
connection.on('chat', forwardTikTokChat);
    let connectTimer;
    try {
      await Promise.race([
        connection.connect(),
        new Promise((_, reject) => {
          connectTimer = setTimeout(() => {
            reject(new Error('TikTok ချိတ်ဆက်မှု ၂၅ စက္ကန့်အတွင်း အဖြေမပြန်ပါ။ LIVE ဖွင့်ထားပြီး Username မှန်ကြောင်း စစ်ပါ။'));
          }, 25000);
        })
      ]);
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
    }

    broadcast({
      type: 'status',
      connected: true,
      username
    });

    res.json({
      ok: true,
      username,
      connected: true,
      websocket: '/ws'
    });

  } catch (e) {
    broadcast({
      type: 'status',
      connected: false,
      username,
      error: String(e?.message || e)
    });

    res.status(502).json({
      ok: false,
      error: String(e?.message || e)
    });

  } finally {
    connecting = false;
  }
});

app.post('/disconnect', requireLogin, async (_req, res) => {
  try {
    if (connection) {
      await connection.disconnect();
    }

    connection = null;
    activeUsername = '';

    broadcast({
      type: 'status',
      connected: false,
      username: ''
    });

    res.json({ ok: true });

  } catch (e) {
    res.status(500).json({
      error: String(e?.message || e)
    });
  }
});
