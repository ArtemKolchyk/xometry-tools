// Document check: ключ Anthropic API для AI-проверки документов. Хранится только в этом браузере
// (chrome.storage.local, не синхронизируется); запросы к Claude делает background (src/background/ai-doc-check.js).
'use strict';

function renderAiKeyEditor() {
  const KEY = 'xt:anthropicKey';
  const input = el('input', { type: 'password', placeholder: 'sk-ant-…', autocomplete: 'off', spellcheck: false,
    style: 'flex:1;min-width:0;font:inherit;padding:2px 4px' });
  const save = el('button', { type: 'button', textContent: 'Save' });
  const remove = el('button', { type: 'button', textContent: 'Remove' });
  const state = el('span', { className: 'muted' });

  const box = el('div', { className: 'ar-editor' }, [
    el('div', { className: 'ar-row' }, ['AI check (Claude): ', state]),
    el('div', { className: 'ar-row', style: 'display:flex;gap:6px;align-items:center' }, [input, save, remove]),
    el('div', { className: 'muted ar-sub' }, ['Anthropic API key (console.anthropic.com → API keys). Stored only in this '
      + 'browser. The 🤖 AI button on the card sends the drawing, POs and certificates of the part to Claude: '
      + 'Haiku ~1–3 cents per part, Sonnet ~10–20, Opus ~20–40.']),
  ]);

  async function refresh() {
    const r = await chrome.storage.local.get(KEY);
    const key = String(r[KEY] || '');
    state.textContent = key ? `key saved (…${key.slice(-4)})` : 'no key';
    state.style.color = key ? 'var(--ok, #2e844a)' : 'var(--bad, #ba0517)';
    remove.disabled = !key;
  }

  save.addEventListener('click', async () => {
    const key = input.value.trim();
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key)) { showMessage('This does not look like an Anthropic API key (sk-ant-…)', true); return; }
    await chrome.storage.local.set({ [KEY]: key });
    input.value = '';
    showMessage('API key saved');
    refresh();
  });
  remove.addEventListener('click', async () => {
    await chrome.storage.local.remove(KEY);
    showMessage('API key removed');
    refresh();
  });
  refresh();
  return box;
}
