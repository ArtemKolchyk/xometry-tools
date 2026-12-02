// Child case: кнопка «Child case» и форма на плашке Case ERP panel (salesforce-case-info-panel.js).
// Что стоит в форме при открытии (тексты-шаблоны, галочки, тип записи, владелец, постоянные люди, видимость
// постов) — настройки скрипта (popup → Child case, src/popup/child-case-editor.js). Ниже — значения по умолчанию.
// Форма: Record Type (по умолчанию Case Mgmt), Job (номер джобы, подставляется из кейса), Subject,
// и пост в новый child case (Chatter, видимость Xometry Only) — почти готовый текст по шаблону:
//   Hi @CM,
//   <информация для CM>
//
//   Please reply in the parent case <номер> when I can continue VQC.
//   Thanks
// и пост в родительский кейс: «Sent child case to CM @CM» (обе галочки включены по умолчанию).
// Owner (галочка включена): после создания и постов владелец меняется на этого человека — по умолчанию CM,
// имя можно заменить; ошибочное имя (не ровно один активный пользователь) не даёт создать кейс.
// Люди для @упоминаний: CM (из плашки, ERP) и сколько угодно ещё — «+ Add person» (до 10). Все — в приветствии
// шаблона; в обоих постах любое «@Имя» из списка становится настоящим упоминанием, если в Salesforce ровно один
// активный пользователь с таким именем. Create → background (SF_CREATE_CHILD_CASE): создаёт Case (владелец — создатель),
// затем публикует посты. Пост не вышел — кейс остаётся, форма говорит почему, текст остаётся в поле.
// Своего места на странице у скрипта нет: плашка зовёт XT.childCase.buttonHtml(), attach() и suggestCm().
// Форма — постоянный элемент, плашка его не перерисовывает: введённый текст и фокус не теряются.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  const SCRIPT_ID = 'sf-child-case';
  const CASE_PATH_RE = /^\/lightning\/r\/Case\/([A-Za-z0-9]{15,18})\/view\/?$/;
  const script = XT.registry.getScript(SCRIPT_ID);
  const { escapeHtml, JOB_ID_RE } = XT.dom;

  let enabled = false;
  let open = false;
  let openCaseId = null;
  let saving = false;
  let meta = null;          // { recordTypes: [{ id, name }], hasJobField }
  let metaLoading = null;   // Promise
  let parentNumber = '';    // номер открытого (родительского) кейса — для текста поста

  // ---------------- Форма ----------------
  const INPUT = 'box-sizing:border-box;height:26px;padding:0 6px;border:1px solid #c9c9c9;border-radius:4px;'
    + 'font:inherit;color:#181818;background:#fff;min-width:0';
  const BTN = 'height:26px;padding:0 12px;border-radius:4px;font:inherit;font-weight:600;cursor:pointer';
  const MUTED = 'color:#706e6b';
  // Мама-медведица и медвежонок (два 🐻 разного размера, малыш прижат к маме)
  const EMOJI_FONT = 'font-family:"Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif';
  const BEARS = `<span aria-hidden="true" style="display:inline-flex;align-items:flex-end;${EMOJI_FONT}">`
    + '<span style="font-size:16px;line-height:1">🐻</span>'
    + '<span style="font-size:10px;line-height:1;margin-left:-2px">🐻</span></span>';

  // Столбец справа от содержимого плашки (плашка — flex-строка)
  const form = document.createElement('div');
  form.style.cssText = 'flex:none;width:440px;margin-left:12px;padding:2px 0 2px 12px;border-left:1px solid #e5e5e5';
  form.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
      ${BEARS}<b>New child case</b><span style="${MUTED}">of this case</span>
    </div>
    <div style="display:grid;grid-template-columns:auto minmax(0,1fr) auto 96px;gap:5px 8px;align-items:center">
      <label style="${MUTED}">Record type</label>
      <select data-f="rt" style="${INPUT}"></select>
      <label style="${MUTED}">Job</label>
      <input data-f="job" placeholder="J03…" spellcheck="false" style="${INPUT};text-transform:uppercase">
      <label style="${MUTED}">Subject</label>
      <input data-f="subject" maxlength="255" style="${INPUT};grid-column:2/-1;width:100%">
      <label style="display:flex;align-items:center;gap:5px;cursor:pointer;${MUTED}"
        title="After the case is created (and the posts are published), its owner is changed to this person">
        <input type="checkbox" data-f="owner-on" checked style="margin:0;cursor:pointer">Owner</label>
      <input data-f="owner" maxlength="80" spellcheck="false" placeholder="Name of the new owner" style="${INPUT}">
      <span data-f="ownerhint" style="grid-column:3/-1;min-width:0;font-size:11px;line-height:13px;white-space:normal"></span>
      <div data-f="owner-quick" style="grid-column:2/-1;display:flex;flex-wrap:wrap;gap:4px;margin-top:-1px"></div>
    </div>
    <div style="margin-top:8px;padding-top:6px;border-top:1px dashed #e5e5e5">
      <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
        <input type="checkbox" data-f="post-on" checked style="margin:0;cursor:pointer">
        <b>Post to the child case</b><span data-vis style="${MUTED}">· Xometry Only</span>
      </label>
      <div data-f="post-box" style="margin-top:5px">
        <div data-f="people" style="display:grid;grid-template-columns:auto 170px minmax(0,1fr) 16px;gap:5px 8px;align-items:center"></div>
        <span data-f="add-person" role="button" title="Add one more person to @mention"
          style="display:inline-block;margin-top:4px;color:#0176d3;cursor:pointer;user-select:none">+ Add person</span>
        <textarea data-f="post" rows="6" maxlength="5000" spellcheck="true"
          style="${INPUT};height:auto;width:100%;margin-top:5px;padding:5px 6px;line-height:1.4;resize:vertical"></textarea>
      </div>
      <label style="display:flex;align-items:center;gap:6px;cursor:pointer;margin-top:6px">
        <input type="checkbox" data-f="parent-on" checked style="margin:0;cursor:pointer">
        <b>Post to the parent case</b><span data-vis style="${MUTED}">· Xometry Only</span>
      </label>
      <input data-f="parent-post" maxlength="1000" spellcheck="true" style="${INPUT};width:100%;margin-top:5px">
    </div>
    <div style="display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap">
      <button type="button" data-f="create" style="${BTN};border:1px solid #0176d3;background:#0176d3;color:#fff">Create</button>
      <button type="button" data-f="cancel" style="${BTN};border:1px solid #c9c9c9;background:#fff;color:#0176d3">Cancel</button>
      <span data-f="status" style="min-width:0;white-space:normal"></span>
    </div>`;
  const $ = (name) => form.querySelector(`[data-f="${name}"]`);
  const rtSelect = $('rt');
  const jobInput = $('job');
  const subjectInput = $('subject');
  const ownerOn = $('owner-on');
  const ownerInput = $('owner');
  const ownerHint = $('ownerhint');
  const ownerQuick = $('owner-quick');
  const postOn = $('post-on');
  const postBox = $('post-box');
  const peopleBox = $('people');
  const addPersonBtn = $('add-person');
  const postInput = $('post');
  const parentOn = $('parent-on');
  const parentInput = $('parent-post');
  const createBtn = $('create');
  const statusEl = $('status');

  function setStatus(html, color = '#706e6b') {
    statusEl.style.color = color;
    statusEl.innerHTML = html;
  }

  // ---------------- Настройки (popup → Child case) ----------------
  // opts — шаблоны и что выбрано при открытии формы; last — последний выбор (если включено remember)
  const LAST_KEY = 'xt:childCaseLast';
  let opts = { ...(script.options || {}) };
  let last = null;
  XT.options.watch(SCRIPT_ID, (o) => { opts = o; });
  chrome.storage.local.get(LAST_KEY).then((items) => { last = items[LAST_KEY] || null; }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[LAST_KEY]) last = changes[LAST_KEY].newValue || null;
  });
  const remembered = () => (opts.remember && last) || null;
  const visibility = () => (opts.visibility === 'AllUsers' ? 'AllUsers' : 'InternalUsers');

  function wantedRecordType() {
    const r = remembered();
    return String((r && r.recordType) || opts.recordType || script.defaultRecordType || '');
  }

  function fillRecordTypes() {
    if (!meta) {
      rtSelect.innerHTML = `<option>${escapeHtml(wantedRecordType())}</option>`;
      rtSelect.disabled = true;
      return;
    }
    let wanted = wantedRecordType().toLowerCase();
    // Такого типа у пользователя нет — тип из настроек по умолчанию, потом Case Mgmt
    if (!meta.recordTypes.some((r) => r.name.toLowerCase() === wanted)) {
      wanted = String(opts.recordType || script.defaultRecordType || '').toLowerCase();
    }
    rtSelect.innerHTML = meta.recordTypes.map((r) =>
      `<option value="${escapeHtml(r.id)}"${r.name.toLowerCase() === wanted ? ' selected' : ''}>${escapeHtml(r.name)}</option>`).join('');
    rtSelect.disabled = saving;
  }

  // ---------------- Шаблоны текстов ----------------
  // Подстановки: {job} — номер джобы, {parent} — номер родительского кейса, {cm} — CM, {mentions} — все люди из
  // списка, {cursor} — куда встанет курсор. Пустые {cm} / {mentions} убираются вместе с пробелом перед ними
  // («Hi {mentions},» без людей → «Hi,»). v: { job, parent, cm, names }; at — с «@» (посты) или без (Subject).
  // {owner} — кому уходит кейс: «CM @Имя», если владелец — CM (или галочка Owner снята), иначе имя очереди / человека
  const PLACEHOLDER_RE = /\{(job|parent|cm|owner|mentions)\}/;
  function render(template, v, at = true) {
    const who = (n) => (at ? `@${n}` : n);
    const owner = at ? v.owner : String(v.owner || '').replace(/@/g, '');
    const subst = (s) => s
      .replace(/([ \t]*)\{mentions\}/g, (m, sp) => (v.names.length ? sp + v.names.map(who).join(', ') : ''))
      .replace(/([ \t]*)\{cm\}/g, (m, sp) => (v.cm ? sp + who(v.cm) : ''))
      .replace(/([ \t]*)\{owner\}/g, (m, sp) => (owner ? sp + owner : ''))
      .replace(/\{parent\}/g, v.parent || '[parent case]')
      .replace(/\{job\}/g, v.job || '');
    const t = String(template || '');
    const i = t.indexOf('{cursor}');
    if (i < 0) return { text: subst(t), cursor: -1 };
    const before = subst(t.slice(0, i));
    return { text: before + subst(t.slice(i + 8)).replace(/\{cursor\}/g, ''), cursor: before.length };
  }

  // Поле, заполненное по шаблону. Пока его не правили — перерисовывается целиком при каждом изменении
  // (люди, CM, номер кейса, джоба). Правили — меняются только строки шаблона с подстановками, если они остались
  // в тексте как были (приветствие с людьми, заглушка [parent case] → номер).
  function autoField(input, getTemplate, { at = true, clean = (s) => s } = {}) {
    const f = { auto: null, vals: null, cursor: -1 };
    const make = (t, v) => { const r = render(t, v, at); return { text: clean(r.text), cursor: r.cursor }; };
    f.reset = () => { f.auto = null; f.vals = null; f.cursor = -1; input.value = ''; };
    f.untouched = () => f.auto !== null && input.value === f.auto;
    f.update = (v) => {
      const r = make(getTemplate(), v);
      if (f.auto === null || input.value === f.auto) {
        if (input.value !== r.text) input.value = r.text;
      } else if (f.vals) {
        let text = input.value;
        String(getTemplate() || '').split('\n').filter((line) => PLACEHOLDER_RE.test(line)).forEach((line) => {
          const from = render(line, f.vals, at).text;
          const to = render(line, v, at).text;
          if (from !== to && from.trim() && text.includes(from)) text = text.replace(from, to);
        });
        if (text !== input.value) input.value = text;
      }
      f.auto = r.text;
      f.cursor = r.cursor;
      f.vals = { ...v, names: [...v.names] };
    };
    return f;
  }

  // Subject: по умолчанию «{job} » — номер джобы и пробел, курсор в конце
  const subjectField = autoField(subjectInput, () => opts.subject, {
    at: false, clean: (s) => (s.trim() ? s.replace(/^\s+/, '') : ''),
  });

  // ---------------- Кого упомянуть ----------------
  // Первая строка — CM (из плашки, без ×), «+ Add person» добавляет ещё строку (с ×).
  // Строка: подпись, имя, подсказка проверки (✓ / ⚠), кнопка удаления. display:contents — ячейки в общей сетке.
  const MAX_PEOPLE = 10;
  const people = [];   // [{ row, input, hint }]
  function addPerson(value = '', { isCm = false } = {}) {
    const row = document.createElement('div');
    row.style.display = 'contents';
    row.innerHTML = `
      <label style="${MUTED}" title="${isCm ? 'Case Manager' : 'One more person'}: @mentioned in the posts">${isCm ? 'CM' : '@'}</label>
      <input maxlength="80" spellcheck="false" placeholder="Name for @mention" style="${INPUT}">
      <span style="min-width:0;font-size:11px;line-height:13px;white-space:normal"></span>
      ${isCm ? '<span></span>' : '<span data-remove role="button" title="Remove" style="cursor:pointer;color:#706e6b;font-size:15px;line-height:1;user-select:none">×</span>'}`;
    const p = { row, input: row.querySelector('input'), hint: row.querySelector('span') };
    p.input.value = value;
    peopleBox.appendChild(row);
    people.push(p);
    addPersonBtn.style.display = people.length >= MAX_PEOPLE ? 'none' : '';
    return p;
  }
  function removePerson(p) {
    p.row.remove();
    people.splice(people.indexOf(p), 1);
    addPersonBtn.style.display = '';
    onPeopleChange();
  }
  const cmPerson = addPerson('', { isCm: true });
  const cmInput = cmPerson.input;
  // Все непустые имена, без повторов (первое — CM, если указан)
  // Имя из поля: «@» в начале не нужен (его часто пишут по привычке) — так же чистит background
  const cleanName = (v) => String(v || '').trim().replace(/^@+/, '').trim();
  const allNames = () => [...new Set(people.map((p) => cleanName(p.input.value)).filter(Boolean))];
  // «✓ …» с полным именем, если нашли не по нему (alias, nickname, логин), и пометка «group» — видно, кто это
  const foundAs = (typed, u) => (u.fullName && u.fullName.toLowerCase() !== typed.toLowerCase() ? `: ${u.fullName}` : '')
    + (u.kind === 'group' ? ' (Chatter group)' : '');

  // ---------------- Посты ----------------
  // Тексты — по шаблонам из настроек. По умолчанию в child case:
  //   Hi {mentions},  /  {cursor} (строка для информации CM)  /  Please reply in the parent case {parent} …  /  Thanks
  // в родительский: «Sent child case to CM {cm}». @Имя из списка людей в тексте становится упоминанием.
  const postField = autoField(postInput, () => opts.post);
  const parentField = autoField(parentInput, () => opts.parentPost, { clean: (s) => s.trim() });

  function ownerText() {
    const cm = cleanName(cmInput.value);
    const owner = ownerName();
    if (!owner || owner.toLowerCase() === cm.toLowerCase()) return cm ? `CM @${cm}` : 'CM';
    return owner;
  }
  const textValues = () => ({
    job: jobInput.value.trim().toUpperCase(), parent: parentNumber, cm: cleanName(cmInput.value), names: allNames(),
    owner: ownerText(),
  });
  function refreshPost() {
    const v = textValues();
    subjectField.update(v);
    postField.update(v);
    parentField.update(v);
  }

  // Курсор — на место {cursor}, если текст ещё шаблонный
  postInput.addEventListener('focus', () => setTimeout(() => {
    if (!postField.untouched() || postField.cursor < 0) return;
    postInput.setSelectionRange(postField.cursor, postField.cursor);
  }, 0));

  // CM — из плашки (ERP: caseManagerName); пока поле не правили, следует за плашкой.
  // Проверка каждого имени: в Salesforce ровно один активный пользователь — по полному имени, alias, nickname или
  // логину (как «@» в Chatter) — тогда @Имя будет упоминанием.
  let autoCm = '';
  let infoToken = 0;
  let peopleTimer = null;
  const cleanCm = (cm) => { const v = String(cm || '').trim(); return v === '—' || v === '-' ? '' : v; };

  function setHint(p, text, color = '#706e6b') {
    p.hint.style.color = color;
    p.hint.textContent = text;
  }

  // ---------------- Новый владелец ----------------
  // Из настроек: CM (пока поле не правили, следует за CM), «остаётся у меня» (галочка снята; поставят — CM)
  // или постоянное имя — человек или очередь. Пусто — кейс остаётся у создателя.
  // ownerCheck — результат проверки имени: { name, found, many, kind } | null (ещё не проверяли)
  let autoOwner = '';
  let ownerFollowsCm = true;
  let ownerCheck = null;
  const ownerName = () => (ownerOn.checked ? cleanName(ownerInput.value) : '');

  function setOwnerHint(text, color = '#706e6b') {
    ownerHint.style.color = color;
    ownerHint.textContent = text;
  }

  // Кнопки быстрого выбора под полем Owner: «CM: Имя» и владельцы из настроек (по умолчанию PSM - Tier1).
  // Выбранный — подсвечен. Клик ставит галочку Owner и имя в поле.
  const CHIP = 'display:inline-block;padding:1px 8px;border-radius:10px;cursor:pointer;user-select:none;'
    + 'font-size:11px;line-height:16px;white-space:nowrap;border:1px solid ';
  function quickOwners() {
    const cm = cleanName(cmInput.value);
    const list = cm ? [{ name: cm, label: `CM: ${cm}`, cm: true }] : [];
    (Array.isArray(opts.quickOwners) ? opts.quickOwners : []).map(cleanName).filter(Boolean).forEach((name) => {
      if (!list.some((x) => x.name.toLowerCase() === name.toLowerCase())) list.push({ name, label: name });
    });
    return list;
  }
  function renderQuick() {
    const list = quickOwners();
    const current = ownerOn.checked ? cleanName(ownerInput.value).toLowerCase() : '';
    // Одна кнопка, и она уже выбрана, — показывать нечего
    const show = list.length > 1 || (list.length === 1 && list[0].name.toLowerCase() !== current);
    ownerQuick.style.display = show ? 'flex' : 'none';
    if (!show) { ownerQuick.innerHTML = ''; return; }
    ownerQuick.innerHTML = `<span style="${MUTED};font-size:11px;line-height:18px">Send to:</span>`
      + list.map((x, i) => {
        const on = x.name.toLowerCase() === current;
        return `<span role="button" data-quick="${i}" title="Owner: ${escapeHtml(x.name)}" style="${CHIP}`
          + `${on ? '#0176d3;background:#0176d3;color:#fff' : '#c9c9c9;background:#fff;color:#0176d3'}">`
          + `${on ? '✓ ' : ''}${escapeHtml(x.label)}</span>`;
      }).join('');
  }
  ownerQuick.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-quick]');
    const x = chip && quickOwners()[Number(chip.dataset.quick)];
    if (!x || saving) return;
    ownerOn.checked = true;
    ownerInput.value = x.name;
    // CM — поле снова следует за CM; другой владелец — остаётся, пока не сменят
    ownerFollowsCm = !!x.cm;
    autoOwner = x.cm ? x.name : autoOwner;
    onOwnerChange();
    unlock();
  });

  function showOwnerHint() {
    renderQuick();
    const name = cleanName(ownerInput.value);
    if (!ownerOn.checked) { setOwnerHint('The case stays with you'); return; }
    if (!name) { setOwnerHint('Empty: the case stays with you'); return; }
    if (!ownerCheck || ownerCheck.name !== name) { setOwnerHint(meta ? 'Checking…' : ''); return; }
    if (ownerCheck.kind === 'group') {
      setOwnerHint('⚠ A Chatter group cannot own a case: write a person or a queue, or untick', '#8e030f');
    } else if (ownerCheck.found && ownerCheck.kind === 'queue') {
      setOwnerHint(`✓ Will go to the queue ${ownerCheck.fullName || name}`, '#2e844a');
    } else if (ownerCheck.found) setOwnerHint(`✓ Will be the owner${foundAs(name, ownerCheck)}`, '#2e844a');
    else setOwnerHint(ownerCheck.many ? '⚠ Several users or queues with this name: write the full name or untick'
      : '⚠ Not found in Salesforce: fix the name or untick', '#8e030f');
  }

  function refreshOwner() {
    const cm = cmInput.value.trim();
    if (ownerFollowsCm && ownerInput.value === autoOwner) ownerInput.value = cm;
    autoOwner = cm;
    showOwnerHint();
  }

  // Номер родительского кейса и проверка всех имён (люди для @ и новый владелец) — одним запросом
  function loadInfo() {
    clearTimeout(peopleTimer);
    if (!meta || !openCaseId) return;
    const owner = ownerName();
    const names = allNames();
    const token = ++infoToken;
    people.forEach((p) => setHint(p, p.input.value.trim() ? 'Checking…'
      : p === cmPerson ? 'No CM' : ''));
    showOwnerHint();
    XT.sendToBackground({ type: 'SF_CHILD_CASE_INFO', parentId: openCaseId, names, owner })
      .then((r) => {
        if (token !== infoToken) return;
        if (r.parentNumber && r.parentNumber !== parentNumber) {
          // Номер кейса пришёл: тексты по шаблону с ним (правленые — заглушка [parent case] → номер)
          parentNumber = r.parentNumber;
          refreshPost();
        }
        people.forEach((p) => {
          const typed = cleanName(p.input.value);
          const u = r.users[typed];
          if (!u) return;
          if (u.found) setHint(p, `✓ Will be @mentioned${foundAs(typed, u)}`, '#2e844a');
          else setHint(p, u.many ? '⚠ Several users with this name: no @mention'
            : '⚠ Not found in Salesforce: no @mention', '#a96404');
        });
        if (owner && r.owner && r.owner.name === owner) ownerCheck = { ...r.owner };
        showOwnerHint();
      })
      .catch((err) => {
        if (token !== infoToken) return;
        people.forEach((p) => p.input.value.trim() && setHint(p, `⚠ ${err.message}`, '#8e030f'));
        if (owner) setOwnerHint(`⚠ ${err.message}`, '#8e030f');
      });
  }

  // Имена правят: текст постов и владелец — сразу, проверка в Salesforce — когда перестали печатать
  function onPeopleChange() {
    refreshOwner();
    refreshPost();
    clearTimeout(peopleTimer);
    people.forEach((p) => setHint(p, ''));
    peopleTimer = setTimeout(loadInfo, 600);
  }

  function onOwnerChange() {
    ownerInput.disabled = saving || !ownerOn.checked;
    showOwnerHint();
    refreshPost();   // {owner} в тексте поста
    clearTimeout(peopleTimer);
    peopleTimer = setTimeout(loadInfo, 600);
  }

  function setCm(cm) {
    autoCm = cleanCm(cm);
    cmInput.value = autoCm;
    refreshOwner();
    refreshPost();
    loadInfo();
  }

  // Поле CM нужно, пока включён хотя бы один пост; текст каждого поста — пока включён он
  function syncPostBox() {
    postBox.style.display = postOn.checked || parentOn.checked ? '' : 'none';
    postInput.style.display = postOn.checked ? '' : 'none';
    parentInput.style.display = parentOn.checked ? '' : 'none';
  }

  // После создания Create заблокирован, пока что-нибудь не изменят: Enter второй раз не создаст дубль
  let justCreated = false;

  function updateControls() {
    const ready = !!meta && !saving && !justCreated;
    createBtn.disabled = !ready;
    createBtn.style.opacity = ready ? '1' : '.6';
    [jobInput, subjectInput, ownerOn, postOn, postInput, parentOn, parentInput, ...people.map((p) => p.input)]
      .forEach((el) => { el.disabled = saving; });
    ownerInput.disabled = saving || !ownerOn.checked;
    addPersonBtn.style.pointerEvents = saving ? 'none' : '';
    ownerQuick.style.pointerEvents = saving ? 'none' : '';
    rtSelect.disabled = !meta || saving;
  }

  const NO_ACCESS_RE = /No Salesforce API access/i;
  let needsAccess = false;

  function loadMeta() {
    if (meta || metaLoading) return;
    setStatus('Loading record types…');
    metaLoading = XT.sendToBackground({ type: 'SF_CHILD_CASE_META' })
      .then((m) => {
        meta = m;
        needsAccess = false;
        fillRecordTypes();
        setStatus(m.hasJobField ? '' : '⚠ Job field not found on Case: the job will not be linked', '#8e030f');
        loadInfo();
      })
      .catch((err) => {
        needsAccess = NO_ACCESS_RE.test(err.message);
        // Первый раз: доступ к Salesforce API ещё не выдан — кнопка открывает окно, где Chrome его спросит
        if (needsAccess) {
          setStatus('Child case needs Salesforce API access (once). '
            + `<button type="button" data-f="grant" style="${BTN};height:22px;padding:0 8px;border:1px solid #0176d3;`
            + 'background:#fff;color:#0176d3">Grant Salesforce access</button>', '#514f4d');
        } else {
          setStatus(`⚠ ${escapeHtml(err.message)}`, '#8e030f');
        }
      })
      .finally(() => { metaLoading = null; updateControls(); });
  }

  async function create() {
    if (!meta || saving || justCreated || !openCaseId) return;
    const subject = subjectInput.value.trim();
    const jobId = jobInput.value.trim().toUpperCase();
    const postText = postInput.value.trim();
    if (!subject) { setStatus('Enter a subject', '#8e030f'); subjectInput.focus(); return; }
    if (jobId && !new RegExp(`^${JOB_ID_RE.source}$`, 'i').test(jobId)) {
      setStatus(`Not a job number: ${escapeHtml(jobId)}`, '#8e030f');
      jobInput.focus();
      return;
    }
    const parentText = parentInput.value.trim();
    if (postOn.checked && !postText) { setStatus('Enter the post text or untick the post', '#8e030f'); postInput.focus(); return; }
    if (parentOn.checked && !parentText) {
      setStatus('Enter the parent case post or untick it', '#8e030f');
      parentInput.focus();
      return;
    }
    // Ошибочное имя владельца — не создаём (background проверит ещё раз, даже если проверка тут не успела)
    const owner = ownerName();
    if (owner && ownerCheck && ownerCheck.name === owner && (!ownerCheck.found || ownerCheck.kind === 'group')) {
      setStatus('Fix the owner name or untick Owner', '#8e030f');
      ownerInput.focus();
      return;
    }
    saving = true;
    updateControls();
    setStatus('Creating…');
    try {
      const c = await XT.sendToBackground({
        type: 'SF_CREATE_CHILD_CASE',
        input: {
          parentId: openCaseId, recordTypeId: rtSelect.value, jobId, subject,
          ownerName: owner,
          // Люди для @упоминаний — общие для обоих постов: в тексте упоминанием становится каждое «@Имя» из списка
          mentions: allNames(),
          post: postOn.checked ? { text: postText } : null,
          parentPost: parentOn.checked ? { text: parentText } : null,
          visibility: visibility(),
        },
      });
      justCreated = true;
      // Запомнить выбор для следующей формы (Settings: Remember my last choice)
      if (opts.remember) {
        const rt = rtSelect.options[rtSelect.selectedIndex];
        chrome.storage.local.set({ [LAST_KEY]: {
          recordType: rt ? rt.textContent : '', postOn: postOn.checked, parentOn: parentOn.checked, ownerOn: ownerOn.checked,
        } }).catch(() => {});
      }
      let html = `✓ Created <a href="/lightning/r/Case/${escapeHtml(c.id)}/view" style="color:#0176d3;font-weight:700">`
        + `${escapeHtml(c.caseNumber || c.id)}</a> · ${escapeHtml(c.recordType)}`
        + `${c.owner ? ` · Owner: <b>${escapeHtml(c.owner)}</b>` : ''}`;
      // Итог по каждому посту: опубликован (с предупреждением про @) или нет — текст остаётся в поле
      const postLine = (p, where) => {
        if (!p) return '';
        if (p.ok) {
          return `<br>💬 Posted to the ${where} case`
            + `${p.warning ? ` <span style="color:#a96404">· ⚠ ${escapeHtml(p.warning)}</span>` : ''}`;
        }
        return `<br><span style="color:#8e030f">⚠ Not posted to the ${where} case: ${escapeHtml(p.error)}. `
          + 'The text is still in the form: copy it to the feed.</span>';
      };
      // Кейс и посты есть, а владелец не сменился — кейс остаётся у создателя
      if (c.ownerChange && !c.ownerChange.ok) {
        html += `<br><span style="color:#8e030f">⚠ Owner not changed: ${escapeHtml(c.ownerChange.error)}. `
          + 'The case stays with you: change the owner in Salesforce.</span>';
      }
      // Salesforce сменил владельца родительского кейса — скрипт вернул прежнего (или не смог)
      const po = c.parentOwner;
      if (po && po.restored) {
        html += `<br><span style="${MUTED}">Salesforce moved the parent case to ${escapeHtml(po.changedTo || 'another owner')}: `
          + `owner restored to ${escapeHtml(po.owner || 'you')}.</span>`;
      } else if (po) {
        html += `<br><span style="color:#8e030f">⚠ Salesforce moved the parent case to ${escapeHtml(po.changedTo || 'another owner')} `
          + `and it could not be restored: ${escapeHtml(po.error)}. Set the owner back in Salesforce.</span>`;
      }
      html += postLine(c.post, 'child') + postLine(c.parentPost, 'parent');
      // Пост в открытом кейсе появится в его ленте после обновления страницы
      if (c.parentPost && c.parentPost.ok) html += ` <span style="${MUTED}">(refresh to see it in the feed)</span>`;
      setStatus(html, '#2e844a');
    } catch (err) {
      setStatus(`⚠ ${escapeHtml(err.message)}`, '#8e030f');
    } finally {
      saving = false;
      updateControls();
    }
  }

  function close() {
    open = false;
    openCaseId = null;
    form.remove();
  }

  createBtn.addEventListener('click', create);
  jobInput.addEventListener('input', refreshPost);
  postOn.addEventListener('change', syncPostBox);
  parentOn.addEventListener('change', syncPostBox);
  // Имена правят руками (строки добавляются — слушаем весь список)
  peopleBox.addEventListener('input', onPeopleChange);
  ownerInput.addEventListener('input', onOwnerChange);
  ownerOn.addEventListener('change', onOwnerChange);
  peopleBox.addEventListener('click', (event) => {
    const x = event.target.closest('[data-remove]');
    const p = x && people.find((q) => q.row.contains(x));
    if (p && !saving) removePerson(p);
  });
  addPersonBtn.addEventListener('click', () => {
    if (saving || people.length >= MAX_PEOPLE) return;
    addPerson().input.focus();
  });
  // Любая правка после создания — это уже новый кейс: Create снова доступен
  const unlock = () => {
    if (!justCreated) return;
    justCreated = false;
    updateControls();
  };
  [jobInput, subjectInput, ownerOn, ownerInput, postOn, postInput, parentOn, parentInput, peopleBox].forEach((el) => el.addEventListener(
    el.type === 'checkbox' ? 'change' : 'input', unlock));
  $('cancel').addEventListener('click', () => { close(); notify(); });
  // Клавиши в полях не должны доходить до горячих клавиш Salesforce; Enter в строке — создать, Esc — закрыть.
  // В тексте поста Enter — новая строка.
  ['keydown', 'keyup', 'keypress'].forEach((type) => form.addEventListener(type, (event) => {
    event.stopPropagation();
    if (type !== 'keydown') return;
    if (event.key === 'Enter' && event.target.tagName === 'INPUT' && event.target.type !== 'checkbox') {
      event.preventDefault();
      create();
    }
    if (event.key === 'Escape') { close(); notify(); }
  }));
  // Клики формы не должны доходить до обработчика плашки
  form.addEventListener('click', (event) => {
    event.stopPropagation();
    if (event.target.closest('[data-f="grant"]')) {
      XT.sendToBackground({ type: 'OPEN_SF_GRANT' })
        .catch((err) => setStatus(`⚠ ${escapeHtml(err.message)}`, '#8e030f'));
    }
  });
  // Окно доступа закрылось — страница снова в фокусе: пробуем ещё раз
  window.addEventListener('focus', () => { if (open && needsAccess && !meta) loadMeta(); });

  const notify = () => { if (typeof XT.childCase.onChange === 'function') XT.childCase.onChange(); };

  // ---------------- Для плашки ----------------
  XT.childCase = {
    onChange: null,   // плашка: перерисовать себя

    caseIdFromPath: () => { const m = location.pathname.match(CASE_PATH_RE); return m ? m[1] : null; },

    // Столбец с кнопкой справа на плашке (data-act="child" ловит обработчик плашки).
    // Иконка — мама-медведица и медвежонок: родительский кейс и child case.
    buttonHtml() {
      if (!enabled) return '';
      return `<div style="flex:none;display:flex;align-items:center;padding-left:12px;border-left:1px solid #e5e5e5">
        <span data-act="child" role="button" title="${open ? 'Close the form' : 'Create a child case of this case in Salesforce'}"
          style="display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border:1px solid ${open ? '#0176d3' : '#c9c9c9'};
            border-radius:4px;cursor:pointer;color:#0176d3;font-weight:600;white-space:nowrap;user-select:none;
            background:${open ? '#eef4ff' : '#fff'}">${BEARS}${open ? 'Close' : 'Child case'}</span></div>`;
    },

    toggle(caseId, jobId, cm) {
      if (!enabled || !caseId) return;
      if (open && openCaseId === caseId) { close(); return; }
      open = true;
      openCaseId = caseId;
      justCreated = false;
      parentNumber = '';
      jobInput.value = jobId || '';
      // Галочки — из настроек (или последний выбор, если включено Remember)
      const r = remembered();
      const pick = (key) => (r && typeof r[key] === 'boolean' ? r[key] : opts[key] !== false);
      postOn.checked = pick('postOn');
      parentOn.checked = pick('parentOn');
      syncPostBox();
      form.querySelectorAll('[data-vis]').forEach((n) => {
        n.textContent = visibility() === 'AllUsers' ? '· All Users' : '· Xometry Only';
      });
      // Новые тексты по шаблонам: сбрасываем «нетронутость», иначе остался бы текст прошлого кейса
      subjectField.reset();
      postField.reset();
      parentField.reset();
      // Новый кейс — снова только CM и постоянные люди из настроек: добавленные в прошлый раз убираем
      people.slice(1).forEach((p) => { p.row.remove(); });
      people.length = 1;
      addPersonBtn.style.display = '';
      (Array.isArray(opts.mentions) ? opts.mentions : []).map(cleanName).filter(Boolean)
        .slice(0, MAX_PEOPLE - 1).forEach((name) => addPerson(name));
      // Владелец — по настройке: CM / остаётся у меня / постоянное имя (человек или очередь)
      const fixedOwner = opts.ownerMode === 'name' ? cleanName(opts.ownerName) : '';
      ownerFollowsCm = !fixedOwner;
      ownerOn.checked = r && typeof r.ownerOn === 'boolean' ? r.ownerOn : opts.ownerMode !== 'me';
      ownerInput.value = fixedOwner;
      autoOwner = '';
      ownerCheck = null;
      setCm(cm);
      ownerInput.disabled = !ownerOn.checked;
      setStatus('');
      fillRecordTypes();
      updateControls();
      loadMeta();
      // Курсор — на место {cursor} в теме, иначе в конец (после номера джобы)
      setTimeout(() => {
        subjectInput.focus();
        const end = subjectInput.value.length;
        const pos = subjectField.untouched() && subjectField.cursor >= 0 ? Math.min(subjectField.cursor, end) : end;
        subjectInput.setSelectionRange(pos, pos);
      }, 0);
    },

    // CM из плашки догрузился (или изменился после ↻), а поле не правили — подставляем
    suggestCm(cm) {
      const next = cleanCm(cm);
      if (!open || next === autoCm || cmInput.value !== autoCm) return;
      setCm(next);
    },

    // Форма — справа от содержимого плашки; другой кейс — форма закрывается. true — форма показана
    attach(container, caseId) {
      if (!open || !enabled) { form.remove(); return false; }
      if (caseId !== openCaseId) { close(); return false; }
      if (form.parentElement !== container) container.appendChild(form);
      return true;
    },
  };

  XT.settings.watch(SCRIPT_ID, (on) => {
    enabled = on;
    if (!on) close();
    notify();
  });
})();
