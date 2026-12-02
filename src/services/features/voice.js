'use strict';
const fs=require('node:fs');
const path=require('node:path');
function read(file,maxBytes=65536){try{if(fs.statSync(file).size>maxBytes)return null;return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{return null;}}
function create(runtime){return {'voice.settings@1':()=>{
 const dir=runtime.config.paths.dataDir; const raw=read(path.join(dir,'voice-send.json'))||{};
 // 只公开声音选择与语气，地址、密钥、设备和发送凭据始终留在宿主。
 const config={Enabled:raw.Enabled===true,Groups:raw.Groups!==false,Private:raw.Private!==false,
 Probability:Number.isFinite(Number(raw.Probability))?Math.max(0,Math.min(100,Number(raw.Probability))):0,
 Model:String(raw.Model||'').slice(0,200),Voice:String(raw.Voice||'').slice(0,200),Instructions:String(raw.Instructions||'').slice(0,8000)};
 const presets=read(path.join(dir,'voice-presets.json'),32768);
 return {config,presets};
}};}
module.exports={create};
