// Звук New case alert: два коротких мягких тона (без звукового файла). Команда — XT_CHIME от background.
'use strict';

let ctx = null;

function chime() {
  ctx = ctx || new AudioContext();
  const start = ctx.currentTime + 0.02;
  [[880, 0], [1320, 0.18]].forEach(([freq, delay]) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    const t = start + delay;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.25, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.4);
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'XT_CHIME') chime();
  return false;
});
