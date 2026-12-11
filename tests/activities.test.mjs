import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../server/db.mjs';
import { createActivities, questionBankSizes } from '../server/activities.mjs';
import { createDomain } from '../server/domain.mjs';

async function setup(){const h=await openDatabase(':memory:');for(let id=1;id<=4;id++)h.run('INSERT INTO users(id,first_name) VALUES(?,?)',id,`U${id}`);for(let id=1;id<=2;id++)h.run('INSERT INTO groups(id,name,owner_id,invite_token) VALUES(?,?,?,?)',id,`G${id}`,id,`token${id}`);for(const [g,u] of [[1,1],[1,2],[1,3],[2,4]])h.run('INSERT INTO members(group_id,user_id,name) VALUES(?,?,?)',g,u,`U${u}`);return {h,a:createActivities(h)};}
test('activities keep answers private, award once, and isolate groups',async()=>{
 const {h,a}=await setup(); const action=(u,p)=>a.act(1,u,p,'ru');
 action(1,{action:'riddle_create',to_id:2,question:'Снежное животное?',answers:['Белый медведь','медведь']});
 let state=a.view(1,2);const r=state.riddles[0];assert.equal(JSON.stringify(state).includes('медведь'),false);assert.equal(a.view(1,3).riddles.length,0);assert.throws(()=>a.view(2,2));
 assert.throws(()=>action(3,{action:'riddle_guess',id:r.id,answer:'медведь'}));
 action(2,{action:'riddle_guess',id:r.id,answer:'ошибка'}); assert.equal(a.view(1,2).riddles[0].attempts_left,2);
 action(2,{action:'riddle_guess',id:r.id,answer:'МЕДВЕДЬ!'});assert.equal(a.view(1,2).balance,5);assert.throws(()=>action(2,{action:'riddle_guess',id:r.id,answer:'медведь'}));assert.equal(a.view(1,2).balance,5);
 assert.equal(a.view(1,2).tree_level,2);assert.equal(a.view(1,2).balance,5);assert.throws(()=>action(2,{action:'tree_upgrade'}));
 action(1,{action:'taunt_create',to_id:2,template:1});state=a.view(1,2);const t=state.taunts[0];assert.equal(t.questions.length,3);assert.equal(JSON.stringify(t).includes('answer'),false);assert.equal(a.view(1,3).taunts.length,0);
 const chosen=JSON.parse(h.q('SELECT data FROM activities WHERE id=?',t.id).data).question_ids;
 const answers=[[1,0,1,0,1,1,0,2,1,1,1,0,1,1,0,0,1,1,0,2,1,1,1],[1,1,1,0,1,1,1,1,1,0,1,1,1,0,1,1,1,0,1,1,1,1],[1,0,1,1,2,2,0,1,1,0,1,0,0,1,2,2,0,1,0,2,1,1]].map((subject,i)=>subject[chosen[i]]);
 action(2,{action:'taunt_answer',id:t.id,answers});assert.equal(a.view(1,2).balance,8);assert.throws(()=>action(2,{action:'taunt_decline',id:t.id}));
 action(1,{action:'taunt_create',to_id:2,template:0});let t2=a.view(1,2).taunts[0];action(2,{action:'taunt_decline',id:t2.id});assert.equal(a.view(1,1).balance,3);
 action(1,{action:'fight_create',to_id:2});let f=a.view(1,2).fights[0];assert.throws(()=>action(1,{action:'fight_accept',id:f.id}));action(2,{action:'fight_accept',id:f.id});
 for(let k=0;k<3;k++){action(1,{action:'fight_hit',id:f.id,lane:0});assert.equal('lane' in a.view(1,2).fights[0],false);assert.throws(()=>action(1,{action:'fight_hit',id:f.id,lane:0}));action(2,{action:'fight_dodge',id:f.id,lane:1});if(k<2){action(2,{action:'fight_hit',id:f.id,lane:0});action(1,{action:'fight_dodge',id:f.id,lane:0});}}
 f=a.view(1,1).fights[0];assert.equal(f.status,'finished');assert.equal(f.winner_id,1);assert.deepEqual(f.last_move,{attacker_id:1,hit_lane:0,dodge_lane:1,hit:true});assert.deepEqual(a.view(1,2).fights[0].last_move,f.last_move);assert.equal(a.view(1,1).balance,8);assert.throws(()=>action(2,{action:'fight_dodge',id:f.id,lane:1}));assert.equal(a.view(1,1).balance,8);
 h.close();
});

test('pending challenges stay visible when completed history exceeds its cap',async()=>{
 const {h,a}=await setup();
 a.act(1,1,{action:'fight_create',to_id:2});
 const active=a.view(1,2).fights[0].id;
 for(let n=0;n<105;n++)h.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(1,'taunt',1,2,'declined',?,?)",JSON.stringify({template:0}),Date.now());
 const state=a.view(1,2);assert.ok(state.fights.some(x=>x.id===active));assert.equal(state.taunts.length,100);
 h.close();
});

