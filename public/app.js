'use strict';
const tg = window.Telegram?.WebApp;
const root = document.getElementById('app');
const notice = document.getElementById('notice');
let me = null;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const identity = person => person.username ? '@' + person.username : 'Telegram ID: ' + person.id;
function showNotice(message) { notice.textContent = message; notice.hidden = !message; if (message) window.scrollTo({top:0,behavior:'smooth'}); }
async function api(path, method='GET', body) {
  const response = await fetch('/api' + path, {method, headers:{'Content-Type':'application/json','X-Telegram-Init-Data':tg?.initData || ''}, ...(body === undefined ? {} : {body:JSON.stringify(body)})});
  let data; try { data = await response.json(); } catch { throw new Error('Не удалось получить ответ сервера. Попробуйте ещё раз.'); }
  if (!response.ok) throw new Error(data.error || 'Что-то пошло не так. Попробуйте ещё раз.');
  return data;
}
async function action(button, work) { button.disabled = true; showNotice(''); try { await work(); } catch (error) { showNotice(error.message); } finally { button.disabled = false; } }
// Confirmation goes through Telegram when available (it looks native there).
function confirmAction(message) {
  return new Promise(resolve => {
    if (tg?.showConfirm) tg.showConfirm(message, ok => resolve(!!ok));
    else resolve(window.confirm(message));
  });
}
// Moscow time, matching the bot's deadline format.
const MOSCOW_OFFSET_MS = 3 * 60 * 60 * 1000;
function formatDeadline(unixSeconds) {
  if (!unixSeconds) return 'не задан';
  const date = new Date(unixSeconds * 1000 + MOSCOW_OFFSET_MS);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} МСК`;
}
// "31.12.2026 18:00" (Moscow) -> unix seconds; throws on bad input.
function parseDeadline(text) {
  const match = String(text || '').trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!match) throw new Error('Формат даты: ДД.ММ.ГГГГ ЧЧ:ММ (время московское)');
  const [, day, month, year, hour = '0', minute = '0'] = match;
  const utc = Date.UTC(+year, +month - 1, +day, +hour, +minute);
  const check = new Date(utc);
  if (check.getUTCDate() !== +day || check.getUTCMonth() !== +month - 1 || +hour > 23 || +minute > 59) throw new Error('Такой даты не существует');
  return Math.floor(utc / 1000) - 3 * 60 * 60;
}
// Local input value for an existing deadline (in Moscow time).
function deadlineInputValue(unixSeconds) {
  if (!unixSeconds) return '';
  const date = new Date(unixSeconds * 1000 + MOSCOW_OFFSET_MS);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
function on(id, event, fn) { document.getElementById(id)?.addEventListener(event, fn); }
async function home() {
  showNotice(''); root.innerHTML = '<div class="loading">Загружаем игры…</div>';
  const groups = await api('/groups');
  root.innerHTML = `<section class="hero"><div class="eyebrow">Маленькое чудо начинается здесь</div><h1>Дарить — это волшебство</h1><p>Соберите своих людей, поделитесь желаниями и приготовьте друг другу сюрпризы.</p></section>
    <div class="section-head"><h2>Ваши игры</h2><span class="muted">${groups.length}</span></div>
    ${groups.length ? groups.map(g => `<button class="card game-card" data-group="${esc(g.id)}"><span class="game-icon">✧</span><span><strong>${esc(g.name)}</strong><small>${g.started ? 'Жеребьёвка состоялась' : 'Собираем участников'}</small></span><span class="arrow">›</span></button>`).join('') : '<div class="card empty">Пока здесь пусто.<br>Создайте первую игру или перейдите по приглашению.</div>'}
    <button id="create-open" class="button full">＋ Создать игру</button>`;
  root.querySelectorAll('[data-group]').forEach(button => button.addEventListener('click', () => openGroup(button.dataset.group).catch(async error => { await home(); showNotice(error.message); })));
  on('create-open','click',createForm);
}
function createForm() {
  showNotice(''); root.innerHTML = `<button id="back" class="button text back">← Все игры</button><div class="title-row"><div><div class="eyebrow" style="color:#9c765a">Новое приключение</div><h1>Создать игру</h1><p class="muted">Придумайте название, по которому друзья узнают вашу игру.</p></div></div><form id="create-form" class="card form-stack"><div class="field"><label for="group-name">Название игры</label><input id="group-name" name="name" placeholder="Например, Новый год с друзьями" maxlength="80" required></div><button class="button full" type="submit">Создать игру</button></form>`;
  on('back','click',() => home().catch(e => showNotice(e.message)));
  on('create-form','submit',e => { e.preventDefault(); const button=e.currentTarget.querySelector('button'); action(button,async()=>{const group=await api('/groups','POST',{name:document.getElementById('group-name').value.trim()}); await openGroup(group.id);}); });
}
async function openGroup(id) {
  showNotice(''); root.innerHTML = '<div class="loading">Открываем игру…</div>';
  const g = await api('/groups/' + encodeURIComponent(id));
  const self = g.members.find(m => String(m.id) === String(me.id));
  const filled = g.members.filter(m => (m.wish || '').trim()).length;
  const pairs = (g.exclusions || []).map(({ user_id, excluded_user_id }) => ({
    a: g.members.find(m => m.id === user_id), b: g.members.find(m => m.id === excluded_user_id),
  })).filter(pair => pair.a && pair.b);
  const memberRow = m => `<div class="member"><span class="avatar">${esc((m.name || '?').slice(0,1).toUpperCase())}</span><div><strong>${esc(m.name)}${String(m.id)===String(me.id)?' · вы':''}</strong><small>${esc(identity(m))}</small></div>${String(m.id)===String(g.owner_id)?'<span class="owner">организатор</span>':''}${!g.started && g.is_owner && String(m.id)!==String(me.id) ? `<span class="actions-inline"><button class="button secondary mini" data-kick="${esc(m.id)}" data-name="${esc(m.name)}">Исключить</button></span>` : ''}</div>`;

  root.innerHTML = `<button id="back" class="button text back">← Все игры</button><div class="title-row"><div><div class="eyebrow" style="color:#9c765a">Тайный Санта</div><h1>${esc(g.name)}</h1></div><span class="badge ${g.started?'started':''}" style="margin-left:auto">${g.started?'Игра началась':'Собираемся'}</span></div>
  <section class="card"><div class="details"><div class="detail"><span>Бюджет</span><strong>${esc(g.budget || 'не задан')}</strong></div><div class="detail"><span>Дедлайн</span><strong>${esc(formatDeadline(g.deadline_at))}</strong></div></div>
    ${!g.started ? `<div class="section-head" style="margin:6px 0 4px"><h2 style="font-size:14px">Пожелания</h2><span class="muted">${filled} из ${g.members.length}</span></div><div class="progress"><i style="width:${g.members.length ? Math.round(filled/g.members.length*100) : 0}%"></i></div>${g.is_owner ? '<button id="remind" class="button secondary full small" style="margin-top:10px">Напомнить участникам</button>' : ''}` : ''}
    ${g.is_owner ? `<details style="margin-top:14px"><summary class="muted" style="cursor:pointer">Настроить игру</summary><form id="details" class="detail-form"><div class="field"><label for="details-name">Название</label><input id="details-name" maxlength="80" value="${esc(g.name)}"></div><div class="field"><label for="details-budget">Бюджет</label><input id="details-budget" maxlength="80" placeholder="Например, 2000 ₽" value="${esc(g.budget || '')}"></div><div class="field"><label for="details-deadline">Дедлайн (МСК)</label><input id="details-deadline" placeholder="31.12.2026 18:00" value="${esc(deadlineInputValue(g.deadline_at))}"><p class="hint">Формат: ДД.ММ.ГГГГ ЧЧ:ММ, время московское. Оставьте пустым, чтобы убрать.</p></div><button class="button secondary full" type="submit">Сохранить настройки</button></form></details>` : ''}
  </section>
  ${g.started && g.recipient ? `<section class="card recipient"><div class="eyebrow">Ваш получатель · это секрет</div><h2>${esc(g.recipient.name)}</h2><div class="muted">${esc(identity(g.recipient))}</div><div class="divider"></div><strong style="font-size:12px">Пожелание к подарку</strong><p>${esc(g.recipient.wish || 'Пока нет пожеланий')}</p></section>` : ''}
  <section class="card"><div class="section-head" style="margin:0 0 10px"><h2>Участники</h2><span class="muted">${g.members.length}</span></div>${g.members.map(memberRow).join('')}</section>
  <section class="card"><div class="section-head" style="margin:0 0 14px"><h2>О вас</h2></div><form id="profile" class="form-stack"><div class="field"><label for="profile-name">Имя в этой игре</label><input id="profile-name" maxlength="80" required value="${esc(self?.name || '')}" placeholder="Как вас называть?"></div><div class="field"><label for="profile-wish">Пожелание к подарку</label><textarea id="profile-wish" maxlength="1000" placeholder="Например, люблю чай, книги и тёплые носки">${esc(self?.wish || '')}</textarea><p class="hint">Ваше пожелание доступно участникам игры.</p></div><button class="button secondary full" type="submit">Сохранить</button></form></section>
  ${!g.started && g.is_owner ? `<section class="card"><h2>Пары, которые не дарят друг другу</h2><p class="muted">Полезно, если двое уже договорились между собой. Учитывается при жеребьёвке.</p>${pairs.length ? `<div class="pairs">${pairs.map(pair => `<span class="pair">${esc(pair.a.name)} ⇄ ${esc(pair.b.name)}<button data-unexclude="${esc(pair.b.id)}" title="Снять">×</button></span>`).join('')}</div>` : ''}<form id="pair" class="stack"><div class="field"><label for="pair-user">Участник</label><select id="pair-user" class="field">${g.members.filter(m => String(m.id)!==String(me.id)).map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('')}</select></div><button class="button secondary full" type="submit">Не дарить друг другу</button></form></section>` : ''}
  ${!g.started ? `<section class="card"><h2>Пригласите друзей</h2><p class="muted">Отправьте ссылку тем, с кем хотите обменяться подарками.</p><div class="actions"><button id="invite" class="button secondary full">Поделиться приглашением</button>${g.is_owner ? '<button id="draw" class="button full">Провести жеребьёвку</button><p class="hint">Когда все участники присоединятся, начните игру. После жеребьёвки добавить участников будет нельзя.</p>' : ''}<button id="leave" class="button text full" style="color:#8c4e39">Покинуть игру</button></div></section>` : `<section class="card"><p class="muted">Жеребьёвка проведена. Получателя можно посмотреть на этой странице, а если что-то пошло не так — перемешать заново.</p>${g.is_owner ? '<button id="redraw" class="button secondary full" style="margin-top:10px">🔄 Перемешать заново</button>' : ''}</section>`}`;

  on('back','click',()=>home().catch(e=>showNotice(e.message)));
  on('profile','submit',e=>{e.preventDefault(); action(e.currentTarget.querySelector('button'),async()=>{await api('/groups/'+encodeURIComponent(id)+'/me','PATCH',{name:document.getElementById('profile-name').value.trim(),wish:document.getElementById('profile-wish').value.trim()}); await openGroup(id); showNotice('Изменения сохранены.');});});
  on('invite','click',()=>{ if (!g.invite_url) return showNotice('Ссылка приглашения пока недоступна.'); if (tg?.openTelegramLink) tg.openTelegramLink('https://t.me/share/url?url='+encodeURIComponent(g.invite_url)+'&text='+encodeURIComponent('Присоединяйся к игре в Тайного Санту!')); else if (navigator.clipboard) navigator.clipboard.writeText(g.invite_url).then(()=>showNotice('Ссылка скопирована.')).catch(()=>showNotice('Не удалось скопировать ссылку.')); });
  on('draw','click',e=>{const button=e.currentTarget; confirmAction('Начать игру и провести жеребьёвку? После этого новые участники присоединиться не смогут.').then(ok=>{ if (ok) action(button,async()=>{await api('/groups/'+encodeURIComponent(id)+'/draw','POST'); await openGroup(id);}); });});
  on('redraw','click',e=>{const button=e.currentTarget; confirmAction('Перемешать участников заново? Все получат новое уведомление. Повторно — не чаще раза в 10 минут.').then(ok=>{ if (ok) action(button,async()=>{await api('/groups/'+encodeURIComponent(id)+'/redraw','POST'); await openGroup(id); showNotice('Жеребьёвка обновлена.');}); });});
  on('remind','click',e=>{const button=e.currentTarget; action(button,async()=>{const result=await api('/groups/'+encodeURIComponent(id)+'/remind','POST'); showNotice(result.reminded ? 'Напоминание отправлено: ' + result.reminded + '.' : 'У всех уже есть пожелания.');});});
  on('details','submit',e=>{e.preventDefault(); const button=e.currentTarget.querySelector('button[type=submit]'); action(button,async()=>{
    const deadlineText=document.getElementById('details-deadline').value.trim();
    await api('/groups/'+encodeURIComponent(id),'PATCH',{name:document.getElementById('details-name').value.trim(),budget:document.getElementById('details-budget').value.trim(),deadline_at:deadlineText?parseDeadline(deadlineText):null});
    await openGroup(id); showNotice('Настройки сохранены.');
  });});
  on('pair','submit',e=>{e.preventDefault(); action(e.currentTarget.querySelector('button'),async()=>{await api('/groups/'+encodeURIComponent(id)+'/exclude','POST',{user_id:Number(document.getElementById('pair-user').value)}); await openGroup(id); showNotice('Пара сохранена.');});});
  root.querySelectorAll('[data-unexclude]').forEach(button=>button.addEventListener('click',()=>action(button,async()=>{await api('/groups/'+encodeURIComponent(id)+'/exclude','POST',{user_id:Number(button.dataset.unexclude),remove:true}); await openGroup(id);})));
  root.querySelectorAll('[data-kick]').forEach(button=>button.addEventListener('click',()=>confirmAction('Исключить участника «'+button.dataset.name+'»? Он больше не сможет вернуться в эту игру.').then(ok=>{ if (ok) action(button,async()=>{await api('/groups/'+encodeURIComponent(id)+'/kick','POST',{user_id:Number(button.dataset.kick)}); await openGroup(id); showNotice('Участник исключён.');}); })));
  on('leave','click',e=>{const button=e.currentTarget; confirmAction(g.members.length>1?'Покинуть игру? Вернуться можно только по новой ссылке-приглашению.':'Вы последний участник — игра будет удалена.').then(ok=>{ if (ok) action(button,async()=>{const result=await api('/groups/'+encodeURIComponent(id)+'/leave','POST'); if (result.deleted) { await home(); showNotice('Игра удалена.'); } else { await home(); showNotice('Вы покинули игру.'); } }); });});
}

async function init() {
  tg?.ready(); tg?.expand();
  if (!tg?.initData) { root.innerHTML='<div class="card empty">Откройте приложение через Telegram-бота, чтобы войти в игру.</div>'; return; }
  me=await api('/me');
  const start=tg.initDataUnsafe?.start_param || new URLSearchParams(location.search).get('tgWebAppStartParam');
  if (start?.startsWith('group_')) { await openGroup(start.slice(6)); return; }
  if (start) { const group=await api('/groups/join','POST',{token:start}); await openGroup(group.id); return; }
  await home();
}
init().catch(error=>{root.innerHTML='<div class="card empty">Не удалось открыть игру. Попробуйте перезапустить приложение.</div>';showNotice(error.message);});


