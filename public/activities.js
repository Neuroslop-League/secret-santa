'use strict';
// All activities belong to a group and are loaded with the same Telegram session.
function readTauntAnswers(data) {
  const values = [0,1,2].map(i => data.get('answer-' + i));
  return values.every(value => value === '0' || value === '1' || value === '2') ? values.map(Number) : null;
}
function saveActivityDrafts(exceptForm = null) {
  return [...root.querySelectorAll('form[data-action]')].filter(form=>form !== exceptForm).map(form => ({action:form.dataset.action,id:form.dataset.id || '', values:[...form.elements].filter(el=>el.name && (el.type !== 'radio' || el.checked)).map(el=>[el.name,el.value])}));
}
function restoreActivityDrafts(drafts) {
  for (const draft of drafts) {
    const form = [...root.querySelectorAll('form[data-action]')].find(el=>el.dataset.action === draft.action && (el.dataset.id || '') === draft.id);
    if (!form) continue;
    for (const [name,value] of draft.values) {
      const fields = [...form.elements].filter(el=>el.name === name);
      if (fields[0]?.type === 'radio') { const field=fields.find(el=>el.value === value); if (field) field.checked=true; }
      else if (fields[0]) fields[0].value=value;
    }
  }
}
function renderTree(level) {
  const lights = level >= 2 ? '<path d="M48 75 Q70 90 93 71 M35 116 Q69 135 106 112" fill="none" stroke="#e5c46f" stroke-width="1.5"/><g fill="#ffdf85"><circle cx="51" cy="79" r="2.8"/><circle cx="69" cy="84" r="2.8"/><circle cx="88" cy="77" r="2.8"/><circle cx="43" cy="120" r="3"/><circle cx="68" cy="125" r="3"/><circle cx="94" cy="120" r="3"/></g>' : '';
  const ornaments = level >= 3 ? '<g><circle cx="49" cy="104" r="6" fill="#f7eedb"/><circle cx="95" cy="131" r="6" fill="#a52433"/><path d="M70 106 Q58 95 58 108 Q58 115 70 109 Q82 115 82 108 Q82 95 70 106" fill="#a52433"/></g>' : '';
  const extras = level >= 4 ? '<g><circle cx="84" cy="86" r="6" fill="#a52433"/><circle cx="43" cy="135" r="6" fill="#a52433"/><circle cx="99" cy="105" r="6" fill="#f7eedb"/></g>' : '';
  const topper = level >= 5 ? '<path d="M70 7 L73 16 L82 16 L75 22 L78 31 L70 25 L62 31 L65 22 L58 16 L67 16 Z" fill="#e4ba5d"/><path d="M42 99 Q69 114 102 90 M28 134 Q70 150 113 124" fill="none" stroke="#f3e5c4" stroke-width="5"/>' : '';
  return `<svg class="tree-art" viewBox="0 0 140 185" aria-hidden="true" focusable="false"><ellipse cx="70" cy="177" rx="47" ry="5" fill="#000" opacity=".12"/><path d="M65 145 H75 V165 H65 Z" fill="#69432f"/><path d="M50 161 H90 L86 177 H54 Z" fill="#852637"/><path d="M49 160 H91 V165 H49 Z" fill="#b28748"/><path d="M70 25 Q61 49 50 54 Q58 57 64 54 Q51 75 39 78 Q47 82 53 79 Q38 104 24 107 Q35 113 42 109 Q29 129 15 133 Q35 143 48 135 Q53 147 70 139 Q86 147 92 135 Q107 143 125 133 Q109 129 98 109 Q107 113 116 107 Q99 103 87 79 Q95 82 101 78 Q87 72 76 54 Q82 57 90 54 Q77 48 70 25 Z" fill="#375c33"/><path d="M70 27 Q72 60 57 76 Q71 83 82 77 Q71 101 50 108 Q69 116 88 107 Q80 127 55 138 Q70 144 70 139 Q85 147 92 135 Q107 143 125 133 Q109 129 98 109 Q107 113 116 107 Q99 103 87 79 Q95 82 101 78 Q87 72 76 54 Q82 57 90 54 Q77 48 70 27" fill="#24472b" opacity=".45"/>${topper}${lights}${ornaments}${extras}</svg>`;
}