test('leaving removes related activities and the last member can close the game',async()=>{
 const {h,a}=await setup(); const domain=createDomain(h);
 a.act(1,1,{action:'fight_create',to_id:2});
 const id=a.view(1,2).fights[0].id;
 a.act(1,2,{action:'fight_accept',id});
 a.act(1,1,{action:'fight_hit',id,lane:1});
 domain.leave(1,2);
 assert.equal(h.q('SELECT count(*) AS n FROM activities WHERE group_id=1').n,0);
 assert.equal(h.q('SELECT count(*) AS n FROM activity_accounts WHERE group_id=1 AND user_id=2').n,0);
 domain.leave(1,3);
 assert.equal(domain.leave(1,1).deleted,true);
 assert.equal(h.q('SELECT count(*) AS n FROM groups WHERE id=1').n,0);
 assert.deepEqual(h.all('PRAGMA foreign_key_check'),[]);
 h.close();
});

test('every question preserves its independently checked answer in both languages',async()=>{
 const expected=[['6','680','0,25','6','7','600','0,3','21','60','6','7','24','60','20','5','0,4','32','12','5','9','120','2','20'],['1941','XVIII','1861','1939','1945','1812','1961','X','1380','1147','1242','1914','1991','Борис Ельцин','1917','XIV','1993','Михаил Кутузов','1703','1825','XX','Юрий Гагарин'],['20','3','5','30','10','30','5','2','2000','0,2','12','4','3','5','200','6','2','2','8','200','120','2000']];
 assert.deepEqual(questionBankSizes,[23,22,22]);
 const uniqueRu=new Set(), uniqueEn=new Set();
 const {h,a}=await setup();
 for(const lang of ['ru','en']) for(let subject=0;subject<3;subject++) for(let index=0;index<expected[subject].length;index++){
   const ids=[0,0,0];ids[subject]=index;
   const insert=h.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(1,'taunt',1,2,'pending',?,?)",JSON.stringify({template:0,question_ids:ids}),Date.now());
   const id=Number(insert.lastInsertRowid);
   // Ask in one language and submit in the other: option order must be stable.
   const ru=a.view(1,2,'ru').taunts.find(t=>t.id===id), en=a.view(1,2,'en').taunts.find(t=>t.id===id);
   assert.equal(ru.questions.length,3);assert.ok(ru.questions[subject].question);assert.ok(en.questions[subject].question);
   uniqueRu.add(ru.questions[subject].question);uniqueEn.add(en.questions[subject].question);
   assert.equal(ru.results,null);assert.equal(en.results,null);
   const keys=[[1,0,1,0,1,1,0,2,1,1,1,0,1,1,0,0,1,1,0,2,1,1,1],[1,1,1,0,1,1,1,1,1,0,1,1,1,0,1,1,1,0,1,1,1,1],[1,0,1,1,2,2,0,1,1,0,1,0,0,1,2,2,0,1,0,2,1,1]];
   const answers=ids.map((n,i)=>keys[i][n]);
   assert.equal(ru.questions[subject].options[answers[subject]],expected[subject][index]);
   assert.equal(en.questions[subject].options[answers[subject]],({ 'Борис Ельцин':'Boris Yeltsin', 'Михаил Кутузов':'Mikhail Kutuzov', 'Юрий Гагарин':'Yuri Gagarin' }[expected[subject][index]] || expected[subject][index].replace(',','.')));
   const output=a.act(1,2,{action:'taunt_answer',id,answers},lang==='ru'?'en':'ru');
   const finished=output.taunts.find(t=>t.id===id);assert.equal(finished.status,'defended');
   assert.deepEqual(finished.results.map(r=>r.selected),answers);assert.deepEqual(finished.results.map(r=>r.correct),answers);
   assert.equal(a.view(1,1,lang).taunts.find(t=>t.id===id).results,null);
   assert.equal(a.view(1,3,lang).taunts.some(t=>t.id===id),false);
 }
 assert.equal(uniqueRu.size,67);assert.equal(uniqueEn.size,67);
 h.close();
});

