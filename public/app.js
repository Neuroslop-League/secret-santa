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
  root.innerHTML = `<button id="back" class="button text back">← Все игры</button><div class="title-row"><div><div class="eyebrow" style="color:#9c765a">Тайный Санта</div><h1>${esc(g.name)}</h1></div><span class="badge ${g.started?'started':''}" style="margin-left:auto">${g.started?'Игра началась':'Собираемся'}</span></div>
  ${g.started && g.recipient ? `<section class="card recipient"><div class="eyebrow">Ваш получатель · это секрет</div><h2>${esc(g.recipient.name)}</h2><div class="muted">${esc(identity(g.recipient))}</div><div class="divider"></div><strong style="font-size:12px">Пожелание к подарку</strong><p>${esc(g.recipient.wish || 'Пока нет пожеланий')}</p></section>` : ''}
  <section class="card"><div class="section-head" style="margin:0 0 10px"><h2>Участники</h2><span class="muted">${g.members.length}</span></div>${g.members.map(m=>`<div class="member"><span class="avatar">${esc((m.name || '?').slice(0,1).toUpperCase())}</span><div><strong>${esc(m.name)}${String(m.id)===String(me.id)?' · вы':''}</strong><small>${esc(identity(m))}</small></div>${String(m.id)===String(g.owner_id)?'<span class="owner">организатор</span>':''}</div>`).join('')}</section>
  <section class="card"><div class="section-head" style="margin:0 0 14px"><h2>О вас</h2></div><form id="profile" class="form-stack"><div class="field"><label for="profile-name">Имя в этой игре</label><input id="profile-name" maxlength="80" required value="${esc(self?.name || '')}" placeholder="Как вас называть?"></div><div class="field"><label for="profile-wish">Пожелание к подарку</label><textarea id="profile-wish" maxlength="1000" placeholder="Например, люблю чай, книги и тёплые носки">${esc(self?.wish || '')}</textarea><p class="hint">Ваше пожелание доступно участникам игры.</p></div><button class="button secondary full" type="submit">Сохранить</button></form></section>
  ${!g.started ? `<section class="card"><h2>Пригласите друзей</h2><p class="muted">Отправьте ссылку тем, с кем хотите обменяться подарками.</p><div class="actions"><button id="invite" class="button secondary full">Поделиться приглашением</button>${g.is_owner ? '<button id="draw" class="button full">Провести жеребьёвку</button><p class="hint">Когда все участники присоединятся, начните игру. После жеребьёвки добавить участников будет нельзя.</p>' : ''}</div></section>` : ''}`;
  on('back','click',()=>home().catch(e=>showNotice(e.message)));
  on('profile','submit',e=>{e.preventDefault(); action(e.currentTarget.querySelector('button'),async()=>{await api('/groups/'+encodeURIComponent(id)+'/me','PATCH',{name:document.getElementById('profile-name').value.trim(),wish:document.getElementById('profile-wish').value.trim()}); await openGroup(id); showNotice('Изменения сохранены.');});});
  on('invite','click',()=>{ if (!g.invite_url) return showNotice('Ссылка приглашения пока недоступна.'); if (tg?.openTelegramLink) tg.openTelegramLink('https://t.me/share/url?url='+encodeURIComponent(g.invite_url)+'&text='+encodeURIComponent('Присоединяйся к игре в Тайного Санту!')); else if (navigator.clipboard) navigator.clipboard.writeText(g.invite_url).then(()=>showNotice('Ссылка скопирована.')).catch(()=>showNotice('Не удалось скопировать ссылку.')); });
  on('draw','click',e=>{const button=e.currentTarget; const run=()=>action(button,async()=>{await api('/groups/'+encodeURIComponent(id)+'/draw','POST'); await openGroup(id);}); if(tg?.showConfirm) tg.showConfirm('Начать игру и провести жеребьёвку? После этого новые участники присоединиться не смогут.',ok=>{if(ok)run();}); else if(window.confirm('Начать игру и провести жеребьёвку?')) run();});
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


