import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, mkdtemp, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

test('mobile browser opens team activities and renders readable game details', {skip:!existsSync(edge), timeout:30000}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'santa-browser-test-'));
  try {
    let html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
    const base=pathToFileURL(resolve('public')+'\\').href;
    const mock=`<script>window.Telegram={WebApp:{initData:'test',initDataUnsafe:{user:{id:1}},ready(){},expand(){}}};window.fetch=async url=>({ok:true,json:async()=>url.startsWith('/api/me')?{id:1,language:'ru'}:url.includes('/activities')?{balance:0,tree_level:1,next_tree_cost:5,leaderboard:[],riddles:[],taunts:[],fights:[]}:url.match(/\\/groups\\/7(?:\\?|$)/)?{id:7,name:'Тест',owner_id:1,is_owner:true,started:false,members:[{id:1,name:'A',wish:''},{id:2,name:'B',wish:''}],activity_pending:{total:0}}:[{id:7,name:'Тест',activity_pending:{total:0}}]});</script>`;
    const check=`<script>setTimeout(async()=>{try{const wait=()=>new Promise(r=>setTimeout(r,150));const tap=selector=>{const el=document.querySelector(selector),r=el.getBoundingClientRect(),target=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);if(target!==el&&!el.contains(target))throw Error('button obscured');target.dispatchEvent(new MouseEvent('click',{bubbles:true}));};tap('#nav-games');await wait();const choice=document.querySelector('[data-activity-group="7"]');if(!choice)throw Error('chooser missing');choice.click();await wait();if(!document.querySelector('#activities-back'))throw Error('activities missing');if(document.querySelector('#app').dataset.view!=='activities')throw Error('wrong activities view');document.querySelector('[data-activity-panel=riddles]').click();const riddle=document.querySelector('[name=question]');if(!riddle||riddle.closest('section').hidden)throw Error('riddle section hidden');riddle.value='Черновик загадки';document.querySelector('[data-activity-panel=overview]').click();document.querySelector('[data-activity-panel=riddles]').click();if(riddle.value!=='Черновик загадки')throw Error('riddle draft lost');document.querySelector('#activities-back').click();await wait();if(document.querySelector('#app').dataset.view!=='group')throw Error('wrong group view');document.querySelector('[data-group-panel=profile]').click();const profile=document.querySelector('#profile-name');if(profile.closest('section').hidden)throw Error('profile hidden');profile.value='Черновик имени';document.querySelector('[data-group-panel=members]').click();if(document.querySelector('[data-group-section=members]').hidden)throw Error('members hidden');document.querySelector('[data-group-panel=profile]').click();if(profile.value!=='Черновик имени')throw Error('profile draft lost');document.querySelector('[data-group-panel=overview]').click();const detail=document.querySelector('.detail strong'),input=document.querySelector('#details-budget'),deadline=document.querySelector('#details-deadline');input.value='2500';deadline.value='31.12.2026 18:00';const text=getComputedStyle(detail).color,surface=getComputedStyle(detail.parentElement).backgroundColor,inputText=getComputedStyle(input).color,inputBg=getComputedStyle(input).backgroundColor;tap('#nav-games');await wait();if(!document.querySelector('#activities-back'))throw Error('group navigation failed');document.body.dataset.result=JSON.stringify({viewport:innerWidth,text,surface,inputText,inputBg,budget:input.value,deadline:deadline.value});}catch(e){document.body.dataset.error=e.message}},300)</script>`;
    html=html.replace('<head>',`<head><base href="${base}">${mock}`).replace('<script src="https://telegram.org/js/telegram-web-app.js"></script>','').replaceAll('src="/','src="').replaceAll('href="/','href="').replace('</body>',check+'</body>');
    const fixture=join(dir,'fixture.html');await writeFile(fixture,html);
    const args=['--headless=new','--disable-gpu','--no-sandbox','--disable-extensions',`--user-data-dir=${join(dir,'profile')}`,'--window-size=390,844','--virtual-time-budget=3000','--dump-dom',pathToFileURL(fixture).href];
    const output=await new Promise((resolvePromise,reject)=>{const child=spawn(edge,args,{windowsHide:true});let out='',err='';child.stdout.on('data',data=>out+=data);child.stderr.on('data',data=>err+=data);child.on('error',reject);child.on('close',code=>code===0?resolvePromise(out):reject(new Error(err)));});
    assert.doesNotMatch(output,/data-error=/);
    const raw=output.match(/data-result="([^"]+)"/)?.[1];assert.ok(raw,'browser returned computed result');
    const result=JSON.parse(raw.replaceAll('&quot;','"').replaceAll('&amp;','&'));
    const luminance = color => { const channels = color.match(/\d+/g).slice(0,3).map(Number).map(c => { c /= 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }); return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2]; };
    const contrast = (a,b) => { const x=luminance(a), y=luminance(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05); };
    assert.ok(contrast(result.text,result.surface) >= 4.5, 'detail text has sufficient contrast');
    assert.ok(contrast(result.inputText,result.inputBg) >= 4.5, 'input text has sufficient contrast');
    assert.ok(result.viewport > 0 && result.viewport <= 850, `actual viewport is mobile: ${result.viewport}px`);
    console.log(`Edge actual viewport: ${result.viewport} CSS px`);
    assert.equal(result.budget,'2500');assert.equal(result.deadline,'31.12.2026 18:00');
  } finally { if (dir.startsWith(join(tmpdir(),'santa-browser-test-'))) await rm(dir,{recursive:true,force:true}); }
});
