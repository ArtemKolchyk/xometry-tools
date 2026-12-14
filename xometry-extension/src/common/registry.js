// Реестр сайтов и скриптов. По нему строится popup и берутся значения по умолчанию.
// Новый скрипт = запись здесь + блок content_scripts в manifest.json.
// stub: true — заглушка: видна в popup, но не включается.
// general: true — общие скрипты: работают на всех (не заглушечных) сайтах из списка.
// settings: true — не сайт, а страница общих настроек расширения (src/popup/settings-page.js).
// admin: true (у скрипта или у сайта целиком) — только в админском режиме (XT.prefs.adminMode):
//   без него скрипт скрыт в popup и не запускается, даже если его переключатель включён.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  const sites = [
    {
      id: 'settings',
      name: 'Settings',
      host: 'Whole extension',
      settings: true,
      matches: [],
    },
    {
      id: 'general',
      name: 'General',
      host: 'All supported sites',
      general: true,
      matches: [],   // заполняется ниже из остальных сайтов
    },
    {
      id: 'sf-queue',
      name: 'Salesforce',
      host: '*.lightning.force.com',
      matches: ['https://*.lightning.force.com/*'],
      // Разделы списка в popup (поле group у скрипта); скрипты без раздела — после них
      groups: [
        { id: 'case-list', name: 'Case list' },
        { id: 'case-page', name: 'Case page' },
        { id: 'partners', name: 'Partners' },
      ],
    },
    {
      id: 'qcc',
      name: 'QC Center',
      host: '*.xometry.com/qc-center-app',
      matches: ['https://*.xometry.com/qc-center-app/*'],
    },
    {
      id: 'erp',
      name: 'ERP',
      host: 'www.xometry.com/erp',
      matches: ['https://www.xometry.com/erp/*'],
      stub: true,
    },
    // Автоматическая проверка документов партнёра (CofC, сертификаты, отчёты…): сами работают на своих сайтах
    // (manifest), здесь — отдельный пункт меню popup. Пока только в админском режиме
    {
      id: 'documents',
      name: 'Documents',
      host: 'Automated checks of partner documents',
      matches: [],
      admin: true,
    },
    // Временные скрипты (под разовые процессы): сами работают на своих сайтах (manifest), здесь — только
    // отдельный пункт меню popup, чтобы их было легко найти и потом убрать
    {
      id: 'temporary',
      name: 'Temporary',
      host: 'Short-term tools: removed when no longer needed',
      matches: [],
    },
    // page — не сайт, а страница popup (списки Partners / Customers, src/popup/watchlist-editor.js); внизу меню
    {
      id: 'partners',
      name: 'Partners',
      host: 'Marked on SF cases sidebar cards',
      page: 'watchlist',
      kind: 'partners',
      matches: [],
    },
    {
      id: 'customers',
      name: 'Customers',
      host: 'Marked on SF cases sidebar cards',
      page: 'watchlist',
      kind: 'customers',
      matches: [],
    },
  ];

  sites.find((s) => s.general).matches = sites
    .filter((s) => !s.general && !s.stub)
    .flatMap((s) => s.matches);

  const scripts = [
    {
      id: 'text-highlighter',
      site: 'general',
      name: 'Text highlighter',
      description: 'Highlight names and phrases with your own colors. Several texts per rule: separate with commas. '
        + 'On overlap the upper rule wins.',
      editor: 'highlight-rules',
    },
    {
      id: 'auto-refresh',
      site: 'general',
      name: 'Auto refresh',
      description: 'Reloads the page on a timer. Mouse movement and scrolling are ignored: only clicks and key presses '
        + 'count as activity. Never reloads while a field or an open editor (e.g. an email) has text.',
      defaultEnabled: false,
      editor: 'auto-refresh',
      options: { intervalMin: 5, pauseWhenActive: true, idleSec: 60 },
    },
    {
      id: 'sf-erp-sidebar',
      site: 'sf-queue',
      group: 'case-list',
      name: 'SF cases sidebar',
      description: 'ERP info cards next to each case in the queue: inspection type, part IDs. ITAR cases: see Settings. '
        + 'A Pending case with no reply gets a colored corner: purple after 2 hours, red after 4 (needs Salesforce '
        + 'API access).',
      cachePrefix: 'erpjob6:',
      editor: 'erp-sidebar',
      // pendingWait — уголок на карточке кейса в Pending без ответа: warnHours — оранжевый, alertHours — красный
      options: { pendingWait: true, warnHours: 2, alertHours: 4 },
      // Доступ нужен только для уголков Pending без ответа: без него карточки работают как раньше
      permissions: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
      permissionsLabel: 'Salesforce API access',
      partnerCachePrefix: 'erpvendor1:',   // статистика партнёра (Jobs completed) по acceptedVendor
      customerCachePrefix: 'erpcustomer2:',   // клиент джобы: компания, контакт, email, CM (GraphQL)
      actions: [
        { id: 'refresh-all', label: 'Refresh all' },
      ],
    },
    {
      id: 'sf-queue-summary',
      site: 'sf-queue',
      group: 'case-list',
      name: 'Queue summary',
      description: 'Bar in the case list header: total cases, ITAR / non-ITAR, and cases by status (New, Pending, '
        + 'Response Received, Inspection In Progress, Management Review), overdue cases with a checkbox to color their rows. '
        + 'Overdue: more than N hours since the case appeared in the queue or since its last Pending, set on the bar. '
        + 'Counting from Pending needs Salesforce API access. Off by default.',
      defaultEnabled: false,
      // overdueFrom: 'opened' (Date/Time Opened) | 'pending' (last Pending, case history via Salesforce API)
      options: { highlightOverdue: false, overdueHours: 48, overdueFrom: 'opened' },
      // Тот же доступ, что у Case timeline: нужен только для отсчёта от Pending
      permissions: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
      permissionsLabel: 'Salesforce API access',
    },
    {
      id: 'sf-new-case-alert',
      site: 'sf-queue',
      group: 'case-list',
      name: 'New case alert',
      description: 'Tells you when a new case appears in your case list: a Windows notification (click to open '
        + 'the case), a sound and the tab title. With Salesforce API access it checks the whole list view every few '
        + 'minutes, even with the tab closed; without it — the open list after each Auto refresh. Off by default.',
      defaultEnabled: false,
      editor: 'new-case',
      // Те же значения по умолчанию — NCA_DEFAULTS в src/background/new-case-alert.js
      options: { notify: true, sound: true, title: true, onlyNew: true, skipItar: true, intervalMin: 2 },
      // Без разрешения нет только уведомлений Windows: звук и заголовок вкладки работают
      permissions: { permissions: ['notifications'] },
      permissionsLabel: 'Windows notifications',
    },
    {
      id: 'sf-case-timeline',
      site: 'sf-queue',
      group: 'case-list',
      name: 'Case timeline',
      description: 'On SF cases sidebar cards: when a colleague took the case (first owner change to a person), when it went '
        + 'to Pending, and the time in between. ⏳ — still in work. Works together with the SF cases sidebar.',
      admin: true,
      defaultEnabled: false,
      cachePrefix: 'sfhist1:',
      // Опциональные разрешения: запрашиваются кнопкой в popup, у обычных пользователей их нет.
      // permissionsRequired — без них скрипт не работает вовсе: о таких напоминают плашка в Salesforce и баннер popup
      permissions: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
      permissionsRequired: true,
      permissionsLabel: 'Salesforce API access',
    },
    {
      id: 'sf-staff-stats',
      site: 'sf-queue',
      group: 'case-list',
      name: 'Staff stats',
      description: 'Table to the right of Queue summary, one row per employee: cases with an email they sent, parts in '
        + 'those jobs, average time per part (taken → Pending, as Case timeline) and emails sent. Periods: current '
        + 'shift of each employee (emails with no break over 6 hours), last 7 days, this month, or custom dates '
        + '(up to 93 days).',
      admin: true,
      defaultEnabled: false,
      // Строки таблицы: имена пользователей Salesforce, как в CreatedBy.Name (не больше 20)
      employees: [
        'Artem Kolchyk', 'Amy Bailey', 'Aleksandar Ostojić', 'Frank Toutloff', 'Dimitria Thomas',
        'Timothy Hartlove', 'Lindsey Wong', 'Matthew Spoden', 'Yitzhak Ramirez',
      ],
      // period — day (смена) | week | month (с 1-го числа) | custom (customFrom…customTo включительно, YYYY-MM-DD);
      // collapsed — свёрнута до строки Team
      options: { period: 'day', collapsed: false, customFrom: '', customTo: '' },
      // Ссылка ↗ на плашке: отчёт Salesforce «VQC Cases with emails sent Today» с фильтром по владельцу
      reportId: '00O3u0000078Mp8EAE',
      histCachePrefix: 'staffhist1:',   // caseId → первый цикл кейса (взят → Pending), только завершённые
      partsCachePrefix: 'staffparts1:',   // jobId → число деталей (line items)
      permissions: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
      permissionsRequired: true,
      permissionsLabel: 'Salesforce API access',
    },
    {
      id: 'sf-case-erp-button',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Open case job in ERP',
      description: 'Adds an ERP button to Salesforce Case records when a job number is present.',
    },
    {
      id: 'sf-take-case',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Take case',
      description: 'Take case button under Change Case Owner: assigns the open case to you. In a queue — at once; '
        + 'owned by a colleague — asks first (Assign to me / Cancel). The case updates on the page without a reload. '
        + 'Salesforce does not allow a new owner in Pending status: below — what to do then.',
      editor: 'take-case',
      // Те же значения по умолчанию — TAKE_CASE_DEFAULTS в service-worker.js (background читает настройки сам)
      // reloadAfter — полная перезагрузка страницы после назначения (читает только content script)
      options: { lockedMode: 'ask', tempStatus: 'New', closedToo: false, reloadAfter: false },
      permissions: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
      permissionsRequired: true,
      permissionsLabel: 'Salesforce API access',
    },
    {
      id: 'sf-case-info-panel',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Case ERP panel',
      description: 'Under the Case header: customer, partner (jobs completed), CM, internal notes of the job and '
        + 'staff notes of the order (click to expand). ▲! marks names from your Partners / Customers lists.',
    },
    {
      id: 'sf-case-shipping-block',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Shipping block toggle',
      description: 'On the Case ERP panel: the Partner Shipping Block switch of the job. On — the partner cannot ship '
        + 'to the customer, Off — can. Changes ERP: every switch asks to confirm. Off by default.',
      defaultEnabled: false,
    },
    {
      id: 'sf-child-case',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Child case',
      description: 'On the Case ERP panel: + Child case opens a short form (record type — Case Mgmt by default, '
        + 'job, subject) and creates a child case of the open case in Salesforce. Other fields get the defaults of '
        + 'the New Case form. Works together with the Case ERP panel.',
      defaultRecordType: 'Case Mgmt',
      editor: 'child-case',
      // Что стоит в форме при открытии. Шаблоны: {job}, {parent}, {cm}, {owner}, {mentions}, {cursor} — см. child-case-editor.js.
      // ownerMode: 'cm' (владелец — CM) | 'me' (остаётся у создателя) | 'name' (ownerName: человек или очередь).
      // visibility постов: 'InternalUsers' (Xometry Only) | 'AllUsers'. remember — запоминать тип записи и галочки.
      options: {
        recordType: 'Case Mgmt',
        subject: '{job} ',
        post: 'Hi {mentions},\n{cursor}\n\nPlease reply in the parent case {parent} when I can continue VQC.\nThanks',
        parentPost: 'Sent child case to {owner}',
        postOn: true,
        parentOn: true,
        ownerMode: 'cm',
        ownerName: '',
        // Кнопки быстрого выбора владельца под полем Owner (кроме CM, он есть всегда): люди или очереди
        quickOwners: ['PSM - Tier1'],
        mentions: [],
        visibility: 'InternalUsers',
        remember: false,
      },
      permissions: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
      permissionsRequired: true,
      permissionsLabel: 'Salesforce API access',
    },
    {
      id: 'sf-case-cc-check',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Additional VQC Email check',
      description: 'On Send from a Case: if the Additional VQC Email (when it differs from Web Email) is not among '
        + 'the recipients, asks to add it to CC or send without it.',
    },
    {
      id: 'sf-case-quick-text',
      site: 'sf-queue',
      group: 'case-page',
      name: 'Case quick text',
      description: 'Your own buttons on a Case: each inserts its text where the cursor is. Drag ⠿ to reorder.',
      editor: 'quick-text',
      actions: [
        { id: 'arrange', label: 'Arrange on page' },
      ],
    },
    {
      id: 'partner-rating',
      site: 'sf-queue',
      group: 'partners',
      name: 'Partner rating',
      description: 'Your personal 🔴 🟡 🟢 rating of partners. Right-click a contact name (or selected text) → '
        + 'Partner rating. Stored only in this browser: use Export for a backup.',
      editor: 'partner-rating',
    },
    {
      id: 'sf-placeholder',
      site: 'sf-queue',
      name: 'More Salesforce tools',
      description: 'Placeholder for upcoming Salesforce scripts.',
      stub: true,
    },
    {
      id: 'qcc-quick-verdict',
      site: 'qcc',
      name: 'Quick verdict',
      description: 'Accept All / Follow up / Reject All buttons in the Submit Verdict dialog: fill status, reason and '
        + 'quantities (Follow up — status and reason Other, quantities untouched). '
        + 'Shows whether the Xometry CofC is stamped; Submit with ACCEPT and no stamp asks to confirm.',
    },
    {
      id: 'qcc-part-info',
      site: 'qcc',
      name: 'Part info bar',
      description: 'Bar in the dark page header: part number with a Copy button, and the Xometry documents for the '
        + 'partner from ERP — ballooned drawing and report template (Formal Inspection). Click to open.',
    },
    {
      id: 'qcc-cofc-check',
      site: 'documents',
      name: 'Document check',
      description: 'QC Center, card on a part page (drag to move, resize from the corner), a tab for each document '
        + 'the part requires (Material Cert, Traceability, CofC, Report…). CofC: checked against the customer PO '
        + '(PO number and line), the ERP job and the template Xometry issued — part number, revision, quantity, '
        + 'material, finish, name, date, signature — and its Material Lot # is looked for in the material cert. '
        + 'Material Cert: text or scan, material. Report: Excel template, part in the file name. Scans: check manually. '
        + '🤖 AI (needs an Anthropic API key below): Claude reads the drawing, customer PO, Xometry PO and ERP, then '
        + 'checks Material Cert, Traceability, Finish Cert and CofC — verdict, reasons and key data on those tabs. Haiku by '
        + 'default, re-check with Sonnet / Opus. Skipped for material when a Material Verification case is VQC Pass.',
      editor: 'ai-key',
    },
    {
      id: 'sf-std-template',
      site: 'temporary',
      name: 'New STD templates',
      description: 'Salesforce, Standard cases: a mark on the SF cases sidebar card — Tmpl ✓ (partner on '
        + 'VQC_partner_list, template in ERP), Tmpl ✗ (on the list, no template yet), Tmpl opt (not on the list), '
        + 'Tmpl n/a (3D printing / sheet metal). Same info on the Case ERP panel. '
        + 'Reads VQC_partner_list with your Google login: needs Google Sheets access.',
      permissions: { origins: ['https://docs.google.com/*'] },
      permissionsLabel: 'Google Sheets access',
    },
    {
      id: 'erp-placeholder',
      site: 'erp',
      name: 'ERP job helpers',
      description: 'Placeholder for upcoming ERP page scripts.',
      stub: true,
    },
  ];

  const getSite = (id) => sites.find((s) => s.id === id);

  // Шаблон адреса из manifest ('https://*.lightning.force.com/*') → RegExp
  const matchPatternRe = (pattern) =>
    new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  const isAdminScript = (script) => !!(script.admin || (getSite(script.site) || {}).admin);

  XT.registry = {
    sites,
    scripts,
    getSite,
    matchPatternRe,
    getScript: (id) => scripts.find((s) => s.id === id),
    scriptsForSite: (siteId) => scripts.filter((s) => s.site === siteId),
    isAdminScript,
    // Доступен ли скрипт / сайт при текущем режиме
    scriptAvailable: (script, adminMode) => adminMode || !isAdminScript(script),
    siteAvailable: (site, adminMode) => adminMode || !site.admin,
  };
})();
