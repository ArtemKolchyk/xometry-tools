// Настройки скрипта «Child case»: что стоит в форме при открытии — тексты (шаблоны), галочки, тип записи,
// владелец, постоянные люди для @упоминаний, видимость постов. Значения по умолчанию — options в registry.js.
'use strict';

function renderChildCaseEditor(scriptId) {
  const defaults = XT.registry.getScript(scriptId).options;
  const OWNER_MODES = [
    ['cm', 'The CM'],
    ['me', 'Stays with me'],
    ['name', 'This person or queue:'],
  ];
  const VISIBILITY = [
    ['InternalUsers', 'Xometry Only'],
    ['AllUsers', 'All Users'],
  ];

  const input = (props = {}) => el('input', { type: 'text', className: 'hl-text', spellcheck: false, ...props });
  const select = (list) => el('select', { className: 'ar-select' },
    list.map(([v, label]) => el('option', { value: v, textContent: label })));

  const recordType = input({ maxLength: 80, placeholder: defaults.recordType });
  const postOn = el('input', { type: 'checkbox' });
  const parentOn = el('input', { type: 'checkbox' });
  const ownerMode = select(OWNER_MODES);
  const ownerName = input({ maxLength: 80, placeholder: 'Name or queue' });
  const quick = input({ maxLength: 400, placeholder: 'e.g. PSM - Tier1' });
  const mentions = input({ maxLength: 400, placeholder: 'e.g. Jane Smith, John Brown' });
  const visibility = select(VISIBILITY);
  const subject = input({ maxLength: 255 });
  const post = el('textarea', { className: 'qt-text cc-text', rows: 6, maxLength: 3000, spellcheck: true });
  const parentPost = input({ maxLength: 1000, spellcheck: true });
  const remember = el('input', { type: 'checkbox' });
  const reset = el('button', { type: 'button', className: 'btn', textContent: 'Reset texts to default' });

  const row = (label, control) => el('label', { className: 'ar-row cc-row' }, [el('span', { className: 'cc-label' }, [label]), control]);
  const box = el('div', { className: 'ar-editor' }, [
    el('div', { className: 'muted' }, ['What the form shows when you open it. Everything can still be changed in the form.']),
    row('Record type', recordType),
    row('Owner', el('span', { className: 'cc-pair' }, [ownerMode, ownerName])),
    row('Quick owners', quick),
    el('div', { className: 'muted cc-hint' }, ['Buttons under Owner in the form, next to "CM": one click sends the case '
      + 'there. People or queues, separated by commas.']),
    row('Always @mention', mentions),
    el('label', { className: 'ar-row' }, [postOn, ' Post to the child case']),
    el('label', { className: 'ar-row' }, [parentOn, ' Post to the parent case']),
    row('Posts are seen by', visibility),
    el('div', { className: 'cc-sep' }),
    row('Subject', subject),
    el('div', { className: 'cc-label' }, ['Post to the child case']),
    post,
    row('Parent case post', parentPost),
    el('div', { className: 'muted' }, ['In the texts: {job} job number, {parent} parent case number, {cm} the CM, '
      + '{owner} who gets the case ("CM @name" or the queue), {mentions} everyone to @mention, '
      + '{cursor} where the cursor goes.']),
    el('div', { className: 'ar-row' }, [reset]),
    el('label', { className: 'ar-row' }, [remember, ' Remember my last record type and ticks (instead of the ones above)']),
  ]);

  let opts = null;
  let saveTimer = 0;

  // У chrome.storage.sync лимит записей в минуту — изменения склеиваются
  function save(delay = 400) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, delay);
  }

  function flush() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    XT.options.set(scriptId, opts)
      .then(() => showMessage('Child case settings saved'))
      .catch((e) => showMessage(e.message, true));
  }

  const splitNames = (v) => [...new Set(String(v || '').split(/[,;\n]/)
    .map((s) => s.trim().replace(/^@+/, '').trim()).filter(Boolean))].slice(0, 9);

  function syncOwner() {
    const on = ownerMode.value === 'name';
    ownerName.disabled = !on;
    ownerName.classList.toggle('off', !on);
  }

  function fill() {
    recordType.value = opts.recordType || '';
    postOn.checked = opts.postOn !== false;
    parentOn.checked = opts.parentOn !== false;
    ownerMode.value = OWNER_MODES.some(([v]) => v === opts.ownerMode) ? opts.ownerMode : 'cm';
    ownerName.value = opts.ownerName || '';
    mentions.value = (Array.isArray(opts.mentions) ? opts.mentions : []).join(', ');
    quick.value = (Array.isArray(opts.quickOwners) ? opts.quickOwners : []).join(', ');
    visibility.value = opts.visibility === 'AllUsers' ? 'AllUsers' : 'InternalUsers';
    subject.value = opts.subject;
    post.value = opts.post;
    parentPost.value = opts.parentPost;
    remember.checked = !!opts.remember;
    syncOwner();
  }

  // Текстовые поля: пустое значение = по умолчанию
  const text = (control, key, delay = 600) => {
    control.addEventListener('input', () => { opts[key] = control.value.trim() ? control.value : defaults[key]; save(delay); });
    control.addEventListener('change', () => { control.value = opts[key]; });
  };
  text(subject, 'subject');
  text(post, 'post');
  text(parentPost, 'parentPost');
  recordType.addEventListener('input', () => { opts.recordType = recordType.value.trim() || defaults.recordType; save(600); });
  recordType.addEventListener('change', () => { recordType.value = opts.recordType; });
  ownerName.addEventListener('input', () => { opts.ownerName = ownerName.value.trim(); save(600); });
  mentions.addEventListener('input', () => { opts.mentions = splitNames(mentions.value); save(600); });
  mentions.addEventListener('change', () => { mentions.value = opts.mentions.join(', '); });
  quick.addEventListener('input', () => { opts.quickOwners = splitNames(quick.value); save(600); });
  quick.addEventListener('change', () => { quick.value = opts.quickOwners.join(', '); });
  ownerMode.addEventListener('change', () => { opts.ownerMode = ownerMode.value; syncOwner(); save(); });
  visibility.addEventListener('change', () => { opts.visibility = visibility.value; save(); });
  postOn.addEventListener('change', () => { opts.postOn = postOn.checked; save(); });
  parentOn.addEventListener('change', () => { opts.parentOn = parentOn.checked; save(); });
  remember.addEventListener('change', () => { opts.remember = remember.checked; save(); });
  reset.addEventListener('click', () => {
    ['subject', 'post', 'parentPost'].forEach((k) => { opts[k] = defaults[k]; });
    fill();
    save(0);
  });
  window.addEventListener('pagehide', flush);

  XT.options.get(scriptId).then((o) => {
    opts = o;
    fill();
  });

  return box;
}
