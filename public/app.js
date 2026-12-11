'use strict';
// Mini App controller. No build step and no framework: state lives in the URL
// hash-free flow below, and every screen is rendered from small helpers.
const tg = window.Telegram?.WebApp;
const root = document.getElementById('app');
const notice = document.getElementById('notice');
const dictionaries = window.SANTAI18N;
let me = null;
let lang = 'ru';
let theme = 'dark';
let settingsVisible = false;
let settingsReturn = null;
let settingsFromActivities = false;
let currentGroupId = null;
let groupDraft = null;
function captureGroupDraft() { const name = document.getElementById('profile-name'), wish = document.getElementById('profile-wish'); if (name && wish && currentGroupId !== null) groupDraft = { id:String(currentGroupId), name:name.value, wish:wish.value }; }
function restoreGroupDraft(id) { if (!groupDraft || groupDraft.id !== String(id)) return; const name=document.getElementById('profile-name'), wish=document.getElementById('profile-wish'); if (name && wish) { name.value=groupDraft.name; wish.value=groupDraft.wish; } }
let onActivities = false;
const snowIcon = "<svg class=\"icon\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7M9 4.5l3 2 3-2M9 19.5l3-2 3 2M4.6 10l3-1 .4-3M19.4 14l-3 1-.4 3M4.6 14l3 1 .4 3M19.4 10l-3-1-.4-3\"/></svg>";
const gameIcon = "<svg class=\"icon\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M7 8h10c2 0 3 1 3.6 3.2l1 4.2c.4 1.8-1.5 3.1-3 2l-2.3-1.8H7.7l-2.3 1.8c-1.5 1.1-3.4-.2-3-2l1-4.2C4 9 5 8 7 8zM7 11v4m-2-2h4m6-1h.01M18 14h.01\"/></svg>";
let pendingCount = 0;
let pendingRequest = 0;
try { if (localStorage.getItem('santa-theme') === 'light') theme = 'light'; } catch {}
function setNavActive(active) { for (const [name, ids] of Object.entries({home:['nav-home','side-home'],games:['nav-games','side-games'],profile:['nav-profile','side-profile'],settings:['nav-settings','side-settings']})) for (const id of ids) document.getElementById(id)?.setAttribute('aria-current', name === active ? 'page' : 'false'); }
function setView(view) { root.dataset.view = view; setNavActive(({home:'home',create:'home',group:'home',chooser:'games',activities:'games',settings:'settings'})[view] || 'home'); }
function setTheme(next) { theme = next === 'light' ? 'light' : 'dark'; document.documentElement.dataset.theme = theme; try { localStorage.setItem('santa-theme', theme); } catch {} document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0b2d20' : '#f8f5ec'); }
function updateNav(active, count) { const badge=document.getElementById('nav-badge'); if (badge && count !== undefined) { pendingCount=count; badge.hidden=count<=0; badge.textContent=count>99?'99+':String(count); badge.setAttribute('aria-label',t('pendingActions',{count})); } }
async function refreshPending() { const request = ++pendingRequest; try { const groups = await api('/groups'); if (request !== pendingRequest) return; updateNav(null, groups.reduce((sum, group) => sum + (group.activity_pending?.total || 0), 0)); updateGroupBadges(groups); } catch { /* Keep the last count until the next successful refresh. */ } }
function pendingBadge(count, id) { return '<span class="pending-badge" data-pending-group="'+esc(id)+'" '+(count > 0 ? '' : 'hidden')+' aria-label="'+esc(t('pendingActions',{count}))+'">'+(count > 99 ? '99+' : esc(count))+'</span>'; }
function updateGroupBadges(groups) { root.querySelectorAll('[data-pending-group]').forEach(badge => { const group=groups.find(item => String(item.id) === badge.dataset.pendingGroup); if (!group) return; const count=group.activity_pending?.total || 0; badge.hidden=count<=0; badge.textContent=count>99?'99+':String(count); badge.setAttribute('aria-label',t('pendingActions',{count})); }); }

let currentScreen = () => home();
let avatarURLs = [];
function clearAvatarURLs() { avatarURLs.forEach(URL.revokeObjectURL); avatarURLs = []; }

// --- Localisation ------------------------------------------------------------
const stored = () => {
  try { return localStorage.getItem('santa-lang'); } catch { return null; }
};
const remember = value => {
  try { localStorage.setItem('santa-lang', value); } catch { /* private mode */ }
};
function detectLanguage() {
  // An explicit ?lang= in the URL wins, then the user's saved choice, then what
  // the server stored for them; Telegram's client language is the last hint.
  const asked = new URLSearchParams(location.search).get('lang');
  const candidates = [asked, me?.language, stored(), tg?.initDataUnsafe?.user?.language_code, navigator.language];
  for (const value of candidates) {
    const base = String(value || '').toLowerCase().split(/[-_]/)[0];
    if (base === 'ru' || base === 'en') return base;
  }
  return 'ru';
}
// t('key', {name}) — {placeholders} are filled in, unknown keys stay visible.
function t(key, params) {
  const text = (dictionaries[lang] || dictionaries.ru)[key] ?? dictionaries.ru[key] ?? key;
  return String(text).replace(/\{(\w+)\}/g, (whole, name) => (params && params[name] !== undefined ? String(params[name]) : whole));
}
function applyShell() {
  document.documentElement.lang = lang;
  document.getElementById('brand-title').textContent = t('brandTitle');
  document.getElementById('brand-tagline').textContent = t('brandTagline');
  document.getElementById('footer-text').textContent = t('footer');
  document.title = t('brandTitle');
  document.getElementById('settings-open').setAttribute('aria-label', t('appSettings'));
  for (const [id,key] of [['sidebar-title','brandTitle'],['sidebar-tagline','brandTagline'],['side-home-label','yourGames'],['nav-home-label','yourGames'],['side-games-label','minigames'],['side-settings-label','settingsNav'],['side-profile-label','profileNavLong'],['nav-profile-label','profileNav']]) { const el=document.getElementById(id); if(el) el.textContent=t(key); }
  document.getElementById('mobile-nav')?.setAttribute('aria-label',t('navigation')); updateNav(null,pendingCount);
  const gamesLabel=document.getElementById('nav-games-label'), settingsLabel=document.getElementById('nav-settings-label'); if(gamesLabel) gamesLabel.textContent=t('gamesNav'); if(settingsLabel) settingsLabel.textContent=t('settingsNav');
}
async function setLanguage(next, { persist = true } = {}) {
  if (persist && me) { await api('/me/language', 'PATCH', { language: next }); me.language = next; }
  lang = next;
  applyShell();
  if (persist) remember(next);
}

// --- Helpers -----------------------------------------------------------------
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const identity = person => person.username ? '@' + person.username : 'Telegram ID: ' + person.id;
function showNotice(message) { notice.textContent = message; notice.hidden = !message; if (message) window.scrollTo({ top: 0, behavior: 'smooth' }); }
async function api(path, method = 'GET', body) {
  const response = await fetch('/api' + path + (path.includes('?') ? '&' : '?') + 'lang=' + lang, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': tg?.initData || '' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let data;
  try { data = await response.json(); } catch { throw new Error(t('badResponse')); }
  if (!response.ok) throw new Error(data.error || t('genericError'));
  return data;
}
async function action(button, work) {
  button.disabled = true;
  showNotice('');
  try { await work(); } catch (error) { showNotice(error.message); } finally { button.disabled = false; }
}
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
  if (!unixSeconds) return t('notSet');
  const date = new Date(unixSeconds * 1000 + MOSCOW_OFFSET_MS);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} МСК`;
}
// "31.12.2026 18:00" (Moscow) -> unix seconds; throws on bad input.
function parseDeadline(text) {
  const match = String(text || '').trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!match) throw new Error(t('deadlineFormat'));
  const [, day, month, year, hour = '0', minute = '0'] = match;
  const utc = Date.UTC(+year, +month - 1, +day, +hour, +minute);
  const check = new Date(utc);
  if (check.getUTCDate() !== +day || check.getUTCMonth() !== +month - 1 || +hour > 23 || +minute > 59) throw new Error(t('deadlineInvalid'));
  return Math.floor(utc / 1000) - 3 * 60 * 60;
}
// Local input value for an existing deadline (in Moscow time).
function deadlineInputValue(unixSeconds) {
  if (!unixSeconds) return '';
  const date = new Date(unixSeconds * 1000 + MOSCOW_OFFSET_MS);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
const on = (id, event, fn) => document.getElementById(id)?.addEventListener(event, fn);

// --- Screens -----------------------------------------------------------------
async function home() {
  setView('home'); groupDraft = null; currentGroupId = null; onActivities = false; settingsVisible = false; currentScreen = () => home(); clearAvatarURLs();
  showNotice('');
  root.innerHTML = `<div class="loading"><span class="loading-flake" aria-hidden="true">${snowIcon}</span>${t('loading')}</div>`;
  const request = ++pendingRequest;
  const [groups, inviteBox] = await Promise.all([
    api('/groups'),
    api('/invites').catch(() => ({ invites: [] })),
  ]);
  updateNav('games'); if (request === pendingRequest) updateNav(null,groups.reduce((sum,group)=>sum+(group.activity_pending?.total || 0),0));
  const invites = (inviteBox.invites || []).filter(invite => !invite.started);
  const inviteCards = invites.map(invite => `<div class="card invite" data-invite="${esc(invite.game_id)}">
      <div><strong>${esc(t('invitedBy', { name: invite.name }))}</strong>
      <small class="muted">${esc(t('invitedByHint', { organiser: invite.organiser || '' }))}</small></div>
      <div class="actions-inline">
        <button class="button small" data-accept="${esc(invite.game_id)}">${t('accept')}</button>
        <button class="button secondary small" data-decline="${esc(invite.game_id)}">${t('decline')}</button>
      </div>
    </div>`).join('');
  root.innerHTML = `<section class="hero"><div class="eyebrow">${t('heroEyebrow')}</div><h1>${t('heroTitle')}</h1><p>${t('heroText')}</p></section>
    ${invites.length ? `<div class="section-head"><h2>${t('invites')}</h2><span class="muted">${invites.length}</span></div>${inviteCards}` : ''}
    <div class="section-head"><h2>${t('yourGames')}</h2><span class="muted">${groups.length}</span></div>
    ${groups.length ? groups.map(g => `<button class="card game-card" data-group="${esc(g.id)}"><span class="game-icon">${gameIcon}</span><span><strong>${esc(g.name)}</strong><small>${g.started ? t('statusDrawn') : t('statusCollecting')}</small></span>${pendingBadge(g.activity_pending?.total || 0, g.id)}<span class="arrow" aria-hidden="true"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m9 5 7 7-7 7"/></svg></span></button>`).join('') : `<div class="card empty">${t('emptyGames')}</div>`}
    <button id="create-open" class="button full">${t('createGame')}</button>`;
  root.querySelectorAll('[data-group]').forEach(button => button.addEventListener('click', () => openGroup(button.dataset.group).catch(async error => { await home(); showNotice(error.message); })));
  root.querySelectorAll('[data-accept]').forEach(button => button.addEventListener('click', () => action(button, async () => {
    const game = await api('/invites/accept', 'POST', { game_id: Number(button.dataset.accept) });
    await openGroup(game.id);
    showNotice(t('invitedAccepted'));
  })));
  root.querySelectorAll('[data-decline]').forEach(button => button.addEventListener('click', () => action(button, async () => {
    await api('/invites/decline', 'POST', { game_id: Number(button.dataset.decline) });
    await home();
    showNotice(t('invitedDeclined'));
  })));
  on('create-open', 'click', createForm);
}

async function chooseActivityGroup() {
  setView('chooser');
  settingsVisible = false; currentGroupId = null; onActivities = false; groupDraft = null;
  currentScreen = () => chooseActivityGroup(); clearAvatarURLs(); showNotice(''); updateNav('games');
  const groups = await api('/groups');
  root.innerHTML = `<button id="activities-choose-back" class="button text back">${t('backAll')}</button><div class="title-row"><div><h1>${t('chooseActivityGroup')}</h1><p class="muted">${t('chooseActivityHint')}</p></div></div>${groups.length ? groups.map(g => `<button class="card game-card" data-activity-group="${esc(g.id)}"><span class="game-icon">${gameIcon}</span><span><strong>${esc(g.name)}</strong></span>${pendingBadge(g.activity_pending?.total || 0, g.id)}</button>`).join('') : `<div class="card empty">${t('emptyGames')}</div>` }`;
  on('activities-choose-back','click',()=>home().catch(error=>showNotice(error.message)));
  root.querySelectorAll('[data-activity-group]').forEach(button => button.addEventListener('click',()=>openActivities(button.dataset.activityGroup).catch(error=>showNotice(error.message))));
}

async function openProfile(groupId) {
  await openGroup(groupId, 'profile');
  restoreGroupDraft(groupId);
  document.getElementById('profile')?.scrollIntoView({behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block:'start'});
}
async function chooseProfileGroup() {
  setView('chooser'); setNavActive('profile'); settingsVisible=false; currentGroupId=null; onActivities=false; currentScreen=()=>chooseProfileGroup(); clearAvatarURLs(); showNotice('');
  const groups=await api('/groups');
  root.innerHTML=`<button id="profile-choose-back" class="button text back">${t('backAll')}</button><div class="title-row"><h1>${t('chooseProfileGroup')}</h1></div>${groups.length ? groups.map(g=>`<button class="card game-card" data-profile-group="${esc(g.id)}"><span class="game-icon">${snowIcon}</span><strong>${esc(g.name)}</strong></button>`).join('') : `<div class="card empty">${t('emptyGames')}</div>`}`;
  on('profile-choose-back','click',()=>home().catch(error=>showNotice(error.message)));
  root.querySelectorAll('[data-profile-group]').forEach(button=>button.addEventListener('click',()=>openProfile(button.dataset.profileGroup).catch(error=>showNotice(error.message))));
}

function createForm() {
  setView('create');
  currentGroupId = null; onActivities = false; settingsVisible = false; currentScreen = () => createForm(); clearAvatarURLs();
  showNotice('');
  root.innerHTML = `<button id="back" class="button text back">${t('backAll')}</button><div class="title-row"><div><div class="eyebrow" style="color:#9c765a">${t('newAdventure')}</div><h1>${t('createTitle')}</h1><p class="muted">${t('createHint')}</p></div></div><form id="create-form" class="card form-stack"><div class="field"><label for="group-name">${t('nameLabel')}</label><input id="group-name" name="name" placeholder="${t('namePlaceholder')}" maxlength="80" required></div><button class="button full" type="submit">${t('createTitle')}</button></form>`;
  on('back', 'click', () => home().catch(e => showNotice(e.message)));
  on('create-form', 'submit', e => {
    e.preventDefault();
    const button = e.currentTarget.querySelector('button');
    action(button, async () => {
      const group = await api('/groups', 'POST', { name: document.getElementById('group-name').value.trim() });
      await openGroup(group.id);
    });
  });
}

function memberRow(m, g) {
  const isMe = String(m.id) === String(me.id);
  const kick = !g.started && g.is_owner && !isMe
    ? `<span class="actions-inline"><button class="button secondary mini" data-kick="${esc(m.id)}" data-name="${esc(m.name)}">${t('excludeMember')}</button></span>`
    : '';
  return `<div class="member"><span class="avatar" data-avatar-user="${esc(m.id)}" data-has-avatar="${m.has_avatar ? '1' : '0'}">${snowIcon}</span><div><strong>${esc(m.name)}${isMe ? t('you') : ''}</strong><small>${esc(identity(m))}</small></div>${String(m.id) === String(g.owner_id) ? `<span class="owner">${t('organiser')}</span>` : ''}${kick}</div>`;
}

async function openGroup(id, panel = 'overview') {
  setView('group');
  settingsVisible = false; currentScreen = () => openGroup(id, panel); clearAvatarURLs();
  showNotice('');
  root.innerHTML = `<div class="loading"><span class="loading-flake" aria-hidden="true">${snowIcon}</span>${t('opening')}</div>`;
  const g = await api('/groups/' + encodeURIComponent(id));
  const roundsPromise = api('/groups/' + encodeURIComponent(id) + '/minigames').then(r => r.rounds || []).catch(() => []);
  // Pending invitations are owner-only; a member who is not the owner gets 403.
  const invitesPromise = g.is_owner && !g.started
    ? api('/groups/' + encodeURIComponent(id) + '/invites').then(r => r.invites || []).catch(() => [])
    : Promise.resolve([]);
  currentGroupId = id; onActivities = false;
  updateNav('games'); refreshPending();
  const self = g.members.find(m => String(m.id) === String(me.id));
  const filled = g.members.filter(m => (m.wish || '').trim()).length;
  const pairs = (g.exclusions || []).map(({ user_id, excluded_user_id }) => ({
    a: g.members.find(m => m.id === user_id), b: g.members.find(m => m.id === excluded_user_id),
  })).filter(pair => pair.a && pair.b);

  root.innerHTML = `<button id="back" class="button text back">${t('backAll')}</button><div class="title-row"><div><div class="eyebrow" style="color:#9c765a">${t('secretSanta')}</div><h1>${esc(g.name)}</h1></div><span class="badge ${g.started ? 'started' : ''}" style="margin-left:auto">${g.started ? t('badgeStarted') : t('badgeCollecting')}</span></div>
  <nav class="group-tabs" aria-label="${t('groupNavigation')}"><button type="button" data-group-panel="overview">${t('groupOverview')}</button><button type="button" data-group-panel="members">${t('members')}</button><button type="button" data-group-panel="profile">${t('profileNav')}</button></nav>
  <section class="card" data-group-section="overview"><div class="details"><div class="detail"><span>${t('budget')}</span><strong>${esc(g.budget || t('notSet'))}</strong></div><div class="detail"><span>${t('deadline')}</span><strong>${esc(formatDeadline(g.deadline_at))}</strong></div></div>
    ${!g.started ? `<div class="section-head" style="margin:6px 0 4px"><h2 style="font-size:14px">${t('wishes')}</h2><span class="muted">${t('wishesOf', { filled, total: g.members.length })}</span></div><div class="progress"><i style="width:${g.members.length ? Math.round(filled / g.members.length * 100) : 0}%"></i></div>${g.is_owner ? `<button id="remind" class="button secondary full small" style="margin-top:10px">${t('remindMembers')}</button>` : ''}` : ''}
    ${g.is_owner ? `<details style="margin-top:14px"><summary class="muted" style="cursor:pointer">${t('setup')}</summary><form id="details" class="detail-form"><div class="field"><label for="details-name">${t('nameField')}</label><input id="details-name" maxlength="80" value="${esc(g.name)}"></div><div class="field"><label for="details-budget">${t('budgetField')}</label><input id="details-budget" maxlength="80" placeholder="${t('budgetPlaceholder')}" value="${esc(g.budget || '')}"></div><div class="field"><label for="details-deadline">${t('deadlineField')}</label><input id="details-deadline" placeholder="31.12.2026 18:00" value="${esc(deadlineInputValue(g.deadline_at))}"><p class="hint">${t('deadlineHint')}</p></div><button class="button secondary full" type="submit">${t('saveSettings')}</button></form></details>` : ''}
  </section>
  ${g.started && g.recipient ? `<section class="card recipient" data-group-section="overview"><div class="eyebrow">${t('yourRecipient')}</div><h2>${esc(g.recipient.name)}</h2><div class="muted">${esc(identity(g.recipient))}</div><div class="divider"></div><strong style="font-size:12px">${t('giftWish')}</strong><p>${esc(g.recipient.wish || t('noWishes'))}</p></section>` : ''}
  <section class="card" data-group-section="members"><div class="section-head" style="margin:0 0 10px"><h2>${t('members')}</h2><span class="muted">${g.members.length}</span></div>${g.members.map(m => memberRow(m, g)).join('')}</section>
  <section class="card" data-group-section="profile"><div class="section-head" style="margin:0 0 14px"><h2>${t('aboutYou')}</h2></div><form id="profile" class="form-stack"><div class="field"><label>${t('avatarLabel')}</label><div class="avatar-editor"><span class="avatar avatar-large" data-avatar-user="${esc(me.id)}" data-has-avatar="${self?.has_avatar ? '1' : '0'}">${snowIcon}</span><div><button class="button secondary small avatar-upload" id="avatar-trigger" type="button">${t('avatarChoose')}</button><input id="avatar-file" type="file" accept="image/jpeg,image/png,image/webp" class="visually-hidden">${self?.has_avatar ? `<button id="avatar-remove" type="button" class="button text avatar-remove">${t('avatarRemove')}</button>` : ''}</div></div><p class="hint">${t('avatarHint')}</p></div><div class="field"><label for="profile-name">${t('nameInGame')}</label><input id="profile-name" maxlength="80" required value="${esc(self?.name || '')}" placeholder="${t('howToCall')}"></div><div class="field"><label for="profile-wish">${t('giftWish')}</label><textarea id="profile-wish" maxlength="1000" placeholder="${t('wishPlaceholder')}">${esc(self?.wish || '')}</textarea><p class="hint">${t('wishHint')}</p></div><button class="button secondary full" type="submit">${t('save')}</button></form></section>
  ${!g.started && g.is_owner ? `<section class="card" data-group-section="overview"><h2>${t('excludedPairs')}</h2><p class="muted">${t('excludedPairsHint')}</p>${pairs.length ? `<div class="pairs">${pairs.map(pair => `<span class="pair">${esc(pair.a.name)} ⇄ ${esc(pair.b.name)}<button data-unexclude="${esc(pair.b.id)}" title="${t('excludeMember')}">×</button></span>`).join('')}</div>` : ''}<form id="pair" class="stack"><div class="field"><label for="pair-user">${t('member')}</label><select id="pair-user" class="field">${g.members.filter(m => String(m.id) !== String(me.id)).map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('')}</select></div><button class="button secondary full" type="submit">${t('doNotGiftEachOther')}</button></form></section>` : ''}
  ${!g.started && g.is_owner ? `<section class="card" data-group-section="members" id="add-members"><h2>${t('addMembers')}</h2><p class="muted">${t('addMembersHint')}</p><form id="add-member" class="stack"><div class="field"><label for="add-target">Telegram ID</label><input id="add-target" placeholder="Telegram ID" inputmode="numeric" maxlength="64"></div><button class="button secondary full" type="submit">${t('addMemberButton')}</button></form><div id="pending-invites"></div></section>` : ''}
  ${!g.started ? `<section class="card" data-group-section="overview"><h2>${t('inviteFriends')}</h2><p class="muted">${t('inviteHint')}</p><div class="actions"><button id="invite" class="button secondary full">${t('shareInvite')}</button>${g.is_owner ? `<button id="draw" class="button full">${t('runDraw')}</button><p class="hint">${t('drawHint')}</p>` : ''}<button id="leave" class="button text full" style="color:#8c4e39">${t('leaveGame')}</button></div></section>` : `<section class="card" data-group-section="overview"><p class="muted">${t('drawnNote')}</p>${g.is_owner ? `<button id="redraw" class="button secondary full" style="margin-top:10px">${t('shuffleAgain')}</button>` : ''}</section>`}
  <section class="card activities-promo" data-group-section="overview"><h2>${t('minigames')}</h2><p class="muted">${t('activitiesIntro')}</p><button id="activities-open" class="button secondary full">${t('activitiesOpen')} ${pendingBadge(g.activity_pending?.total || 0, g.id)}</button></section>`;

  on('back', 'click', () => home().catch(e => showNotice(e.message)));
  function showPanel(next) { panel = next; setNavActive(panel === 'profile' ? 'profile' : 'home'); currentScreen = () => openGroup(id, panel); root.querySelectorAll('[data-group-section]').forEach(section => { section.hidden = section.dataset.groupSection !== panel; }); root.querySelectorAll('[data-group-panel]').forEach(button => { button.setAttribute('aria-current', button.dataset.groupPanel === panel ? 'page' : 'false'); }); }
  root.querySelectorAll('[data-group-panel]').forEach(button => button.addEventListener('click', () => showPanel(button.dataset.groupPanel)));
  showPanel(panel);
  on('activities-open', 'click', () => { captureGroupDraft(); openActivities(id).catch(e => showNotice(e.message)); });
  loadAvatars(id);
  on('avatar-trigger', 'click', () => document.getElementById('avatar-file').click());
  on('avatar-file', 'change', e => { const input = e.currentTarget; const file = input.files[0]; if (!file) return; action(input, async () => { try { const name = document.getElementById('profile-name').value, wish = document.getElementById('profile-wish').value; const image = await resizeAvatar(file); await avatarRequest(id, 'POST', image); await openGroup(id, panel); document.getElementById('profile-name').value = name; document.getElementById('profile-wish').value = wish; showNotice(t('avatarSaved')); } finally { input.value = ''; } }); });
  on('avatar-remove', 'click', e => action(e.currentTarget, async () => { const name = document.getElementById('profile-name').value, wish = document.getElementById('profile-wish').value; await avatarRequest(id, 'DELETE'); await openGroup(id, panel); document.getElementById('profile-name').value = name; document.getElementById('profile-wish').value = wish; showNotice(t('avatarRemoved')); }));
  on('profile', 'submit', e => {
    e.preventDefault();
    action(e.currentTarget.querySelector('button'), async () => {
      await api('/groups/' + encodeURIComponent(id) + '/me', 'PATCH', {
        name: document.getElementById('profile-name').value.trim(),
        wish: document.getElementById('profile-wish').value.trim(),
      });
      groupDraft = null; await openGroup(id, panel);
      showNotice(t('saved'));
    });
  });
  on('invite', 'click', () => {
    if (!g.invite_url) return showNotice(t('linkUnavailable'));
    if (tg?.openTelegramLink) {
      tg.openTelegramLink('https://t.me/share/url?url=' + encodeURIComponent(g.invite_url) + '&text=' + encodeURIComponent(t('shareText')));
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(g.invite_url).then(() => showNotice(t('linkCopied'))).catch(() => showNotice(t('linkCopyFailed')));
    }
  });
  on('draw', 'click', e => {
    const button = e.currentTarget;
    confirmAction(t('confirmDraw')).then(ok => {
      if (ok) action(button, async () => { await api('/groups/' + encodeURIComponent(id) + '/draw', 'POST'); await openGroup(id, panel); });
    });
  });
  on('redraw', 'click', e => {
    const button = e.currentTarget;
    confirmAction(t('confirmRedraw')).then(ok => {
      if (ok) action(button, async () => {
        await api('/groups/' + encodeURIComponent(id) + '/redraw', 'POST');
        await openGroup(id, panel);
        showNotice(t('redrawn'));
      });
    });
  });
  on('remind', 'click', e => {
    const button = e.currentTarget;
    action(button, async () => {
      const result = await api('/groups/' + encodeURIComponent(id) + '/remind', 'POST');
      showNotice(result.reminded ? t('remindSent', { count: result.reminded }) : t('everyoneHasWish'));
    });
  });
  on('details', 'submit', e => {
    e.preventDefault();
    const button = e.currentTarget.querySelector('button[type=submit]');
    action(button, async () => {
      const deadlineText = document.getElementById('details-deadline').value.trim();
      await api('/groups/' + encodeURIComponent(id), 'PATCH', {
        name: document.getElementById('details-name').value.trim(),
        budget: document.getElementById('details-budget').value.trim(),
        deadline_at: deadlineText ? parseDeadline(deadlineText) : null,
      });
      await openGroup(id, panel);
      showNotice(t('settingsSaved'));
    });
  });
  on('pair', 'submit', e => {
    e.preventDefault();
    action(e.currentTarget.querySelector('button'), async () => {
      await api('/groups/' + encodeURIComponent(id) + '/exclude', 'POST', { user_id: Number(document.getElementById('pair-user').value) });
      await openGroup(id, panel);
      showNotice(t('pairSaved'));
    });
  });
  on('add-member', 'submit', e => {
    e.preventDefault();
    const button = e.currentTarget.querySelector('button[type=submit]');
    action(button, async () => {
      const raw = document.getElementById('add-target').value.trim();
      // The API takes a numeric user id; @username is resolved server-side by
      // the bot, so the app asks the person for the id it can verify.
      const userId = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(t('addMembersHint'));
      await api('/groups/' + encodeURIComponent(id) + '/invite', 'POST', { user_id: userId });
      await openGroup(id, panel);
      showNotice(t('memberInvited', { name: raw }));
    });
  });
  root.querySelectorAll('[data-unexclude]').forEach(button => button.addEventListener('click', () => action(button, async () => {
    await api('/groups/' + encodeURIComponent(id) + '/exclude', 'POST', { user_id: Number(button.dataset.unexclude), remove: true });
    await openGroup(id, panel);
  })));
  root.querySelectorAll('[data-kick]').forEach(button => button.addEventListener('click', () => confirmAction(t('confirmKick', { name: button.dataset.name })).then(ok => {
    if (ok) action(button, async () => {
      await api('/groups/' + encodeURIComponent(id) + '/kick', 'POST', { user_id: Number(button.dataset.kick) });
      await openGroup(id, panel);
      showNotice(t('memberRemoved'));
    });
  })));
  on('leave', 'click', e => {
    const button = e.currentTarget;
    const question = g.members.length > 1 ? t('confirmLeave') : t('confirmLeaveOne');
    confirmAction(question).then(ok => {
      if (ok) action(button, async () => {
        const result = await api('/groups/' + encodeURIComponent(id) + '/leave', 'POST');
        await home();
        showNotice(result.deleted ? t('gameDeleted') : t('leftGame'));
      });
    });
  });

  invitesPromise.then(invites => {
    const slot = document.getElementById('pending-invites');
    if (!slot) return;
    slot.innerHTML = invites.length
      ? `<p class="hint">${t('pendingInvites')}</p><div class="pairs">${invites.map(invite => `<span class="pair">${esc(invite.name || ('@' + invite.username))}</span>`).join('')}</div>`
      : `<p class="hint">${t('noPendingInvites')}</p>`;
  }).catch(() => {});

  // Rounds load after the main card so a slow read never blocks the screen.
  roundsPromise.then(rounds => {
    const slot = document.getElementById('minigames-slot');
    if (slot) slot.innerHTML = minigamesSection(g, rounds);
  }).catch(() => {});
}

async function init() {
  tg?.ready();
  tg?.expand();
  // The UI language is decided before anything is fetched, so even the "open me
  // in Telegram" screen appears in the right language.
  await setLanguage(detectLanguage(), { persist: false });
  if (!tg?.initData) {
    root.innerHTML = `<div class="card empty">${t('openInTelegram')}</div>`;
    return;
  }
  me = await api('/me');
  // Now that the stored profile is known it takes part in the detection.
  await setLanguage(detectLanguage(), { persist: false });
  const start = tg.initDataUnsafe?.start_param || new URLSearchParams(location.search).get('tgWebAppStartParam');
  if (start?.startsWith('group_')) { await openGroup(start.slice(6)); return; }
  if (start) {
    const group = await api('/groups/join', 'POST', { token: start });
    await openGroup(group.id);
    return;
  }
  await home();
}

function settings(previous = currentScreen) {
  setView('settings');
  settingsVisible = true; currentScreen = () => settings(previous); clearAvatarURLs(); showNotice(''); updateNav('settings');
  root.innerHTML = `<button id="settings-back" class="button text back">${t('settingsBack')}</button><div class="title-row"><h1>${t('appSettings')}</h1></div><section class="card"><h2>${t('languageLabel')}</h2><div class="settings-languages" role="group" aria-label="${t('languageLabel')}"><button type="button" class="button secondary" data-lang="ru" aria-pressed="${lang === 'ru'}">Русский</button><button type="button" class="button secondary" data-lang="en" aria-pressed="${lang === 'en'}">English</button></div></section><section class="card"><h2>${t('themeLabel')}</h2><div class="settings-languages" role="group" aria-label="${t('themeLabel')}"><button type="button" class="button secondary" data-theme-choice="dark" aria-pressed="${theme === 'dark'}">${t('darkTheme')}</button><button type="button" class="button secondary" data-theme-choice="light" aria-pressed="${theme === 'light'}">${t('lightTheme')}</button></div></section>`;
  on('settings-back', 'click', () => Promise.resolve(previous()).catch(e => showNotice(e.message)));
  root.querySelectorAll('[data-theme-choice]').forEach(button => button.addEventListener('click', () => { setTheme(button.dataset.themeChoice); settings(previous); }));
  root.querySelectorAll('[data-lang]').forEach(button => button.addEventListener('click', () => action(button, async () => { await setLanguage(button.dataset.lang); settings(previous); if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) root.animate?.([{opacity:0.65},{opacity:1}],{duration:180,easing:'ease-out'}); })));
}
function openSettings() {
  if (settingsVisible) return;
  captureGroupDraft();
  const previous = currentScreen;
  settingsFromActivities = onActivities;
  const activityDrafts = typeof saveActivityDrafts === 'function' ? saveActivityDrafts() : [];
  const draft = Object.fromEntries(['profile-name', 'profile-wish', 'group-name'].map(id => [id, document.getElementById(id)?.value]));
  settingsReturn = async () => { await previous(); if (typeof restoreActivityDrafts === 'function') restoreActivityDrafts(activityDrafts); for (const [id, value] of Object.entries(draft)) { const field = document.getElementById(id); if (value !== undefined && field) field.value = value; } };
  settings(settingsReturn);
}
document.getElementById('settings-open').addEventListener('click', openSettings);
document.getElementById('nav-settings')?.addEventListener('click', openSettings);
document.getElementById('side-settings')?.addEventListener('click', openSettings);
document.getElementById('side-games')?.addEventListener('click', () => document.getElementById('nav-games')?.click());
for (const id of ['nav-home','side-home']) document.getElementById(id)?.addEventListener('click', () => { if (me) home().catch(error=>showNotice(error.message)); });
for (const id of ['nav-profile','side-profile']) document.getElementById(id)?.addEventListener('click', () => { if (!me) return; captureGroupDraft(); const next=currentGroupId !== null ? openProfile(currentGroupId) : chooseProfileGroup(); next.catch(error=>showNotice(error.message)); });
document.getElementById('nav-games')?.addEventListener('click', () => { if (!me) return; captureGroupDraft(); if (currentGroupId !== null) { if (settingsVisible && settingsFromActivities && settingsReturn) settingsReturn().catch(error=>showNotice(error.message)); else if (!onActivities || settingsVisible) openActivities(currentGroupId).catch(error=>showNotice(error.message)); } else chooseActivityGroup().catch(error=>showNotice(error.message)); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && me) refreshPending(); });
window.addEventListener?.('focus', () => { if (me) refreshPending(); });
let pendingTimer;
function startPendingTimer() { if (!pendingTimer) pendingTimer = setInterval(() => { if (me && !document.hidden) refreshPending(); }, 60000); }
startPendingTimer();
window.addEventListener?.('pagehide', () => { clearInterval(pendingTimer); pendingTimer = null; });
window.addEventListener?.('pageshow', () => { startPendingTimer(); if (me) refreshPending(); });
async function avatarRequest(id, method, blob) {
  const response = await fetch('/api/groups/' + encodeURIComponent(id) + '/me/avatar?lang=' + lang, {method, headers:{'X-Telegram-Init-Data':tg?.initData || '', ...(blob ? {'Content-Type':blob.type} : {})}, ...(blob ? {body:blob} : {})});
  if (!response.ok) { let data; try { data = await response.json(); } catch { data = {}; } throw new Error(data.error || t('genericError')); }
}
async function resizeAvatar(file) {
  if (!['image/jpeg','image/png','image/webp'].includes(file.type)) throw new Error(t('avatarInvalid'));
  const source = URL.createObjectURL(file);
  try {
    const image = new Image(); image.src = source;
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
    const size = Math.min(image.naturalWidth, image.naturalHeight); if (!size) throw new Error();
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = Math.min(384, size);
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, (image.naturalWidth-size)/2, (image.naturalHeight-size)/2, size, size, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
    if (!blob || blob.size > 256 * 1024) throw new Error(); return blob;
  } catch { throw new Error(t('avatarFailed')); } finally { URL.revokeObjectURL(source); }
}
function loadAvatars(groupId) {
  root.querySelectorAll('[data-avatar-user][data-has-avatar="1"]').forEach(async node => {
    try {
      const response = await fetch('/api/groups/' + encodeURIComponent(groupId) + '/members/' + encodeURIComponent(node.dataset.avatarUser) + '/avatar', {headers:{'X-Telegram-Init-Data':tg?.initData || ''}});
      if (!response.ok) return; const blob = await response.blob(); if (!node.isConnected) return;
      const url = URL.createObjectURL(blob); avatarURLs.push(url);
      const img = document.createElement('img'); img.src = url; img.alt = ''; node.replaceChildren(img);
    } catch { /* initials remain visible if the photo cannot be fetched */ }
  });
}

setTheme(theme);
applyShell();
init().catch(error => {
  root.innerHTML = `<div class="card empty">${t('openFailed')}</div>`;
  showNotice(error.message);
});
