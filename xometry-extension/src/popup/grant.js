// Окно выдачи необязательного доступа (открывает background по кнопке на странице Salesforce).
// chrome.permissions.request работает только по клику на странице расширения — поэтому отдельное окно.
//   grant.html            — Salesforce API (форма Child case, Take case, плашка в Salesforce);
//   grant.html?kind=sheets — Google Sheets (временный скрипт New STD templates: таблица VQC_partner_list).
'use strict';

const KINDS = {
  sf: {
    access: { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] },
    title: 'Salesforce access',
    text: 'Take case, Child case and some other tools work through the Salesforce API with your own Salesforce login: '
      + 'they can do only what you can do in Salesforce yourself. Chrome asks you to allow it once.',
    button: 'Allow Salesforce access',
    refused: 'Not granted. Take case, Child case and the other tools that need it will not work.',
  },
  sheets: {
    access: { origins: ['https://docs.google.com/*'] },
    title: 'Google Sheets access',
    text: 'New STD templates reads the partner list (VQC_partner_list) from Google Sheets with your own Google login. '
      + 'Chrome asks you to allow it once. Use the Xometry Google account that has access to the sheet.',
    button: 'Allow Google Sheets access',
    refused: 'Not granted. The STD template marks will not work.',
  },
  // ВРЕМЕННО: кнопка Save for test в Document check (QCC)
  downloads: {
    access: { permissions: ['downloads'] },
    title: 'Save files',
    text: 'Save for test puts the job and its documents into Downloads\\xometry-testing. Chrome asks you to allow it once.',
    button: 'Allow saving files',
    refused: 'Not granted. Save for test will not work.',
  },
};
const kind = KINDS[new URLSearchParams(location.search).get('kind')] || KINDS.sf;

const btn = document.getElementById('grant');
const status = document.getElementById('status');
document.title = `Xometry Tools · ${kind.title}`;
document.getElementById('title').textContent = kind.title;
document.getElementById('text').textContent = kind.text;
btn.textContent = kind.button;

function done() {
  btn.disabled = true;
  status.className = 'ok';
  status.textContent = 'Access granted. This window will close — go back to the page.';
  setTimeout(() => window.close(), 1200);
}

chrome.permissions.contains(kind.access).then((has) => { if (has) done(); });

btn.addEventListener('click', () => {
  chrome.permissions.request(kind.access)
    .then((ok) => {
      if (ok) { done(); return; }
      status.className = 'bad';
      status.textContent = kind.refused;
    })
    .catch((e) => { status.className = 'bad'; status.textContent = e.message; });
});
