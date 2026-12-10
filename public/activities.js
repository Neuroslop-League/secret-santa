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
async function openActivities(groupId) {
  currentScreen = () => openActivities(groupId); clearAvatarURLs(); showNotice('');
  const path = '/groups/' + encodeURIComponent(groupId) + '/activities';
  const [state, group] = await Promise.all([api(path), api('/groups/' + encodeURIComponent(groupId))]);
  const mine = id => String(id) === String(me.id);
  const nameOf = id => group.members.find(member => String(member.id) === String(id))?.name || String(id);
  const others = group.members.filter(member => !mine(member.id));
  const choices = others.map(member => `<option value="${esc(member.id)}">${esc(member.name)}</option>`).join('');
  const selectPlayer = `<label>${t('choosePlayer')}<select name="to_id" required>${choices}</select></label>`;
  const participant = item => `${esc(t('by', {name:nameOf(item.from_id)}))} · ${esc(t('to', {name:nameOf(item.to_id)}))}`;
  const treeLevel = Math.min(5, Math.max(1, Number(state.tree_level) || 1));
  const tree = `<div class="tree-visual level-${treeLevel}" aria-hidden="true"><div class="tree-star">✦</div><div class="tree-crown"></div><div class="tree-trunk"></div></div>`;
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
  <button id="activities-refresh" class="button secondary full small" style="margin-bottom:12px">${t('refreshActivities')}</button>
  <section class="card tree-card">${tree}<div><h2>${t('tree')}</h2><p class="muted">${t('treeLevel',{level:treeLevel})}</p>${state.next_tree_cost == null ? `<p class="hint">${t('treeMax')}</p>` : `<p class="hint">${t('treeNext',{cost:state.next_tree_cost})}</p>`}</div></section>
  <section class="card"><h2>${t('rewardsTitle')}</h2><p class="muted">${t('rewardsHelp')}</p></section>
  <section class="card"><h2>${t('leaderboard')}</h2><ol class="leaderboard">${(state.leaderboard || []).map(row=>`<li><span>${esc(row.name)}</span><strong>${esc(row.balance)} · ${t('treeLevel',{level:esc(row.tree_level)})}</strong></li>`).join('')}</ol></section>
  <section class="card"><h2>${t('riddlesTitle')}</h2><p class="muted">${t('riddleHint')}</p>${riddles}${creation('riddle_create',`<label>${t('question')}<textarea name="question" maxlength="300" required></textarea></label><label>${t('answerLines')}<textarea name="answers" maxlength="1000" required></textarea></label>`,t('createRiddle'))}</section>
  <section class="card"><h2>${t('fightsTitle')}</h2><p class="muted">${t('fightHint')}</p>${fights}${creation('fight_create','',t('challenge'))}</section>
  <section class="card"><h2>${t('tauntsTitle')}</h2><p class="muted">${t('tauntHint')}</p>${taunts}${creation('taunt_create','',t('sendTaunt'))}</section>`;
  on('activities-back','click',()=>openGroup(groupId).catch(error=>showNotice(error.message)));
  on('activities-refresh','click', async event => {
    const drafts = saveActivityDrafts();
    const button = event.currentTarget;
    await action(button, async () => { await openActivities(groupId); restoreActivityDrafts(drafts); });
  });
  const perform = (button, payload) => action(button, async () => {
    const drafts = saveActivityDrafts(button.closest('form'));
    await api(path,'POST',payload); await openActivities(groupId); restoreActivityDrafts(drafts); showNotice(t('actionDone'));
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


