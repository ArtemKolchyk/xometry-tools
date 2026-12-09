// История версий: Settings → About (src/popup/settings-page.js) и раздел What's new в гайде (src/guide/guide.js).
// Новая версия — запись сверху. items: [текст, id раздела гайда (необязательно)].
// Окно «What's new» после обновления показывает записи новее той версии, что была у пользователя.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  XT.changelog = [
    ['1.2.3', [
      ['New Temporary section. First tool: New STD templates — a mark on Standard case cards: must the partner use '
        + 'the Xometry report template and is it already in ERP.', 'sf-std-template'],
      ['SF cases sidebar: a purple corner on the card when a Pending case has had no reply for 2 hours, red after 4 '
        + '(hours in the SF cases sidebar settings).', 'pending-wait'],
      ['ERP sidebar is now called SF cases sidebar. Same tool, your settings are kept.', 'sf-erp-sidebar'],
      ['Quick verdict: Follow up also sets Reason to Other.', 'qcc-quick-verdict'],
      ['Case ERP panel: "Ships to" under Partner Shipping Block — Xometry or straight to the Customer.',
        'sf-case-shipping-block'],
    ]],
    ['1.2.2', [
      ['Child case: send the case to the CM or to the PSM - Tier1 queue in one click (Send to: under Owner).',
        'sf-child-case'],
      ['Child case settings: record type, owner (the CM, you, or a person or queue), quick owners, people to always '
        + '@mention, which posts are ticked, post visibility and your own texts.', 'sf-child-case'],
      ['📖 Guide button at the top of the popup.', 'popup'],
    ]],
    ['1.2.1', [
      ['User guide: ? in the popup opens the part about what you are looking at.', 'popup'],
      ['Salesforce API access in one click: a reminder on Salesforce pages and in the popup; Take case opens the '
        + 'window itself and takes the case right after.', 'sf-api-access'],
      ['New case alert: a Windows notification, a sound and the tab title when a new case appears in the queue. '
        + 'With Salesforce API access the whole list is checked every few minutes, no reload needed (off by default).',
      'sf-new-case-alert'],
      ['Fixed: Take case and Child case said "Turn on … in the extension popup first" if their switch was never '
        + 'touched.', 'sf-take-case'],
    ]],
    ['1.2.0', [
      ['Take case: a button under Change Case Owner assigns the open case to you. Pending cases are handled '
        + 'too (temporary status, set in the script settings).', 'sf-take-case'],
      ['Part info bar in QC Center: part number with Copy, the ballooned drawing and report template from ERP '
        + '(open or download), their versions and the part revision.', 'qcc-part-info'],
      ['Quick verdict: new Follow up button.', 'qcc-quick-verdict'],
      ['Child case: the parent case keeps its owner.', 'sf-child-case'],
      ['Popup: shorter script list, each script opens its own settings. The SF queue tab is now Salesforce.', 'popup'],
      ['Case quick text: new buttons go above the email editor by default.', 'sf-case-quick-text'],
      ['Usage stats: which scripts are on and how often they are used (Settings → Usage stats).', 'settings'],
    ]],
    ['1.0.3', [['Child case: people and Chatter groups are found the way Chatter\'s "@" finds them.', 'sf-child-case']]],
    ['1.0.2', [['Child case: choose the owner of the new case (the CM by default).', 'sf-child-case']]],
    ['1.0.1', [['Child case: @mention several people.', 'sf-child-case']]],
    ['1.0.0', [['Child case: ready-to-edit posts to the Case Manager in the child and parent case.', 'sf-child-case']]],
    ['0.9.0', [['Child case: create a child case of the open Case from a short form.', 'sf-child-case']]],
    ['0.8.0', [['Queue summary: a bar in the case list header with total cases, ITAR / non-ITAR, cases by status '
      + 'and overdue cases, whose rows can be colored.', 'sf-queue-summary']]],
    ['0.7.3', [['Quick verdict: shows whether the Xometry CofC is stamped; ACCEPT without the stamp asks to confirm.',
      'qcc-quick-verdict']]],
    ['0.7.2', [
      ['Shipping block toggle: switch the Partner Shipping Block right from the Case.', 'sf-case-shipping-block'],
      ['Text highlighter: rules can be limited to case lists or to an open Case.', 'text-highlighter'],
    ]],
    ['0.7.1', [['Faster: less work on Salesforce pages, repeated ERP requests are merged. SF cases sidebar More shows the CM.',
      'sf-erp-sidebar']]],
    ['0.7.0', [['Case ERP panel: customer, partner, CM and notes under the Case header.', 'sf-case-info-panel']]],
    ['0.6.0', [
      ['Partners and Customers: your own lists with notes; matching ERP cards get a ▲! sign.', 'watchlist'],
      ['Additional VQC Email check: on Send, asks to add the Additional VQC Email to CC.', 'sf-case-cc-check'],
    ]],
    ['0.5.1', [['Partner rating: compact popup and a full list on its own page (Manage all).', 'partner-rating']]],
    ['0.5.0', [
      ['Partner rating: your own 🔴 🟡 🟢 marks via right-click on a contact name.', 'partner-rating'],
      ['Auto refresh: only clicks and key presses count as activity; never reloads while you write an email.',
        'auto-refresh'],
    ]],
    ['0.4.0', [['Settings: pause all, ITAR user, ERP and cache, backup, storage, about.', 'settings']]],
    ['0.3.0', [['Your own quick text buttons; QC Center quick verdict.', 'sf-case-quick-text']]],
    ['0.2.0', [['SF cases sidebar, Open in ERP button, text highlighter, auto refresh.', 'sf-erp-sidebar']]],
  ];

  // Сравнение версий '1.2.0' > '1.0.3'
  XT.compareVersions = (a, b) => {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  };
})();