test('declined and legacy taunts do not invent answers or disclose results',async()=>{
 const {h,a}=await setup();
 a.act(1,1,{action:'taunt_create',to_id:2});const id=a.view(1,2).taunts[0].id;
 a.act(1,2,{action:'taunt_decline',id});assert.equal(a.view(1,2).taunts.find(t=>t.id===id).results,null);
 const old=Number(h.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(1,'taunt',1,2,'failed',?,?)",JSON.stringify({template:0,question_ids:[1,0,1]}),Date.now()).lastInsertRowid);
 assert.equal(a.view(1,2).taunts.find(t=>t.id===old).results,null);
 assert.equal(a.view(1,1).taunts.find(t=>t.id===old).results,null);
 h.close();
});

test('680, 1939, 3 fails because Great Patriotic War began in 1941',async()=>{
 const {h,a}=await setup();
 const id=Number(h.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(1,'taunt',1,2,'pending',?,?)",JSON.stringify({template:0,question_ids:[1,0,1]}),Date.now()).lastInsertRowid);
 const before=a.view(1,2,'ru').taunts.find(t=>t.id===id);
 assert.deepEqual(before.questions.map((q,i)=>q.options[[0,0,0][i]]),['680','1939','3']);
 const after=a.act(1,2,{action:'taunt_answer',id,answers:[0,0,0]},'ru').taunts.find(t=>t.id===id);
 assert.equal(after.status,'failed');assert.deepEqual(after.results.map(r=>r.options[r.correct]),['680','1941','3']);
 assert.deepEqual(after.results.map(r=>r.options[r.selected]),['680','1939','3']);
 h.close();
});

test('pending counters are personal, group-scoped and follow action state',async()=>{
 const {h,a}=await setup();const domain=createDomain(h);
 const count=(group,user)=>domain.groupView(domain.groupFor(group,user),user).activity_pending;
 const act=(u,p)=>a.act(1,u,p);
 assert.deepEqual(count(1,1),{riddles:0,taunts:0,fights:0,total:0});
 act(1,{action:'riddle_create',to_id:2,question:'Вопрос?',answers:['ответ']});
 act(1,{action:'taunt_create',to_id:2});
 act(1,{action:'fight_create',to_id:2});
 assert.deepEqual(count(1,1),{riddles:0,taunts:0,fights:0,total:0});
 assert.deepEqual(count(1,2),{riddles:1,taunts:1,fights:1,total:3});
 assert.deepEqual(count(1,3),{riddles:0,taunts:0,fights:0,total:0});
 assert.deepEqual(count(2,4),{riddles:0,taunts:0,fights:0,total:0});
 assert.throws(()=>domain.groupFor(2,2));
 let state=a.view(1,2), rid=state.riddles[0].id, tid=state.taunts[0].id, fid=state.fights[0].id;
 act(2,{action:'riddle_guess',id:rid,answer:'ошибка'});
 assert.equal(count(1,2).riddles,1); // Attempts remain.
 act(2,{action:'riddle_guess',id:rid,answer:'ответ'});
 act(2,{action:'taunt_decline',id:tid});
 assert.deepEqual(count(1,2),{riddles:0,taunts:0,fights:1,total:1});
 act(2,{action:'fight_accept',id:fid});
 assert.equal(count(1,1).fights,1);assert.equal(count(1,2).fights,0);
 act(1,{action:'fight_hit',id:fid,lane:0});
 assert.equal(count(1,1).fights,0);assert.equal(count(1,2).fights,1);
 act(2,{action:'fight_dodge',id:fid,lane:0});
 assert.equal(count(1,1).fights,0);assert.equal(count(1,2).fights,1);
 for(let n=0;n<3;n++){
   act(2,{action:'fight_hit',id:fid,lane:0});act(1,{action:'fight_dodge',id:fid,lane:1});
   if(n<2){act(1,{action:'fight_hit',id:fid,lane:0});act(2,{action:'fight_dodge',id:fid,lane:0});}
 }
 assert.equal(count(1,1).total,0);assert.equal(count(1,2).total,0);
 h.close();
});

test('all taunt templates are paired translations and saved original template IDs stay stable',async()=>{
 const {h,a}=await setup();const ru=a.view(1,2,'ru').taunt_templates,en=a.view(1,2,'en').taunt_templates;
 assert.equal(ru.length,16);assert.equal(en.length,16);
 assert.equal(new Set(ru.map(x=>x.text)).size,16);assert.equal(new Set(en.map(x=>x.text)).size,16);
 for(let id=0;id<16;id++){
   assert.equal(ru[id].id,id);assert.equal(en[id].id,id);
   const row=h.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(1,'taunt',1,2,'pending',?,?)",JSON.stringify({template:id,question_ids:[0,0,0]}),Date.now());
   assert.equal(a.view(1,2,'ru').taunts.find(x=>x.id===Number(row.lastInsertRowid)).text,ru[id].text);
   assert.equal(a.view(1,2,'en').taunts.find(x=>x.id===Number(row.lastInsertRowid)).text,en[id].text);
 }
 assert.equal(ru[0].text,'На тебя высыпали ведро снега! Защити свою честь.');
 assert.equal(ru[5].text,'Твою тропинку завалили мандаринами!');h.close();
});