async function openActivities(groupId, panel = 'overview') {
  setView('activities');
  currentGroupId = groupId; onActivities = true; settingsVisible = false; currentScreen = () => openActivities(groupId, panel); clearAvatarURLs(); showNotice(''); updateNav('games'); refreshPending();
  const path = '/groups/' + encodeURIComponent(groupId) + '/activities';
  const [state, group] = await Promise.all([api(path), api('/groups/' + encodeURIComponent(groupId))]);
  const mine = id => String(id) === String(me.id);
  const nameOf = id => group.members.find(member => String(member.id) === String(id))?.name || String(id);
  const others = group.members.filter(member => !mine(member.id));
  const choices = others.map(member => `<option value="${esc(member.id)}">${esc(member.name)}</option>`).join('');
  const selectPlayer = `<label>${t('choosePlayer')}<select name="to_id" required>${choices}</select></label>`;
  const participant = item => `${esc(t('by', {name:nameOf(item.from_id)}))} · ${esc(t('to', {name:nameOf(item.to_id)}))}`;
  const treeLevel = Math.min(5, Math.max(1, Number(state.tree_level) || 1));
  const tree = renderTree(treeLevel);
  const statusText = status => ({pending:t('pending'), solved:t('statusSolved'), failed:t('statusFailed'), defended:t('statusDefended'), declined:t('statusDeclined')})[status] || t('complete');
  const riddles = (state.riddles || []).map(item => `<div class="activity-item"><strong>${esc(item.question)}</strong><p class="hint">${participant(item)} · ${statusText(item.status)}</p>${item.status === 'pending' && mine(item.to_id) ? `<p class="hint">${t('remaining',{count:item.attempts_left})}</p><form class="activity-form" data-action="riddle_guess" data-id="${esc(item.id)}"><label>${t('answer')}<input name="answer" maxlength="100" required></label><button class="button secondary small">${t('sendAnswer')}</button></form>` : ''}</div>`).join('') || `<p class="muted">${t('emptyRiddles')}</p>`;
  const taunts = (state.taunts || []).map(item => `<div class="activity-item"><strong>${esc(item.text)}</strong><p class="hint">${participant(item)} · ${statusText(item.status)}</p>${mine(item.to_id) && item.results ? `<div class="taunt-review"><strong>${t('tauntReview')}</strong>${item.results.map(result => `<div class="review-question"><p>${esc(result.question)}</p><p class="hint">${t('yourChoice')}: ${esc(result.options[result.selected])}</p><p class="hint">${t('correctChoice')}: ${esc(result.options[result.correct])}</p></div>`).join('')}</div>` : ''}${item.status === 'pending' && mine(item.to_id) && item.questions ? `<form class="activity-form" data-action="taunt_answer" data-id="${esc(item.id)}">${item.questions.map((q,i) => `<fieldset><legend>${esc(q.question)}</legend>${q.options.map((option,j)=>`<label class="option"><input type="radio" name="answer-${i}" value="${j}" required> ${esc(option)}</label>`).join('')}</fieldset>`).join('')}<button class="button secondary small">${t('defend')}</button></form><button class="button text activity-action" data-action="taunt_decline" data-id="${esc(item.id)}">${t('decline')}</button>` : ''}</div>`).join('') || `<p class="muted">${t('emptyTaunts')}</p>`;
  const fights = (state.fights || []).map(item => {
    const active = item.status === 'active', turn = mine(item.turn_id);
    const livesFrom = Math.max(0, 3 - Number(item.to_hits || 0)), livesTo = Math.max(0, 3 - Number(item.from_hits || 0));
    const game = active ? `<p class="hint">${esc(nameOf(item.from_id))}: ${t('lives',{count:livesFrom})} · ${esc(nameOf(item.to_id))}: ${t('lives',{count:livesTo})}</p><p class="hint">${turn ? t('yourTurn') : t('waitingTurn')}</p>${turn ? `<p>${item.phase === 'hit' ? t('throwChoose') : t('dodgeChoose')}</p><div class="lane-buttons">${['left','middle','right'].map((side,lane)=>`<button class="button secondary small activity-action" data-action="fight_${item.phase}" data-id="${esc(item.id)}" data-lane="${lane}">${t(side)}</button>`).join('')}</div>` : ''}` : item.status === 'pending' && mine(item.to_id) ? `<button class="button secondary small activity-action" data-action="fight_accept" data-id="${esc(item.id)}">${t('acceptFight')}</button>` : item.status === 'finished' ? `<p class="hint">${t('results')}: ${esc(nameOf(item.winner_id))}</p>` : `<p class="hint">${t('pending')}</p>`;
    const move = item.last_move;
    const result = move ? `<p class="hint">${esc(t(move.hit ? 'lastHit' : 'lastDodge', {name:nameOf(move.attacker_id)}))} · ${esc(t('throwLane',{lane:t(['left','middle','right'][move.hit_lane])}))} · ${esc(t('dodgeLane',{lane:t(['left','middle','right'][move.dodge_lane])}))}</p>` : '';
    return `<div class="activity-item"><strong>${esc(nameOf(item.from_id))} · ${esc(nameOf(item.to_id))}</strong>${game}${result}</div>`;
  }).join('') || `<p class="muted">${t('emptyFights')}</p>`;
  const creation = (actionName, contents, button) => others.length ? `<form class="activity-form" data-action="${actionName}">${selectPlayer}${contents}<button class="button secondary full">${button}</button></form>` : `<p class="hint">${t('noOtherPlayers')}</p>`;
  root.innerHTML = `<button id="activities-back" class="button text back">${t('activitiesBack')}</button><div class="title-row"><div><div class="eyebrow" style="color:#9c765a">${esc(group.name)}</div><h1>${t('activitiesTitle')}</h1></div><span class="badge" style="margin-left:auto">${t('score',{count:state.balance})}</span></div>
  <nav class="group-tabs" aria-label="${t('activitiesTitle')}"><button type="button" data-activity-panel="overview">${t('activityOverview')}</button><button type="button" data-activity-panel="riddles">${t('riddlesTitle')}</button><button type="button" data-activity-panel="fights">${t('fightsTitle')}</button><button type="button" data-activity-panel="taunts">${t('tauntsTitle')}</button></nav>
  <button id="activities-refresh" class="button secondary full small" style="margin-bottom:12px">${t('refreshActivities')}</button>
  <section class="card tree-card" data-activity-section="overview">${tree}<div><h2>${t('tree')}</h2><p class="muted">${t('treeLevel',{level:treeLevel})}</p>${state.next_tree_cost == null ? `<p class="hint">${t('treeMax')}</p>` : `<p class="hint">${t('treeNext',{cost:state.next_tree_cost})}</p>`}</div></section>
  <section class="card" data-activity-section="overview"><h2>${t('rewardsTitle')}</h2><p class="muted">${t('rewardsHelp')}</p></section>
  <section class="card" data-activity-section="overview"><h2>${t('leaderboard')}</h2><ol class="leaderboard">${(state.leaderboard || []).map(row=>`<li><span>${esc(row.name)}</span><strong>${esc(row.balance)} · ${t('treeLevel',{level:esc(row.tree_level)})}</strong></li>`).join('')}</ol></section>
  <section class="card" data-activity-section="riddles"><h2>${t('riddlesTitle')}</h2><p class="muted">${t('riddleHint')}</p>${riddles}${creation('riddle_create',`<label>${t('question')}<textarea name="question" maxlength="300" required></textarea></label><label>${t('answerLines')}<textarea name="answers" maxlength="1000" required></textarea></label>`,t('createRiddle'))}</section>
  <section class="card" data-activity-section="fights"><h2>${t('fightsTitle')}</h2><p class="muted">${t('fightHint')}</p>${fights}${creation('fight_create','',t('challenge'))}</section>
  <section class="card" data-activity-section="taunts"><h2>${t('tauntsTitle')}</h2><p class="muted">${t('tauntHint')}</p>${taunts}${creation('taunt_create','',t('sendTaunt'))}</section>`;
  function showPanel(next) { panel = next; currentScreen = () => openActivities(groupId, panel); root.querySelectorAll('[data-activity-section]').forEach(section => { section.hidden = section.dataset.activitySection !== panel; }); root.querySelectorAll('[data-activity-panel]').forEach(button => { button.setAttribute('aria-current', button.dataset.activityPanel === panel ? 'page' : 'false'); }); }
  root.querySelectorAll('[data-activity-panel]').forEach(button => button.addEventListener('click', () => showPanel(button.dataset.activityPanel)));
  showPanel(panel);
  on('activities-back','click',()=>openGroup(groupId).then(()=>restoreGroupDraft(groupId)).catch(error=>showNotice(error.message)));
  on('activities-refresh','click', async event => {
    const drafts = saveActivityDrafts();
    const button = event.currentTarget;
    await action(button, async () => { await openActivities(groupId, panel); restoreActivityDrafts(drafts); });
  });
  const perform = (button, payload) => action(button, async () => {
    const drafts = saveActivityDrafts(button.closest('form'));
    await api(path,'POST',payload); await openActivities(groupId, panel); restoreActivityDrafts(drafts); showNotice(t('actionDone'));
  });
  root.querySelectorAll('.activity-action').forEach(button=>button.addEventListener('click',()=>{ const payload={action:button.dataset.action}; if (button.dataset.id) payload.id=Number(button.dataset.id); if (button.dataset.lane !== undefined) payload.lane=Number(button.dataset.lane); perform(button,payload); }));
  root.querySelectorAll('form[data-action]').forEach(form=>form.addEventListener('submit',event=>{
    event.preventDefault(); const data=new FormData(form); const payload={action:form.dataset.action};
    if (form.dataset.id) payload.id=Number(form.dataset.id);
    if (data.has('to_id')) payload.to_id=Number(data.get('to_id'));
    if (data.has('question')) payload.question=String(data.get('question')).trim();
    if (data.has('answer')) payload.answer=String(data.get('answer')).trim();
    if (data.has('answers')) payload.answers=String(data.get('answers')).split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    if (data.has('template')) payload.template=Number(data.get('template'));
    if (payload.action === 'taunt_answer') { payload.answers = readTauntAnswers(data); if (!payload.answers) { showNotice(t('allQuestions')); return; } }
    perform(form.querySelector('button[type=submit],button:not([type])'),payload);
  }));
}


