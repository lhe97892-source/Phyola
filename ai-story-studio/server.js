const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image';
const ROOT = __dirname;
const hits = new Map();

function send(res, status, data, type='application/json; charset=utf-8') {
  res.writeHead(status, {'Content-Type': type, 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':'*'});
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}
function readBody(req) {
  return new Promise((resolve,reject)=>{
    let raw=''; req.on('data',c=>{raw+=c;if(raw.length>12*1024*1024){reject(new Error('Request too large'));req.destroy();}});
    req.on('end',()=>{try{resolve(JSON.parse(raw||'{}'));}catch(e){reject(new Error('Invalid JSON'));}});
    req.on('error',reject);
  });
}
function mimeExt(mime){return mime==='image/jpeg'?'jpg':mime==='image/webp'?'webp':'png';}

const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, 'http://localhost');
  if(req.method==='OPTIONS'){res.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});return res.end();}
  if(req.method==='GET' && url.pathname==='/health') return send(res,200,{ok:true,service:'AI Story Studio',imageProvider:API_KEY?'configured':'missing',model:MODEL});
  if(req.method==='POST' && url.pathname==='/generate-story'){
    if(!API_KEY) return send(res,503,{error:'Gemini API Key မထည့်ရသေးပါ။ Render Environment ထဲမှာ GEMINI_API_KEY ထည့်ရန်လိုပါတယ်။'});
    let body;
    try{body=await readBody(req);}catch(e){return send(res,400,{error:e.message});}
    const idea=String(body.idea||'').trim().slice(0,5000);
    const title=String(body.title||'').trim().slice(0,160);
    const prompt='သင်သည် မြန်မာဘာသာဖြင့် ဇာတ်လမ်းရေးသားပေးသော ဇာတ်ညွှန်းရေးဆရာဖြစ်သည်။ '+
      'အောက်ပါအကြံဉာဏ်နှင့် ခေါင်းစဉ်ကို အခြေခံပြီး စိတ်ဝင်စားဖွယ်၊ အစ-အလယ်-အဆုံး ပြည့်စုံသော ဇာတ်လမ်းတစ်ပုဒ်ကို မြန်မာဘာသာဖြင့်ရေးပါ။ '+
      'ဇာတ်လမ်းကို Scene 1:, Scene 2: စသည့် ခေါင်းစဉ်များဖြင့် ၆ မှ ၈ ခန်းအထိ ခွဲရေးပါ။ '+
      'Scene တစ်ခန်းစီတွင် နေရာ/အချိန်၊ မြင်ကွင်းဖော်ပြချက်၊ ဇာတ်ကောင်လုပ်ဆောင်ချက်နှင့် သဘာဝကျသော ဒိုင်ယာလော့ခ်များ ပါဝင်ပါစေ။ '+
      'ဇာတ်ကောင်အမည်များကို တစ်လျှောက်လုံး တစ်သမတ်တည်းသုံးပါ။ စာသားသာပြန်ပါ၊ Markdown code fence မသုံးပါနှင့်။\n'+
      'ခေါင်းစဉ်: '+(title||'ကိုယ်တိုင်ရွေးချယ်ပါ')+'\nဇာတ်လမ်းအကြံဉာဏ်: '+(idea||'လျှို့ဝှက်ဆန်းကြယ်ပြီး စိတ်လှုပ်ရှားဖွယ် မိသားစုဇာတ်လမ်းတစ်ပုဒ်ရေးပါ။');
    try{
      const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(process.env.GEMINI_TEXT_MODEL||'gemini-2.5-flash')+':generateContent?key='+encodeURIComponent(API_KEY),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{maxOutputTokens:5000}})
      });
      const data=await response.json();
      if(!response.ok) return send(res,response.status,{error:data.error?.message||'Gemini story generation failed'});
      const story=(data.candidates||[]).flatMap(c=>c.content?.parts||[]).map(p=>p.text||'').join('\n').trim();
      if(!story) return send(res,502,{error:'AI က ဇာတ်လမ်းစာသား မပြန်ပေးပါ။ ထပ်စမ်းပါ။'});
      return send(res,200,{story,title:title||'AI ဇာတ်လမ်း'});
    }catch(e){return send(res,502,{error:e.message||'Story provider connection failed'});}
  }
  if(req.method==='POST' && url.pathname==='/extract-characters'){
    if(!API_KEY) return send(res,503,{error:'Gemini API Key မရသေးပါ။ Google Project ခွင့်ပြုချက်ကို စစ်ပါ။'});
    let body; try{body=await readBody(req);}catch(e){return send(res,400,{error:e.message});}
    const story=String(body.story||'').trim().slice(0,18000);
    if(!story) return send(res,400,{error:'ဇာတ်လမ်းစာသား မရှိပါ။'});
    const prompt='အောက်ပါ မြန်မာဇာတ်လမ်းကိုဖတ်ပြီး အမည်ဖော်ပြထားသော အဓိကဇာတ်ကောင်များကိုသာ ခွဲထုတ်ပါ။ ဇာတ်ကောင်တစ်ဦးစီအတွက် name, gender (အမျိုးသား သို့မဟုတ် အမျိုးသမီး), appearance (အသက်၊ မျက်နှာ၊ ဆံပင်၊ ကိုယ်ခန္ဓာပုံစံကို တိတိကျကျဖော်ပြ), clothing (မြင်ကွင်းအများစုတွင် ဝတ်မည့်အဝတ်အစား) ကို မြန်မာဘာသာဖြင့်ရေးပါ။ နာမည်မရှိသော လူအုပ်ကို မထည့်ပါနှင့်။ တူညီသောဇာတ်ကောင်ကို တစ်ဦးတည်းအဖြစ်သာ ထည့်ပါ။ JSON object တစ်ခုတည်းသာပြန်ပါ၊ ပုံစံမှာ {"characters":[{"name":"...","gender":"...","appearance":"...","clothing":"..."}]} ဖြစ်ရမည်။\nဇာတ်လမ်း:\n'+story;
    try{
      const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(process.env.GEMINI_TEXT_MODEL||'gemini-2.5-flash')+':generateContent?key='+encodeURIComponent(API_KEY),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:'application/json',maxOutputTokens:2500}})
      });
      const data=await response.json();
      if(!response.ok) return send(res,response.status,{error:data.error?.message||'Gemini character extraction failed'});
      const raw=(data.candidates||[]).flatMap(c=>c.content?.parts||[]).map(p=>p.text||'').join('').trim();
      let parsed; try{parsed=JSON.parse(raw.replace(/^\`\`\`(?:json)?/i,'').replace(/\`\`\`$/,'').trim());}catch(e){return send(res,502,{error:'AI ဇာတ်ကောင်စာရင်းကို JSON အဖြစ်မဖတ်နိုင်ပါ။ ထပ်စမ်းပါ။'});}
      const characters=Array.isArray(parsed.characters)?parsed.characters.slice(0,20).map(c=>({name:String(c.name||'').trim(),gender:String(c.gender||'အမျိုးသမီး'),appearance:String(c.appearance||''),clothing:String(c.clothing||'')})).filter(c=>c.name):[];
      return send(res,200,{characters});
    }catch(e){return send(res,502,{error:e.message||'Character extraction connection failed'});}
  }
  if(req.method==='POST' && url.pathname==='/generate-image'){
    if(!API_KEY) return send(res,503,{error:'Gemini API Key မထည့်ရသေးပါ။ Render Environment ထဲမှာ GEMINI_API_KEY ထည့်ရန်လိုပါတယ်။'});
    const ip=(req.headers['x-forwarded-for']||req.socket.remoteAddress||'unknown').toString().split(',')[0].trim();
    const now=Date.now(), windowMs=24*60*60*1000;
    const record=hits.get(ip)||{start:now,count:0};
    if(now-record.start>windowMs){record.start=now;record.count=0;}
    if(record.count>=12) return send(res,429,{error:'ဒီ IP မှာ ၂၄ နာရီအတွင်း ဓာတ်ပုံထုတ်ခွင့် ၁၂ ကြိမ် ပြည့်သွားပါပြီ။'});
    let body;
    try{body=await readBody(req);}catch(e){return send(res,400,{error:e.message});}
    const prompt=String(body.prompt||'').trim();
    if(!prompt || prompt.length>12000) return send(res,400,{error:'ဓာတ်ပုံ prompt မမှန်ပါ။'});
    const parts=[];
    if(body.referenceImageBase64){
      const raw=String(body.referenceImageBase64);
      const match=raw.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if(match) parts.push({inline_data:{mime_type:match[1],data:match[2]}});
    }
    parts.push({text:prompt+(body.referenceImageBase64?' Use the supplied reference portrait as the exact same person. Preserve identity, facial features, hairstyle, age, skin tone and outfit. Change only pose, expression and scene as described.':'')});
    try{
      const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(MODEL)+':generateContent?key='+encodeURIComponent(API_KEY),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({contents:[{parts}],generationConfig:{responseModalities:['TEXT','IMAGE'],imageConfig:{aspectRatio:'9:16'}}})
      });
      const data=await response.json();
      if(!response.ok) return send(res,response.status,{error:data.error?.message||'Gemini image generation failed'});
      const out=(data.candidates||[]).flatMap(c=>c.content?.parts||[]).find(p=>p.inlineData?.data||p.inline_data?.data);
      const image=out?.inlineData||out?.inline_data;
      if(!image?.data) return send(res,502,{error:'Gemini က ဓာတ်ပုံမပြန်ပေးပါ။ Prompt ကိုပြင်ပြီး ထပ်စမ်းပါ။'});
      record.count++;hits.set(ip,record);
      return send(res,200,{imageBase64:'data:'+(image.mimeType||image.mime_type||'image/png')+';base64,'+image.data,model:MODEL});
    }catch(e){return send(res,502,{error:e.message||'Image provider connection failed'});}
  }
  if(req.method==='GET' || req.method==='HEAD'){
    let file=path.join(ROOT,decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));
    if(!file.startsWith(ROOT)) return send(res,403,{error:'Forbidden'});
    if(!fs.existsSync(file)||fs.statSync(file).isDirectory()) file=path.join(ROOT,'index.html');
    const ext=path.extname(file).toLowerCase();
    const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json'};
    const data=fs.readFileSync(file);
    res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream'});
    return req.method==='HEAD'?res.end():res.end(data);
  }
  send(res,404,{error:'Not found'});
});
server.listen(PORT,'0.0.0.0',()=>console.log('AI Story Studio listening on '+PORT));
