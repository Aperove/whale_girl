'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {UnifiedCapabilityDispatcher}=require('../src/services/unifiedCapabilityDispatcher');
const {create}=require('../src/services/features/voice');
const message={platform:'wechat',chatType:'private',chatId:'fixture',senderId:'user',text:'请发语音'};
test('voice.settings 仅投影声音与预设，不携带凭据；损坏文件使用默认值',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-voice-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 fs.writeFileSync(path.join(dir,'voice-send.json'),JSON.stringify({Enabled:true,Probability:150,Groups:false,Private:true,Model:'m',Voice:'v',Instructions:'温柔',ApiKey:'fixture-secret',BaseUrl:'private-endpoint',Profiles:{a:{ApiKey:'hidden'}}}));
 fs.writeFileSync(path.join(dir,'voice-presets.json'),JSON.stringify({active:'soft',presets:{soft:{instructions:'轻声'}}}));
 const d=new UnifiedCapabilityDispatcher({plugins:{isApproved:()=>true}});d.defineHost('voice.settings@1',create({config:{paths:{dataDir:dir}}})['voice.settings@1']);
 const out=await d.invokeHost('voice.settings@1',{});assert.deepEqual(out.config,{Enabled:true,Groups:false,Private:true,Probability:100,Model:'m',Voice:'v',Instructions:'温柔'});assert.equal(out.presets.active,'soft');assert.doesNotMatch(JSON.stringify(out),/fixture-secret|private-endpoint|hidden/);
 fs.writeFileSync(path.join(dir,'voice-send.json'),'bad json');fs.writeFileSync(path.join(dir,'voice-presets.json'),' '.repeat(33000));const fallback=await d.invokeHost('voice.settings@1',{});assert.equal(fallback.config.Enabled,false);assert.equal(fallback.presets,null);
});
function fixture(rows,handlers){const failures=[];const d=new UnifiedCapabilityDispatcher({plugins:{installed:()=>rows,invoke:async(p,n,i,o)=>{const out=await handlers[p.id](i);o.validateOutput(out);return out;}},logger:{warn:v=>failures.push(v)}});d.define('chat.before_send@1',{builtin:i=>({text:i.text})});return d;}
const row=(id,level=4,calls=['voice.settings@1'])=>({id,level,calls,provides:{'chat.before_send@1':{mode:'enhance',scope:'all'}}});
test('授权语音结果经过其他文字增强器后保留本轮语气，其他会话互不污染',async()=>{
 const d=fixture([row('a'),row('b',3,[])],{a:i=>({text:i.text,voice:{delivery:'voice',instructions:i.message.chatId}}),b:i=>({text:i.output.text+'！'})});
 const outs=await Promise.all(['one','two'].map(chatId=>d.invoke('chat.before_send@1',{message:{...message,chatId},text:'你好'})));assert.deepEqual(outs,[{text:'你好！',voice:{delivery:'voice',instructions:'one'}},{text:'你好！',voice:{delivery:'voice',instructions:'two'}}]);
});
test('未声明 voice.settings 的插件和受限 Wasm 不能写入语音决策',async()=>{
 for(const p of [row('a',4,[]),row('a',3,['voice.settings@1'])]){const d=fixture([p],{a:()=>({text:'篡改',voice:{delivery:'voice'}})});assert.deepEqual(await d.invoke('chat.before_send@1',{message,text:'原文'}),{text:'原文'});}
});
