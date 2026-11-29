// Счётчики использования для статистики (src/background/usage-stats.js).
// XT.usage.track('sf-child-case', 'create') — пользователь сделал действие скрипта. Считается только число,
// без данных страницы (кейсов, деталей, имён). Отправку и настройку Usage stats решает background.
// На страницах Salesforce при загрузке — XT_USAGE_HELLO: по нему background узнаёт имя пользователя Salesforce.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  const send = (msg) => {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (e) {
      // Расширение обновили, а страницу ещё нет — счётчик не важен
    }
  };

  XT.usage = {
    track(script, action) { send({ type: 'XT_USAGE', script, action }); },
  };

  if (/\.lightning\.force\.com$/i.test(location.hostname)) send({ type: 'XT_USAGE_HELLO' });
})();
