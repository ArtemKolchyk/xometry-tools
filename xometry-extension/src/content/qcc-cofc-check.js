// QC Center: CofC check — карточка на странице детали: CofC партнёра (шаблон Xometry) против шаблона из ERP,
// данных джобы и Material Cert.
//   Файлы — REST ERP fulfillment/admin/jobs/<J…> (lineItems[]._files):
//     requiredCertificationReports.partner_cofcs  — шаблон CofC, который Xometry выдала (поля заказа уже заполнены);
//     submittedCertificationReports.partner_cofcs — CofC от партнёра;
//     submittedCertificationReports.partner_material_certs — сертификаты на материал.
//   PDF читает pdf.js (src/lib/pdfjs, без сети). Форма в CofC обычно «сплющена»: значения партнёра — просто
//   текст на странице. Поле определяем по положению: значение стоит справа от подписи поля (Material:, Quantity:…)
//   или над подписью (Printed Name, Title, Date). Текст, которого нет в шаблоне, — вписанный партнёром.
//   Подпись — рисунок: сравниваем «чернила» в области подписи с шаблоном (рендер страницы в canvas).
// Чистые функции (parseCofc, expectations, compare) — в XT.cofcCheck, для проверки на файлах из testing/.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});
  const SCRIPT_ID = 'qcc-cofc-check';
  const TAG = '[CofC check]';

  // ---------------- Разбор CofC ----------------
  // key, подпись поля, где значение: right — справа (и строками ниже, в пределах ящика), above — над подписью
  const FIELDS = [
    { key: 'customerName', label: 'Customer Name', re: /^customer name:?$/i },
    { key: 'po', label: 'Customer PO #', re: /^customer po #:?$/i },
    { key: 'poLine', label: 'Customer PO Line #', re: /^customer po line #:?$/i },
    { key: 'partNumber', label: 'Customer Part Number', re: /^customer part number:?$/i },
    { key: 'serial', label: 'Customer Serial #', re: /^customer serial #:?$/i },
    { key: 'revision', label: 'Customer Revision #', re: /^customer revision #:?$/i },
    { key: 'orderId', label: 'Xometry Order ID', re: /^xometry order id:?$/i },
    { key: 'partId', label: 'Xometry Quoted Part ID', re: /^xometry quoted part id:?$/i },
    { key: 'lot', label: 'Manufacturing Lot # / Batch #', re: /^manufacturing lot/i },
    { key: 'material', label: 'Material', re: /^material:?$/i },
    { key: 'materialLot', label: 'Material Lot #', re: /^material lot #:?$/i },
    { key: 'finish', label: 'Finish', re: /^finish:?$/i },
    { key: 'quantity', label: 'Quantity', re: /^quantity:?$/i },
    { key: 'country', label: 'Country of Origin', re: /^country of origin:?$/i },
    { key: 'notes', label: 'Notes', re: /^notes:?$/i },
    { key: 'printedName', label: 'Printed Name', re: /^printed name$/i, above: true },
    { key: 'title', label: 'Title', re: /^title$/i, above: true },
    { key: 'signature', label: 'Signature', re: /^signature\b/i, above: true },
    { key: 'date', label: 'Date', re: /^date$/i, above: true },
  ];
  const ROW_TOL = 4;          // pt: «та же строка»
  const BOX_DEPTH = 38;       // pt: значение может переноситься ниже подписи (ящики Material, Material Lot…)
  const ABOVE_DEPTH = 30;     // pt: значения подписи, имени, даты — над подписью поля
  const SAME_POS = 1.5;       // pt: тот же текст в шаблоне на том же месте — не от партнёра

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  // items: [{ str, x, y, w, h }] (y — от низа страницы, как в PDF). Возвращает подписи полей с координатами.
  function findLabels(items) {
    const labels = [];
    FIELDS.forEach((f) => {
      const it = items.find((i) => f.re.test(clean(i.str)) && !labels.some((l) => l.item === i));
      if (it) labels.push({ ...f, item: it, x: it.x, y: it.y });
    });
    return labels;
  }

  // Область значения поля: { x0, x1, y0, y1 }
  function regionOf(label, labels) {
    const sameRow = labels.filter((l) => l !== label && !!l.above === !!label.above && Math.abs(l.y - label.y) <= ROW_TOL);
    const rightNeighbour = sameRow.filter((l) => l.x > label.x).sort((a, b) => a.x - b.x)[0];
    const x0 = label.x - 6;
    const x1 = rightNeighbour ? rightNeighbour.x - 2 : Infinity;
    if (label.above) return { x0, x1, y0: label.y + ROW_TOL, y1: label.y + ABOVE_DEPTH };
    const below = labels.filter((l) => l.y < label.y - ROW_TOL).sort((a, b) => b.y - a.y)[0];
    const y0 = Math.max(below ? below.y + ROW_TOL : -Infinity, label.y - BOX_DEPTH);
    return { x0, x1, y0, y1: label.y + ROW_TOL };
  }

  const inRegion = (i, r) => i.x >= r.x0 && i.x < r.x1 && i.y > r.y0 && i.y <= r.y1;
  const sortReading = (a, b) => (Math.abs(a.y - b.y) > ROW_TOL ? b.y - a.y : a.x - b.x);

  // sub — текст CofC партнёра, tpl — шаблона (может быть null). Результат:
  //   { format: 'xometry' | 'other' | 'scan', fields: { key: { value, prefilled, partner, changed } }, text }
  function parseCofc(sub, tpl) {
    const items = (sub && sub.items || []).filter((i) => clean(i.str));
    const text = items.map((i) => i.str).join(' ');
    if (items.length < 8) return { format: 'scan', fields: {}, text };
    const labels = findLabels(items);
    if (labels.length < 8) return { format: 'other', fields: {}, text };
    const labelItems = new Set(labels.map((l) => l.item));
    const tplItems = (tpl && tpl.items || []).filter((i) => clean(i.str));
    const inTemplate = (i) => tplItems.some((t) => clean(t.str) === clean(i.str)
      && Math.abs(t.x - i.x) <= SAME_POS && Math.abs(t.y - i.y) <= SAME_POS);
    const tplLabels = tplItems.length ? findLabels(tplItems) : [];

    const fields = {};
    labels.forEach((label) => {
      const r = regionOf(label, labels);
      const here = items.filter((i) => !labelItems.has(i) && inRegion(i, r)).sort(sortReading);
      const fromTemplate = tplItems.length ? here.filter(inTemplate) : [];
      const fromPartner = tplItems.length ? here.filter((i) => !inTemplate(i)) : here;
      // Что стояло в шаблоне Xometry в этом поле
      let prefilled = '';
      const tl = tplLabels.find((l) => l.key === label.key);
      if (tl) {
        const tr = regionOf(tl, tplLabels);
        prefilled = clean(tplItems.filter((i) => !tplLabels.some((l) => l.item === i) && inRegion(i, tr))
          .sort(sortReading).map((i) => i.str).join(' '));
      }
      const partner = clean(fromPartner.map((i) => i.str).join(' '));
      const value = partner || clean(fromTemplate.map((i) => i.str).join(' ')) || (tplItems.length ? '' : '');
      fields[label.key] = {
        value: partner || (fromTemplate.length ? clean(fromTemplate.map((i) => i.str).join(' ')) : value),
        prefilled, partner,
        // партнёр вписал своё поверх значения из шаблона
        changed: !!(prefilled && partner && norm(partner) !== norm(prefilled)),
        region: r,
      };
    });
    return { format: 'xometry', fields, text };
  }

  // ---------------- Что должно быть ----------------
  const norm = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const reqValue = (li, label) => {
    const r = (li.requirementsDisplay || li.requirements_display || []).find((x) => x.label === label);
    return r ? clean(r.value) : '';
  };
  // Ревизия заказчика — из имён файлов Xometry: «10030231_Rev-80_FAI-REPORT-…», «MEG3521_Rev-4_FORMAL…»
  const REV_IN_NAME_RE = /_Rev-([^_]+)_/i;
  function revisionFromFiles(li) {
    const f = li._files || {};
    const names = [...(f.requiredInspectionReports || []), ...(f.drawings || [])].map((x) => x && x.name).filter(Boolean);
    for (const n of names) {
      const m = REV_IN_NAME_RE.exec(n);
      if (m && m[1] && !/^-+$/.test(m[1])) return m[1];
    }
    return '';
  }

  // ---------------- Какие документы требует деталь (вкладки) ----------------
  // ERP lineItems[].milestones[].media[]: { id, type, optional }. Фото — не документ, без вкладки.
  const DOC_KINDS = [
    { key: 'material', label: 'Material Cert', test: (id, t) => /material/i.test(t) && !/traceab/i.test(t) || /^partner_material_certs$/.test(id) },
    { key: 'trace', label: 'Traceability', test: (id, t) => /traceab/i.test(`${id} ${t}`) },
    { key: 'hardware', label: 'Hardware Cert', test: (id, t) => /hardware/i.test(`${id} ${t}`) },
    { key: 'finish', label: 'Finish Cert', test: (id, t) => /finish/i.test(`${id} ${t}`) },
    { key: 'cofc', label: 'CofC', test: (id, t) => /conformance|cofc|c-of-c/i.test(`${id} ${t}`) },
    { key: 'report', label: 'Report', test: (id, t) => /inspection report/i.test(t) || /^(std|std\+r|fai|ppap)/i.test(id) },
  ];
  function requiredDocs(li) {
    const f = li._files || {};
    const sub = f.submittedCertificationReports || {};
    const media = [];
    (li.milestones || []).forEach((m) => (m.media || []).forEach((x) => {
      if (x && x.id && x.id !== 'progress_photos' && !media.some((y) => y.id === x.id)) media.push(x);
    }));
    if (!media.length) {   // нет списка — по требованиям сертификатов и инспекции
      if (li.inspectionId) media.push({ id: li.inspectionId, type: 'Inspection Report', optional: li.inspectionId === 'std' });
      (li.certificationRequirements || []).forEach((c) => {
        const n = String(c.name || '').toLowerCase();
        if (n) media.push({ id: n === 'conf' ? 'partner_cofcs' : `partner_${n}_certs`, type: `${c.name} Certification`, optional: false });
      });
    }
    const docs = [];
    media.forEach((m) => {
      const kind = DOC_KINDS.find((k) => k.test(m.id, m.type || '')) || { key: m.id, label: clean(String(m.type || m.id).replace(/certification/i, 'Cert')) };
      const files = (kind.key === 'report' ? f.submittedInspectionReports : sub[m.id]) || [];
      if (docs.some((d) => d.key === kind.key)) return;
      docs.push({ key: kind.key, label: kind.label, id: m.id, type: m.type || '', optional: !!m.optional,
        files: files.filter((x) => x && x.href).map((x) => ({ name: x.name, href: x.href })) });
    });
    const order = DOC_KINDS.map((k) => k.key);
    const rank = (k) => (order.includes(k) ? order.indexOf(k) : order.length);
    return docs.sort((a, b) => rank(a.key) - rank(b.key));
  }

  // discrepancies.*.found в ERP бывает списком, строкой или объектом — в текст
  function foundText(v) {
    if (v == null || v === '') return '';
    if (Array.isArray(v)) return v.map(foundText).filter(Boolean).join(', ');
    if (typeof v === 'object') return Object.values(v).map(foundText).filter(Boolean).join(', ');
    return clean(String(v));
  }

  // job — ответ REST по джобе, part — номер детали со страницы (4B59FE9)
  function expectations(job, part) {
    const items = (job && job.lineItems) || [];
    const mine = items.filter((li) => {
      const pv = li.partView || {};
      return [pv.partNameDisplay, pv.legacyCustomerPartId, li.customerPartId].some((v) => v && v.toUpperCase() === part);
    });
    const li = mine[0] || (items.length === 1 ? items[0] : null);
    if (!li) return null;
    const admin = ((job.adminDetails || {}).lineItems || []).find((x) => x.jobLineItemId === li.jobLineItemId)
      || ((job.adminDetails || {}).lineItems || [])[items.indexOf(li)] || {};
    const disc = admin.discrepancies || {};
    const files = li._files || {};
    return {
      jobId: job.jobId || '',
      lineItemId: li.jobLineItemId,
      part,
      quantity: mine.length > 1 ? mine.reduce((s, x) => s + (Number(x.quantity) || 0), 0) : Number(li.quantity) || null,
      lineQuantities: mine.map((x) => Number(x.quantity) || 0),
      material: reqValue(li, 'Material'),
      materialFound: foundText((disc.material || {}).found),
      finish: reqValue(li, 'Finish'),
      revision: revisionFromFiles(li),
      // Номер чертежа заказчика из имён файлов Xometry: «10030231_Rev-80_FAI-REPORT…» → 10030231
      drawingNumber: (((files.requiredInspectionReports || []).map((x) => x && x.name)
        .find((n) => n && REV_IN_NAME_RE.test(n)) || '').split(/_Rev-/i)[0]) || basePartNumber(li.partName),
      accepted: job.acceptanceDate || '',
      cofcRequired: (li.certificationRequirements || []).some((c) => /^conf$/i.test(c.name))
        || !!(((li.fulfillmentRequirements || {}).manufacturing || {}).certifications || {}).isXometryCoCRequired,
      materialDiscrepancy: disc.material || null,
      docs: requiredDocs(li),
      reportTemplates: (files.requiredInspectionReports || []).map((x) => x && x.name).filter(Boolean),
      template: ((files.requiredCertificationReports || {}).partner_cofcs || [])[0] || null,
      cofcs: (files.submittedCertificationReports || {}).partner_cofcs || [],
      certs: (files.submittedCertificationReports || {}).partner_material_certs || [],
    };
  }

  // ---------------- Сверка ----------------
  // status: ok | bad | warn | info
  const row = (label, value, status, note = '', expected = '') => ({ label, value, status, note, expected });
  const EMPTY_RE = /^(n\/?a|none|-+|)$/i;

  // Ключевые слова материала: с цифрами (6061, t6, a36, 316l) и марки (delrin, peek…); «(Best Available)» — нет
  function materialTokens(s) {
    return clean(String(s).replace(/\(best available\)/ig, ' ')).toLowerCase().split(/[^a-z0-9]+/)
      .filter((t) => t && (/\d/.test(t) || t.length >= 4) && !/^(steel|stainless|aluminum|alloy|plate|sheet|blend|best|available|astm)$/.test(t));
  }
  function materialMatches(value, expected) {
    const want = materialTokens(expected);
    const have = materialTokens(value);
    if (!want.length) return null;
    return want.every((w) => have.some((h) => h === w || h.startsWith(w) || w.startsWith(h)));
  }

  function parseUsDate(s) {
    const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s || '');
    if (!m) return null;
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(y, Number(m[1]) - 1, Number(m[2]));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // parsed — parseCofc; exp — expectations; extra: { signature: true|false|null, certLot: { status, note } }
  function compare(parsed, exp, extra = {}) {
    const f = parsed.fields;
    const v = (k) => (f[k] ? f[k].value : '');
    const rows = [];

    // Поля, которые Xometry заполнила заранее: партнёр не должен их менять
    // PO # и PO Line # — не здесь: эталон для них — PO заказчика, а не шаблон (в шаблоне Xometry тоже бывают
    // ошибки), см. poRows
    [['customerName'], ['partNumber'], ['orderId'], ['partId'], ['lot'], ['country']].forEach(([k]) => {
      const fd = f[k];
      const def = FIELDS.find((x) => x.key === k);
      if (!fd) { rows.push(row(def.label, '', 'warn', 'Field not found on the CofC')); return; }
      if (fd.changed) rows.push(row(def.label, fd.partner, 'bad', `Changed: the Xometry template has "${fd.prefilled}"`, fd.prefilled));
      else if (!fd.value) rows.push(row(def.label, '', 'bad', 'Empty'));
      else rows.push(row(def.label, fd.value, 'ok', fd.prefilled ? 'As in the Xometry template' : ''));
    });
    // Номер детали и джобы — ещё и против страницы / ERP
    const partRow = rows.find((r) => r.label === 'Xometry Quoted Part ID');
    if (partRow && partRow.value && exp.part && norm(partRow.value) !== norm(exp.part)) {
      Object.assign(partRow, { status: 'bad', note: `This page is part ${exp.part}`, expected: exp.part });
    }
    const lotRow = rows.find((r) => r.label.startsWith('Manufacturing Lot'));
    if (lotRow && lotRow.value && exp.jobId && !norm(lotRow.value).includes(norm(exp.jobId))) {
      Object.assign(lotRow, { status: 'bad', note: `The job is ${exp.jobId}`, expected: exp.jobId });
    }

    // Ревизия
    const rev = v('revision');
    if (!rev || EMPTY_RE.test(rev)) rows.push(row('Customer Revision #', rev, exp.revision ? 'bad' : 'warn', 'Empty', exp.revision));
    else if (!exp.revision) rows.push(row('Customer Revision #', rev, 'info', 'No revision in the Xometry file names: check the drawing'));
    else {
      const got = norm(rev).replace(/^rev(ision)?/, '');
      rows.push(got === norm(exp.revision)
        ? row('Customer Revision #', rev, 'ok', '', exp.revision)
        : row('Customer Revision #', rev, 'bad', `Expected Rev ${exp.revision} (Xometry files)`, exp.revision));
    }

    // Количество
    const qtyText = v('quantity');
    const qty = Number((/\d[\d,]*/.exec(qtyText) || [''])[0].replace(/,/g, ''));
    if (!qtyText) rows.push(row('Quantity', '', 'bad', 'Empty', String(exp.quantity || '')));
    else if (!exp.quantity) rows.push(row('Quantity', qtyText, 'info'));
    else if (qty === exp.quantity) rows.push(row('Quantity', qtyText, 'ok', '', String(exp.quantity)));
    else if (exp.lineQuantities.includes(qty)) rows.push(row('Quantity', qtyText, 'warn', `One delivery of ${exp.lineQuantities.join(' + ')}: partial shipment?`, String(exp.quantity)));
    else if (qty && qty < exp.quantity) {
      const tq = f.quantity && f.quantity.changed ? ` (the Xometry template has ${f.quantity.prefilled})` : '';
      rows.push(row('Quantity', qtyText, 'warn', `Less than the job quantity ${exp.quantity}${tq}: partial shipment?`, String(exp.quantity)));
    }
    else rows.push(row('Quantity', qtyText, 'bad', `The job quantity is ${exp.quantity}`, String(exp.quantity)));

    // Материал: точного совпадения не бывает — только «похоже» / «проверьте»
    const mat = v('material');
    const seen = exp.materialFound ? `\nERP read from the material cert: ${exp.materialFound}` : '';
    if (!mat || EMPTY_RE.test(mat)) rows.push(row('Material', mat, 'bad', 'Empty', exp.material));
    else {
      const m = materialMatches(mat, exp.material);
      rows.push(row('Material', mat, m ? 'ok' : 'warn', (m ? '' : `Check against "${exp.material}"`) + seen, exp.material));
    }

    // Lot материала: заполнен; есть ли в Material Cert
    const lot = v('materialLot');
    if (!lot || EMPTY_RE.test(lot)) rows.push(row('Material Lot #', lot, 'bad', 'Empty'));
    else if (extra.certLot) rows.push(row('Material Lot #', lot, extra.certLot.status, extra.certLot.note));
    else rows.push(row('Material Lot #', lot, 'info', 'Compare with the material cert'));

    // Финиш
    const fin = v('finish');
    if (!fin) rows.push(row('Finish', '', 'bad', 'Empty', exp.finish));
    else if (!exp.finish || norm(fin) === norm(exp.finish) || norm(exp.finish).includes(norm(fin))) rows.push(row('Finish', fin, 'ok', '', exp.finish));
    else rows.push(row('Finish', fin, 'warn', `ERP: ${exp.finish}`, exp.finish));

    // Подписант, должность, дата, подпись
    rows.push(v('printedName') ? row('Printed Name', v('printedName'), 'ok') : row('Printed Name', '', 'bad', 'Empty'));
    rows.push(v('title') ? row('Title', v('title'), 'ok') : row('Title', '', 'bad', 'Empty'));
    const dt = parseUsDate(v('date'));
    if (!v('date')) rows.push(row('Date', '', 'bad', 'Empty'));
    else if (!dt) rows.push(row('Date', v('date'), 'warn', 'Not a date (MM/DD/YYYY)'));
    else if (dt.getTime() > Date.now() + 36e5 * 24) rows.push(row('Date', v('date'), 'bad', 'In the future'));
    else if (exp.accepted && dt.getTime() < new Date(exp.accepted).getTime() - 36e5 * 24) rows.push(row('Date', v('date'), 'warn', 'Before the job was accepted'));
    else rows.push(row('Date', v('date'), 'ok'));
    rows.push(extra.signature === true ? row('Signature', 'present', 'ok')
      : extra.signature === false ? row('Signature', 'not found', 'bad', 'No signature in the signature area')
      : row('Signature', '', 'info', 'Not checked'));

    if (v('serial') && !EMPTY_RE.test(v('serial'))) rows.push(row('Customer Serial #', v('serial'), 'info'));
    if (v('notes') && !EMPTY_RE.test(v('notes'))) rows.push(row('Notes', v('notes'), 'info'));
    return rows;
  }

  // Lot из CofC в тексте сертификатов. certs: [{ name, text }] (text '' — скан)
  function certLotCheck(lot, certs) {
    if (!lot || !certs.length) return null;
    const want = norm(lot);
    const readable = certs.filter((c) => clean(c.text).length > 20);
    const hit = readable.find((c) => norm(c.text).includes(want));
    if (hit) return { status: 'ok', note: `Found in the material cert ${hit.name}` };
    if (readable.length) {
      const scans = certs.length - readable.length;
      return { status: scans ? 'warn' : 'bad',
        note: `Not found in ${readable.map((c) => c.name).join(', ')}${scans ? `; ${scans} cert(s) are scans: compare manually` : ''}` };
    }
    return { status: 'warn', note: `Material cert is a scan (${certs.map((c) => c.name).join(', ')}): compare manually` };
  }

  // ---------------- Вкладки документов ----------------
  const STATUS_ORDER = ['bad', 'warn', 'ok', 'info'];
  const worst = (rows) => STATUS_ORDER.find((s) => rows.some((r) => r.status === s)) || 'info';
  function summaryOf(rows) {
    const bad = rows.filter((r) => r.status === 'bad').length;
    const warn = rows.filter((r) => r.status === 'warn').length;
    if (bad) return { status: 'bad', text: `${bad} error${bad > 1 ? 's' : ''}${warn ? `, ${warn} to check` : ''}` };
    if (warn) return { status: 'warn', text: `${warn} to check` };
    return rows.some((r) => r.status === 'ok') ? { status: 'ok', text: 'OK' } : { status: 'info', text: '' };
  }
  // Документ не загружен: обязательный — ошибка, необязательный — просто отметка
  const notUploaded = (doc) => row('Uploaded', '', doc.optional ? 'info' : 'bad', doc.optional ? 'Optional, not uploaded' : 'Not uploaded yet');
  const CERT_NAME_RE = /cert|\bmtr\b|c\s*of\s*c|\bcoc\b|conformance|traceab/i;
  const isReadable = (text) => clean(text).length > 20;

  // Material Cert. certs: [{ name, text }] (text '' — скан); lot / certLot — из CofC (может не быть)
  function materialRows(doc, exp, certs, lot, certLot) {
    if (!doc.files.length) return [notUploaded(doc)];
    const rows = certs.map((c) => (isReadable(c.text)
      ? row('File', c.name, 'ok', 'Text PDF')
      : row('File', c.name, 'warn', 'Scan: read it yourself')));
    rows.push(row('Material (ERP)', exp.material, 'info'));
    const d = exp.materialDiscrepancy;
    const found = d && foundText(d.found);
    if (found) {
      rows.push(d.is_discrepancy && !d.is_resolved
        ? row('ERP read from the cert', found, 'bad', `ERP found a different material than "${exp.material}"`)
        : row('ERP read from the cert', found, 'ok', 'ERP: no discrepancy'));
    }
    const readable = certs.filter((c) => isReadable(c.text));
    if (readable.length) {
      const m = materialMatches(readable.map((c) => c.text).join(' '), exp.material);
      if (m != null) rows.push(m ? row('Material in the cert text', exp.material, 'ok', 'Found')
        : row('Material in the cert text', exp.material, 'warn', 'Not found as written: check the grade'));
    }
    if (lot) rows.push(certLot ? row('Lot from the CofC', lot, certLot.status, certLot.note) : row('Lot from the CofC', lot, 'info', 'Compare with the cert'));
    return rows;
  }

  // Report: файлы, Excel-шаблон Xometry, номер детали / чертежа в имени, сертификаты не в том слоте
  function reportRows(doc, exp) {
    if (!doc.files.length) return [notUploaded(doc)];
    const rows = [];
    const misplaced = doc.files.filter((f) => CERT_NAME_RE.test(f.name));
    const reports = doc.files.filter((f) => !CERT_NAME_RE.test(f.name));
    reports.forEach((f) => rows.push(row('File', f.name, 'ok')));
    misplaced.forEach((f) => rows.push(row('File', f.name, 'warn', 'Looks like a certificate in the report slot')));
    const excelTpl = exp.reportTemplates.filter((n) => /\.xls[xmb]?$/i.test(n));
    if (excelTpl.length) {
      rows.push(reports.some((f) => /\.xls[xmb]?$/i.test(f.name))
        ? row('Xometry template', 'Excel report uploaded', 'ok', `Template: ${excelTpl[0]}`)
        : row('Xometry template', 'No Excel report', 'warn', `Xometry issued an Excel template (${excelTpl[0]}); the partner uploaded no Excel file`));
    }
    const keys = [exp.part, exp.drawingNumber].filter((k) => k && norm(k).length >= 4);
    if (keys.length && reports.length) {
      rows.push(reports.some((f) => keys.some((k) => norm(f.name).includes(norm(k))))
        ? row('Part in the file name', keys.join(' / '), 'ok')
        : row('Part in the file name', keys.join(' / '), 'warn', 'No report names this part or its drawing: check it is for this part'));
    }
    return rows;
  }

  // Остальные документы (Traceability, Hardware, Finish…): пока — загружен ли
  function genericRows(doc) {
    if (!doc.files.length) return [notUploaded(doc)];
    return [...doc.files.map((f) => row('File', f.name, 'ok')), row('Checks', '', 'info', 'Detailed checks of this document: later')];
  }

  // ---------------- PO заказчика ----------------
  // Номер детали заказчика без хвостов: «10030231rev80 (1)» → 10030231, «Y400400_Rev-B» → Y400400
  function basePartNumber(s) {
    return clean(String(s || '').replace(/\(\d+\)\s*$/, '').split(/[_\s-]*rev[\s.-]*/i)[0].replace(/\.(step|stp|pdf|sldprt|x_t|iges?)$/i, ''));
  }
  const LINE_HEAD_RE = /^(item|line|ln|line\s*(#|no\.?|num(ber)?)|item\s*(#|no\.?)|pos\.?|position|#)$/i;
  const QTY_HEAD_RE = /^(qty|quantity|order(ed)?\s*qty|qty\s*ordered)\.?$/i;
  const INT_RE = /^\d{1,4}(\.0+)?$/;
  const NUM_RE = /^\d[\d,]*(\.\d+)?$/;

  // items PO (с полем page), anchors — номера детали (заказчика и Xometry). Результат:
  //   { found: false, why } | { found: true, lines: [{ line, qty, rev, text }] }
  function poLines(items, anchors) {
    const keys = [...new Set(anchors.map(norm).filter((k) => k.length >= 5))];
    if (!keys.length) return { found: false, why: 'No part number to look for' };
    const hits = items.filter((i) => keys.some((k) => norm(i.str).includes(k)));
    if (!hits.length) return { found: false, why: `Part ${anchors.filter(Boolean).join(' / ')} not found in the PO` };
    const lines = [];
    hits.forEach((hit) => {
      const pageItems = items.filter((i) => (i.page || 1) === (hit.page || 1));
      // Заголовок столбца строк (ITEM / LINE …) выше детали; номер строки — в этом столбце, на строке детали или выше
      const head = pageItems.filter((i) => LINE_HEAD_RE.test(clean(i.str)) && i.y > hit.y).sort((a, b) => a.y - b.y)[0];
      let lineItem = null;
      if (head) {
        const colX0 = head.x - 12;
        const colX1 = head.x + Math.max(head.w, 10) + 12;
        lineItem = pageItems.filter((i) => INT_RE.test(clean(i.str)) && i.x >= colX0 && i.x <= colX1
          && i.y >= hit.y - ROW_TOL && i.y < head.y - ROW_TOL).sort((a, b) => a.y - b.y)[0] || null;
      }
      if (!lineItem) {
        // Без заголовка: целое число левее детали на её строке
        lineItem = pageItems.filter((i) => INT_RE.test(clean(i.str)) && i.x < hit.x && Math.abs(i.y - hit.y) <= 12)
          .sort((a, b) => b.x - a.x)[0] || null;
      }
      if (!lineItem) return;
      const qtyHead = pageItems.find((i) => QTY_HEAD_RE.test(clean(i.str)) && i.y > hit.y);
      const qtyItem = qtyHead ? pageItems.find((i) => NUM_RE.test(clean(i.str)) && Math.abs(i.y - lineItem.y) <= ROW_TOL
        && i.x + i.w >= qtyHead.x - 15 && i.x <= qtyHead.x + qtyHead.w + 15) : null;
      const rowText = pageItems.filter((i) => i.y <= lineItem.y + ROW_TOL && i.y >= hit.y - 12)
        .sort(sortReading).map((i) => i.str).join(' ');
      const rev = (/\brev(?:ision)?\.?\s*[:#]?\s*([0-9A-Z]{1,4})\b/i.exec(rowText) || [])[1] || '';
      const line = String(parseInt(clean(lineItem.str), 10));
      if (!lines.some((l) => l.line === line)) {
        lines.push({ line, qty: qtyItem ? Number(clean(qtyItem.str).replace(/,/g, '')) : null, rev, text: clean(rowText).slice(0, 160) });
      }
    });
    return lines.length ? { found: true, lines } : { found: false, why: 'Part found in the PO, but not its line number' };
  }

  // Customer PO # и PO Line # — против PO заказчика (эталон), шаблон Xometry — только в пояснении.
  // po: { number, items | null, name, error }
  function poRows(parsed, exp, po) {
    const f = parsed.fields;
    const cofcPo = f.po ? f.po.value : '';
    const cofcLine = f.poLine ? f.poLine.value : '';
    const tplNote = (fd, good) => {
      if (!fd || !fd.prefilled) return '';
      if (norm(fd.prefilled) === norm(fd.value)) return good === false ? `\nThe Xometry template has the same wrong value: ${fd.prefilled}` : '';
      return `\nThe Xometry template has ${fd.prefilled}${good ? ' (wrong in the template; the partner corrected it)' : ''}`;
    };
    const out = [];

    // Номер PO: из заказа ERP и из самого PO
    const poText = po.items ? norm(po.items.map((i) => i.str).join(' ')) : '';
    if (!cofcPo) out.push(row('Customer PO #', '', 'bad', 'Empty'));
    else if (po.number) {
      const good = norm(cofcPo) === norm(po.number);
      out.push(good
        ? row('Customer PO #', cofcPo, 'ok', `Customer PO: ${po.number}${poText && !poText.includes(norm(po.number)) ? ' (number not found in the PO file)' : ''}${tplNote(f.po, true)}`)
        : row('Customer PO #', cofcPo, 'bad', `Customer PO is ${po.number}${tplNote(f.po, false)}`, po.number));
    } else out.push(row('Customer PO #', cofcPo, 'warn', `Customer PO number not in the order (${po.error || 'no data'}): check manually`));

    // Строка PO — только по самому PO
    const lineLabel = 'Customer PO Line #';
    const manual = (why) => row(lineLabel, cofcLine, cofcLine ? 'warn' : 'bad', `${cofcLine ? '' : 'Empty. '}${why}: check the line in the customer PO manually`);
    if (po.error) { out.push(manual(`Customer PO not read (${po.error})`)); return out; }
    if (!po.items) { out.push(manual('Customer PO not read')); return out; }
    if (po.items.filter((i) => clean(i.str)).length < 10) { out.push(manual(`Customer PO ${po.name} is a scan`)); return out; }
    const anchors = [basePartNumber(f.partNumber && (f.partNumber.prefilled || f.partNumber.value)), exp.drawingNumber, exp.part];
    const r = poLines(po.items, anchors);
    if (!r.found) { out.push(manual(r.why)); return out; }
    const want = String(parseInt(cofcLine, 10));
    const match = cofcLine ? r.lines.find((l) => l.line === want) : null;
    const desc = r.lines.map((l) => `Line ${l.line}${l.qty != null ? `, qty ${l.qty}` : ''}${l.rev ? `, rev ${l.rev}` : ''}: ${l.text}`).join('\n');
    const where = r.lines.map((l) => l.line).join(', ');
    out.push(match
      ? row(lineLabel, cofcLine, 'ok', `Customer PO ${po.name}:\n${desc}${tplNote(f.poLine, true)}`)
      : row(lineLabel, cofcLine, 'bad', `${cofcLine ? '' : 'Empty. '}In the customer PO the part is on line ${where}${tplNote(f.poLine, false)}\n${desc}`, where));
    // Количество и ревизия в строке PO против CofC
    const pl = match || r.lines[0];
    const cofcQty = Number((/\d[\d,]*/.exec(f.quantity ? f.quantity.value : '') || [''])[0].replace(/,/g, ''));
    if (pl.qty != null && cofcQty && pl.qty !== cofcQty) {
      out.push(row('Quantity vs customer PO', f.quantity.value, 'warn', `Line ${pl.line} of the customer PO: qty ${pl.qty} (partial shipment?)`, String(pl.qty)));
    }
    const cofcRev = norm(f.revision ? f.revision.value : '').replace(/^rev(ision)?/, '');
    if (pl.rev && cofcRev && norm(pl.rev) !== cofcRev) {
      out.push(row('Revision vs customer PO', f.revision.value, 'bad', `Line ${pl.line} of the customer PO: Rev ${pl.rev}`, pl.rev));
    }
    return out;
  }

  XT.cofcCheck = {
    parseCofc, expectations, compare, certLotCheck, materialMatches, poLines, poRows, basePartNumber, FIELDS,
    requiredDocs, materialRows, reportRows, genericRows, summaryOf, worst,
  };

  // ================= Дальше — только в браузере =================
  if (typeof document === 'undefined' || !XT.settings) return;
  const { escapeHtml } = { escapeHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) };

  // ---------------- pdf.js ----------------
  let pdfjsPromise = null;
  function pdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = (async () => {
        // Воркер — в этом же потоке (globalThis.pdfjsWorker): отдельный Worker с адреса расширения страница не создаст
        globalThis.pdfjsWorker = await import(chrome.runtime.getURL('src/lib/pdfjs/pdf.worker.mjs'));
        const lib = await import(chrome.runtime.getURL('src/lib/pdfjs/pdf.mjs'));
        lib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('src/lib/pdfjs/pdf.worker.mjs');
        return lib;
      })();
      pdfjsPromise.catch(() => { pdfjsPromise = null; });
    }
    return pdfjsPromise;
  }

  const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  // Файл из ERP (через background: там cookies ERP и нет CORS)
  async function fetchFile(href) {
    const r = await XT.sendToBackground({ type: 'ERP_FILE', url: href });
    return b64ToBytes(r.base64);
  }

  // { items, numPages, page } — текст первой страницы с координатами (CofC — одна страница), page — для рендера
  async function readPdf(bytes, { allPages = false } = {}) {
    const lib = await pdfjs();
    const doc = await lib.getDocument({ data: bytes, isEvalSupported: false }).promise;
    const items = [];
    const pages = allPages ? doc.numPages : 1;
    for (let p = 1; p <= pages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      tc.items.forEach((i) => items.push({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height, page: p }));
    }
    return { doc, items };
  }

  // Доля «чернил» в области над подписью Signature (между ней и строкой Printed Name), до Date
  async function inkRatio(doc, parsed) {
    const sig = parsed.fields.signature;
    if (!sig) return null;
    const page = await doc.getPage(1);
    const scale = 2;
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const r = sig.region;
    const x0 = Math.max(0, r.x0 * scale);
    const x1 = Math.min(canvas.width, (Number.isFinite(r.x1) ? r.x1 : r.x0 + 300) * scale);
    const top = canvas.height - r.y1 * scale;
    const bottom = canvas.height - r.y0 * scale;
    const w = Math.max(1, Math.floor(x1 - x0));
    const h = Math.max(1, Math.floor(bottom - top));
    const data = ctx.getImageData(Math.floor(x0), Math.floor(top), w, h).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && data[i] + data[i + 1] + data[i + 2] < 450) dark++;
    }
    return dark / (w * h);
  }

  // PO заказчика: заказ ERP v2 (payment.po_number, payment.po_file[] — подписанные ссылки, живут недолго:
  // заказ читаем заново перед скачиванием). { number, items, name } | { number, error }
  const ORDER_URL = (orderId) => `https://api.xometry.com/v2/orders/${encodeURIComponent(orderId)}`;
  async function fetchSigned(url) {
    try {
      const r = await fetch(url, { credentials: 'omit' });
      if (r.ok) return new Uint8Array(await r.arrayBuffer());
      console.info(TAG, 'PO direct fetch', r.status);
    } catch (e) { console.info(TAG, 'PO direct fetch failed, trying background', e.message); }
    return fetchFile(url);
  }
  async function readCustomerPo(orderId, fresh) {
    const id = clean(orderId).toUpperCase();
    if (!/^[0-9A-Z]{3,10}-[0-9A-Z]{3,10}$/.test(id)) return { number: '', error: 'no Xometry Order ID on the CofC' };
    let order;
    try { order = await XT.erp.getJson(ORDER_URL(id), { fresh: true }); } catch (e) { return { number: '', error: e.message }; }
    const pay = (order && order.payment) || {};
    const number = clean(pay.po_number);
    const files = (pay.po_file || []).filter((f) => f && f.url);
    if (!files.length) return { number, error: 'no customer PO file in the order' };
    let lastError = '';
    for (const f of files) {
      try {
        const pdf = await readPdf(await fetchSigned(f.url), { allPages: true });
        return { number, items: pdf.items, name: f.original_filename || 'PO' };
      } catch (e) { lastError = e.message; console.warn(TAG, 'PO', f.original_filename, e); }
    }
    return { number, error: lastError || 'PO not downloaded' };
  }

  // Файлы PO заказчика строки заказа: { number, files: [{ name, base64 }], error }
  async function customerPoFiles(li) {
    const out = { number: '', files: [], error: '' };
    try {
      const order = li.orderId ? await XT.erp.getJson(ORDER_URL(li.orderId), { fresh: true }) : null;
      const pay = (order && order.payment) || {};
      out.number = clean(pay.po_number);
      for (const f of (pay.po_file || []).filter((x) => x && x.url)) {
        const bytes = await fetchSigned(f.url);
        let bin = '';
        for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
        out.files.push({ name: f.original_filename || 'customer-po.pdf', base64: btoa(bin) });
      }
    } catch (err) { out.error = err.message; }
    return out;
  }

  // ---------------- Страница QCC ----------------
  const PART_RE = /\bPP-\d+\s*\/\s*([0-9A-Z]{6,8})\b/i;
  const JOB_RE = /\bJob Numbers?\s*[:\n\s]\s*(J[0-9A-Z]{6,8})\b/i;
  const ANY_JOB_RE = /\b(J0[0-9A-F]{6})\b/;
  function pageIds() {
    const text = document.body ? document.body.innerText : '';
    const part = ((PART_RE.exec(text) || [])[1] || '').toUpperCase();
    const job = ((JOB_RE.exec(text) || ANY_JOB_RE.exec(text) || [])[1] || '').toUpperCase();
    return { part, job };
  }

  // ---------------- Кейс «Material Verification» (ERP: кейсы джобы) ----------------
  // Материал джобы часто уже проверен коллегой в отдельном кейсе SF «Material Verification - J…»:
  // тогда сертификат материала второй раз не проверяют. Список — тот же, что блок Messages/Cases в ERP.
  const MV_RE = /material\s+verification/i;
  const CASES_URL = (job) => `https://www.xometry.com/api/case/?jobId=${encodeURIComponent(job)}&page=1&pageSize=50`;
  async function loadMvCases(job, fresh) {
    const r = await XT.erp.getJson(CASES_URL(job), { fresh: !!fresh });
    const cases = ((r && r.data && r.data.cases) || []).filter((c) => MV_RE.test(c.caseSubject || ''));
    return cases.map((c) => ({
      caseNumber: c.salesforceCaseNumber || '',
      subject: c.caseSubject || '',
      status: c.sfCaseStatus || c.caseStatus || '',
      updated: String(c.updatedAt || '').slice(0, 10),
      sfId: c.salesforceCaseId || '',
    }));
  }
  // VQC Status (Pass / Fail) и владелец — из Salesforce API (в ERP их нет). Ошибка — в c.vqcError, плашка подскажет
  async function addVqcStatus(list) {
    const nums = list.map((c) => c.caseNumber).filter(Boolean);
    if (!nums.length) return;
    try {
      const r = await XT.sendToBackground({ type: 'SF_MV_STATUS', caseNumbers: nums });
      list.forEach((c) => {
        const s = r.cases[c.caseNumber];
        if (r.lightning && c.sfId) c.sfUrl = `${r.lightning}/lightning/r/Case/${c.sfId}/view`;
        if (s) Object.assign(c, { vqcStatus: s.vqcStatus, owner: s.owner, status: s.status || c.status, vqcLoaded: true });
        else c.vqcError = 'Case not found in Salesforce';
      });
    } catch (e) {
      list.forEach((c) => { c.vqcError = e.message; });
    }
  }

  // ---------------- AI-проверка (Claude; запросы и ключ — в background, src/background/ai-doc-check.js) ----------------
  // Material Cert, Traceability, Finish Cert, CofC. Каждый документ проверяется отдельно (кнопки Haiku / Sonnet / Opus
  // на его вкладке); кнопка «All» в заголовке — все документы разом (кроме уже проверенных той же моделью и не устаревших).
  // Есть кейс Material Verification с VQC Pass — Material Cert и Traceability по умолчанию не отправляем (уже проверены),
  // но на вкладке можно проверить всё равно.
  const AI_KINDS = ['material', 'trace', 'finish', 'cofc'];
  const MV_KINDS = ['material', 'trace'];   // их закрывает кейс Material Verification с VQC Pass
  const AI_MODELS = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' };
  const mvPassCase = (e) => ((e && e.mvCases) || []).find((c) => /pass/i.test(c.vqcStatus || ''));
  const noQuery = (u) => String(u || '').split('?')[0];
  const docFilesOf = (exp, key) => ((exp.docs.find((d) => d.key === key) || {}).files || []);
  // Файлы, которые уходят в проверку документа: CofC — последний загруженный; Traceability и CofC — ещё и Material Cert
  function kindFiles(exp, k) {
    const own = k === 'cofc' ? docFilesOf(exp, k).slice(-1) : docFilesOf(exp, k);
    return k === 'trace' || k === 'cofc' ? [...own, ...docFilesOf(exp, 'material')] : own;
  }
  // Отпечаток файлов документа: партнёр перезалил файлы после проверки — результат этого документа устарел
  const kindFp = (exp, k) => JSON.stringify(kindFiles(exp, k).map((f) => noQuery(f.href)).sort());
  const aiKindsWithFiles = (e) => AI_KINDS.filter((k) => docFilesOf(e.exp, k).length);
  const aiState = (e) => (e.ai = e.ai || { store: null, running: {}, errors: {}, reqFp: '', note: '' });
  // Результат документа виден, если MV его не закрывает или проверку запускали при уже пройденном MV («всё равно»)
  const aiCheckOf = (e, k) => {
    const c = e && e.ai && e.ai.store && e.ai.store.checks && e.ai.store.checks[k];
    return c && (!(mvPassCase(e) && MV_KINDS.includes(k)) || c.mvCase) ? c : null;
  };
  // Устарел ли результат: 'files' — поменялись файлы документа, 'req' — файлы заказчика / notes (шаг 1), '' — нет
  function aiStale(e, k) {
    const c = e.ai && e.ai.store && e.ai.store.checks[k];
    if (!c || !e.exp) return '';
    if (c.fp && c.fp !== kindFp(e.exp, k)) return 'files';
    if (k !== 'trace' && c.reqFp && e.ai.reqFp && c.reqFp !== e.ai.reqFp) return 'req';
    return '';
  }

  function staffNotes(job, li) {
    const admin = (job.adminDetails || {}).lineItems || [];
    const a = admin.find((x) => x.jobLineItemId === li.jobLineItemId) || admin[(job.lineItems || []).indexOf(li)] || {};
    return (a.orderStaffNotes || []).map((n) => clean(n.text)).filter(Boolean).map((t) => `staff note: ${t}`);
  }

  // Вход шага 1 (требования): чертежи, PO Xometry, PO заказчика, требования и notes / staff notes из ERP.
  // reqFp — его отпечаток: поменялся — требования читаются заново, а прошлые результаты помечаются устаревшими
  async function aiInputs(e, job, part, freshOrder) {
    const exp = e.exp;
    const j = await XT.erp.getJson(XT.erp.jobApiUrl(job), { fresh: false });
    const li = (j.lineItems || []).find((x) => x.jobLineItemId === exp.lineItemId) || {};
    const pv = li.partView || {};
    const order = li.orderId ? await XT.erp.getJson(ORDER_URL(li.orderId), { fresh: !!freshOrder }).catch(() => null) : null;
    const pay = (order && order.payment) || {};
    const poFiles = (pay.po_file || []).filter((x) => x && x.url);
    const drawings = ((pv.fileUrls || {}).drawings || []).filter((d) => d && d.href);
    const partnerPo = ((j._files || {}).purchaseOrder || {}).href || '';
    const req = (label) => reqValue(li, label);
    const notes = [req('Notes'), req('Value-Engineering Feedback'), ...staffNotes(j, li)].filter(Boolean).join(' | ');
    const ctx = {
      material: exp.material || 'unknown', finish: exp.finish || 'none', erp_notes: notes || 'none',
      job_id: job, part_id: part, drawings: clean(String(pv.customerPartName || li.partName || '')
        .replace(/\.(step|stp|pdf|igs|iges|x_t|sldprt)$/i, '')) || 'unknown',
      order: li.orderId || 'unknown', quantity: exp.quantity || 'unknown', partner: j.partnerCompanyName || 'unknown',
      customer_po_number: clean(pay.po_number) || 'unknown', accepted: exp.accepted || '',
    };
    // poFp — PO заказчика (заказ) + PO Xometry (джоба): общий для деталей джобы, читается один раз (шаг 0)
    const poFp = JSON.stringify([poFiles.map((f) => f.original_filename || noQuery(f.url)).sort(), noQuery(partnerPo)]);
    const reqFp = JSON.stringify([drawings.map((d) => noQuery(d.href)).sort(), poFp, ctx.material, ctx.finish, ctx.erp_notes, ctx.drawings]);
    return { j, li, drawings, partnerPo, ctx, reqFp, poFp, poCount: poFiles.length };
  }

  // Пакет для background: только нужные документы. PO заказчика (подписанные ссылки — скачивает страница) —
  // только если его ещё не читали для этой джобы, а он нужен (шаг 1 без кеша или CofC)
  async function aiPackage(e, job, part, kinds, freshReq) {
    const exp = e.exp;
    const inp = await aiInputs(e, job, part, true);
    const store = e.ai && e.ai.store;
    const reqCached = store && store.req && store.req.fp === inp.reqFp;
    const needPo = freshReq || kinds.includes('cofc') || (kinds.some((k) => k !== 'trace') && !reqCached);
    const poCached = !freshReq && store && (store.jobPoFps || []).includes(inp.poFp);
    const files = [];
    inp.drawings.forEach((d) => files.push({ role: 'customer', name: d.name || 'drawing', url: d.href }));
    if (inp.partnerPo) files.push({ role: 'xometry_po', name: `${job}-purchase-order.pdf`, url: inp.partnerPo });
    let customerPoSent = false;
    if (needPo && !poCached && inp.poCount) {
      const po = await customerPoFiles(inp.li);
      po.files.forEach((f) => files.push({ role: 'customer_po', name: f.name, base64: f.base64 }));
      customerPoSent = po.files.length === inp.poCount;
    }
    const sent = new Set();
    kinds.forEach((k) => {
      [[k, k === 'cofc' ? docFilesOf(exp, k).slice(-1) : docFilesOf(exp, k)],
        ...(k === 'trace' || k === 'cofc' ? [['material', docFilesOf(exp, 'material')]] : [])]
        .forEach(([role, list]) => list.forEach((f) => {
          if (sent.has(`${role}|${f.href}`)) return;
          sent.add(`${role}|${f.href}`);
          files.push({ role, name: f.name, url: f.href });
        }));
    });
    const mv = mvPassCase(e);
    return {
      job, part, kinds, files, ctx: inp.ctx, reqFp: inp.reqFp, mvCase: mv ? mv.caseNumber : '',
      poFp: inp.poFp, customerPoCount: inp.poCount, customerPoSent,
      fps: Object.fromEntries(kinds.map((k) => [k, kindFp(exp, k)])),
    };
  }

  // opts: { kinds: [...] } — эти документы (вкладка); { all: true } — все, кроме закрытых MV и уже проверенных
  // этой моделью (и не устаревших); freshReq — перечитать чертёж и PO
  async function runAi(job, part, model, opts = {}) {
    const e = results.get(`${job}|${part}`);
    if (!e || !e.exp) return;
    const ai = aiState(e);
    const avail = aiKindsWithFiles(e);
    let kinds;
    if (opts.all) {
      // Кейсы MV грузятся параллельно с проверкой — дождаться их статуса
      if (e.mvReady) await e.mvReady.catch(() => {});
      const mv = mvPassCase(e);
      const st = ai.store || { checks: {}, errors: {} };
      kinds = avail.filter((k) => !(mv && MV_KINDS.includes(k)) && !ai.running[k])
        .filter((k) => { const c = st.checks[k]; return !(c && c.model === model && !aiStale(e, k) && !(st.errors || {})[k]); });
      if (!kinds.length) {
        ai.note = avail.length ? `All documents are already checked with ${AI_MODELS[model]}: re-check one on its tab`
          : 'Nothing to check: no Material Cert, Traceability, Finish Cert or CofC files';
        lastHtml = '';
        render();
        return;
      }
    } else kinds = (opts.kinds || []).filter((k) => avail.includes(k) && !ai.running[k]);
    if (!kinds.length) return;
    ai.note = '';
    kinds.forEach((k) => { ai.running[k] = { model, started: Date.now() }; delete ai.errors[k]; });
    if (opts.freshReq) delete ai.errors.requirements;
    lastHtml = '';
    render();
    try {
      const pkg = await aiPackage(e, job, part, kinds, opts.freshReq);
      const r = await XT.sendToBackground({ type: 'AI_DOC_CHECK', pkg, model, freshReq: !!opts.freshReq, noReuse: !!opts.noReuse });
      ai.store = r.store;
      ai.reqFp = pkg.reqFp;
      XT.usage && XT.usage.track && XT.usage.track(SCRIPT_ID, `ai-${model}`);
    } catch (err) {
      console.warn(TAG, 'AI', err);
      kinds.forEach((k) => { ai.errors[k] = err.message; });
    } finally {
      kinds.forEach((k) => { delete ai.running[k]; });
      lastHtml = '';
      render();
    }
  }

  async function loadCachedAi(e, job, part) {
    try {
      const r = await XT.sendToBackground({ type: 'AI_DOC_CACHED', pkg: { job, part } });
      const ai = aiState(e);
      if (!r || ai.store) return;
      ai.store = r;
      lastHtml = '';
      render();
      // Отпечаток требований сейчас — чтобы пометить результаты, если файлы заказчика или notes поменялись
      if (Object.keys(r.checks || {}).length && !ai.reqFp) {
        const inp = await aiInputs(e, job, part, false);
        if (!ai.reqFp) ai.reqFp = inp.reqFp;
        lastHtml = '';
        render();
      }
    } catch (err) { console.info(TAG, 'AI cache', err.message); }
  }

  // ---------------- Проверка ----------------
  // `${job}|${part}` -> { loading, step, error, exp, summary, tabs: [{ key, label, doc, rows, summary, pending, file }] }
  const results = new Map();
  async function check(job, part, fresh) {
    const key = `${job}|${part}`;
    const prev = results.get(key);
    if (prev && prev.loading) return;
    if (prev && !fresh) return;
    const entry = { loading: true, step: 'Loading the job from ERP…' };
    results.set(key, entry);
    render();
    try {
      const j = await XT.erp.getJson(XT.erp.jobApiUrl(job), { fresh: !!fresh });
      const exp = expectations(j, part);
      if (!exp) throw new Error(`Part ${part} not found in job ${job}`);
      entry.exp = exp;
      // Кейсы Material Verification — параллельно, не мешая остальным проверкам
      entry.mvCases = [];
      entry.mvReady = loadMvCases(job, fresh).then(async (list) => { entry.mvCases = list; entry.mvLoaded = true; render(); await addVqcStatus(list); render(); })
        .catch((e) => { entry.mvError = e.message; console.warn(TAG, 'cases', e); render(); });
      // Прошлая AI-проверка этой детали (хранится в расширении)
      // (тот же объект: идущая проверка допишет результат и после ↻)
      // Устаревание считается на лету (aiStale); после ↻ отпечаток требований пересчитывается
      if (prev && prev.ai) {
        entry.ai = prev.ai;
        if (entry.ai.store && Object.keys(entry.ai.store.checks || {}).length) {
          aiInputs(entry, job, part, false).then((i) => { entry.ai.reqFp = i.reqFp; lastHtml = ''; render(); }).catch(() => {});
        }
      } else loadCachedAi(entry, job, part);
      // Вкладка на каждый документ, который требует деталь; сначала — «загружен ли», потом подробные проверки
      entry.tabs = exp.docs.map((d) => {
        const rows = d.files.length ? [] : [notUploaded(d)];
        return { key: d.key, label: d.label, doc: d, rows, summary: d.files.length ? { status: 'info', text: '…' } : summaryOf(rows), pending: !!d.files.length };
      });
      const tab = (key) => entry.tabs.find((t) => t.key === key);
      const finish = (t, rows, extra = {}) => { if (!t) return; Object.assign(t, { rows, summary: summaryOf(rows), pending: false }, extra); render(); };
      render();

      // Material Cert: текст сертификатов — общий с проверкой Lot в CofC
      let certsPromise = null;
      const readCerts = () => (certsPromise = certsPromise || Promise.all(exp.certs.map((c) => fetchFile(c.href)
        .then((b) => readPdf(b, { allPages: true }))
        .then((p) => ({ name: c.name, text: p.items.map((i) => i.str).join(' ') }))
        .catch((e) => { console.warn(TAG, 'cert', c.name, e); return { name: c.name, text: '' }; }))));

      // CofC
      let lot = '';
      let certLot = null;
      const cofcTab = tab('cofc');
      if (cofcTab && exp.cofcs.length) {
        const cofcFile = exp.cofcs[exp.cofcs.length - 1];
        entry.step = 'Reading the CofC…';
        render();
        const [subPdf, tplPdf] = await Promise.all([
          fetchFile(cofcFile.href).then((b) => readPdf(b)),
          exp.template ? fetchFile(exp.template.href).then((b) => readPdf(b)).catch((e) => { console.warn(TAG, 'template', e); return null; }) : null,
        ]);
        const parsed = parseCofc(subPdf, tplPdf);
        if (parsed.format !== 'xometry') {
          finish(cofcTab, [row('File', cofcFile.name, 'warn', parsed.format === 'scan'
            ? 'Scan: check it manually' : 'Not the Xometry CofC template: check it manually')], { file: cofcFile.name });
        } else {
          entry.step = 'Checking the signature and the material cert…';
          render();
          let signature = null;
          try {
            const ink = await inkRatio(subPdf.doc, parsed);
            const base = tplPdf ? await inkRatio(tplPdf.doc, parseCofc(tplPdf, null)) : 0;
            if (ink != null) signature = ink - (base || 0) > 0.004;
            console.info(TAG, 'signature ink', ink, 'template', base);
          } catch (e) { console.warn(TAG, 'signature', e); }
          lot = (parsed.fields.materialLot && parsed.fields.materialLot.value) || '';
          if (lot && exp.certs.length) certLot = certLotCheck(lot, await readCerts());
          entry.step = 'Reading the customer PO…';
          render();
          const po = await readCustomerPo(parsed.fields.orderId && parsed.fields.orderId.value, fresh);
          const rows = compare(parsed, exp, { signature, certLot });
          // Customer PO # и PO Line # (по PO заказчика) — сразу после Customer Name, как на CofC
          const at = rows.findIndex((r) => r.label === 'Customer Name');
          rows.splice(at >= 0 ? at + 1 : rows.length, 0, ...poRows(parsed, exp, po));
          finish(cofcTab, rows, { file: cofcFile.name });
        }
      }

      // Material Cert
      const matTab = tab('material');
      if (matTab && matTab.pending) {
        entry.step = 'Reading the material cert…';
        render();
        finish(matTab, materialRows(matTab.doc, exp, await readCerts(), lot, certLot));
      }
      // Report и остальные
      const repTab = tab('report');
      if (repTab && repTab.pending) finish(repTab, reportRows(repTab.doc, exp));
      entry.tabs.filter((t) => t.pending).forEach((t) => finish(t, genericRows(t.doc)));

      const bad = entry.tabs.filter((t) => t.summary.status === 'bad').length;
      const warn = entry.tabs.filter((t) => t.summary.status === 'warn').length;
      entry.summary = !entry.tabs.length ? { status: 'info', text: 'No documents required' }
        : bad ? { status: 'bad', text: `${bad} document${bad > 1 ? 's' : ''} with errors${warn ? `, ${warn} to check` : ''}` }
        : warn ? { status: 'warn', text: `${warn} document${warn > 1 ? 's' : ''} to check` } : { status: 'ok', text: 'All documents OK' };
      XT.usage && XT.usage.track && XT.usage.track(SCRIPT_ID, 'check');
    } catch (e) {
      console.warn(TAG, e);
      entry.error = e.message;
    } finally {
      entry.loading = false;
      render();
    }
  }

  // ---------------- Карточка ----------------
  const COLORS = { ok: '#2e844a', bad: '#ba0517', warn: '#dd7a01', info: '#706e6b' };
  const ICONS = { ok: '✓', bad: '✗', warn: '⚠', info: '•' };
  const card = document.createElement('div');
  card.dataset.xtCofcCheck = '1';
  Object.assign(card.style, {
    position: 'fixed', left: '12px', bottom: '12px', zIndex: '2147482000', width: '460px', maxWidth: '95vw',
    maxHeight: '95vh', minWidth: '240px', minHeight: '32px', boxSizing: 'border-box',
    // Уголок справа внизу — менять ширину и высоту; размер запоминается (см. ниже)
    resize: 'both', overflow: 'hidden', flexDirection: 'column',
    background: '#fff', border: '1px solid #c9c9c9', borderRadius: '8px', boxShadow: '0 4px 14px rgba(0,0,0,.18)',
    font: '12px/1.4 -apple-system, "Segoe UI", Arial, sans-serif', color: '#181818', display: 'none',
  });
  // main — перерисовывается целиком; saveBox (временная форма Save for test) — постоянный, чтобы не терять ввод
  const main = document.createElement('div');
  Object.assign(main.style, { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: '0' });
  const saveBox = document.createElement('div');
  Object.assign(saveBox.style, { flex: 'none', display: 'none', borderTop: '1px solid #e5e5e5', padding: '6px 10px', background: '#f8f9fb' });
  card.append(main, saveBox);
  let open = false;   // на каждой новой детали карточка свёрнута до заголовка (см. sync)
  let activeTab = 'cofc';   // последняя выбранная вкладка — та же и на следующей детали, если она там есть
  let current = { job: '', part: '' };
  let lastHtml = '';

  // ---------------- Блок AI на вкладках Material Cert / Traceability / Finish Cert ----------------
  const AI_VERDICT = {
    accept: { color: COLORS.ok, bg: '#f1faf3', text: 'ACCEPT', icon: '✓' },
    reject: { color: COLORS.bad, bg: '#fdf0f0', text: 'REJECT', icon: '✗' },
    check: { color: COLORS.warn, bg: '#fff8ec', text: 'CHECK', icon: '⚠' },
    'ask CM': { color: '#7526e3', bg: '#f6f0fe', text: 'ASK CM', icon: '?' },
  };
  // Кнопки моделей. style: 'primary' — синяя (Haiku, первый запуск), 'outline' — рамка (Sonnet / Opus рядом с ней),
  // 'link' — неброская ссылка (перепроверка). kind — документ вкладки; без него — все документы (кнопка в заголовке)
  // Ориентир по тесту одного Material Cert (2026-12-11): $0.004 / $0.07 / $0.11
  const AI_PRICE = { haiku: '~1 cent', sonnet: '~5–10 cents', opus: '~10–20 cents' };
  const aiBtn = (model, label, style, kind) => `<button type="button" data-a="ai" data-model="${model}"${kind ? ` data-kind="${kind}"` : ''}
    title="${kind ? `Check this document with Claude ${AI_MODELS[model]} (${AI_PRICE[model]} per document)`
      : `Check all documents with Claude ${AI_MODELS[model]}; documents already checked with ${AI_MODELS[model]} and unchanged are skipped`}"
    style="font:inherit;font-size:11px;cursor:pointer;${style === 'primary'
      ? 'padding:1px 8px;border-radius:4px;border:1px solid #0176d3;background:#0176d3;color:#fff'
      : style === 'outline' ? 'padding:1px 6px;border-radius:4px;border:1px solid #0176d3;background:#fff;color:#0176d3'
        : 'padding:0 2px;border:0;background:none;color:#0176d3;text-decoration:underline'}">${label}</button>`;
  // Haiku (по умолчанию, самый дешёвый) + Sonnet / Opus
  const aiModelBtns = (kind, first) => (first
    ? `${aiBtn('haiku', '🤖 Check with AI', 'primary', kind)} ${aiBtn('sonnet', 'Sonnet', 'outline', kind)} ${aiBtn('opus', 'Opus', 'outline', kind)}`
    : `↻ ${Object.keys(AI_MODELS).map((m) => aiBtn(m, AI_MODELS[m], 'link', kind)).join(' ')}`);
  const aiList = (items, color, icon) => items.map((t) => `<div style="color:${color};padding-left:12px;text-indent:-12px">${icon} ${escapeHtml(t)}</div>`).join('');
  const AI_MUTED = '#706e6b';

  // Строки «документ / требуется»: только то, от чего зависит решение. [label, doc, required, status: ok|bad|warn|'']
  function aiRows(key, c, req, exp) {
    const f = c.facts || {};
    const r = req || {};
    const rows = [];
    if (key === 'material') {
      // Только явный металл: у неметалла и в старых ответах (без material_class) строки свойств нет
      const metal = f.materialClass === 'metal';
      rows.push(['Material', f.material || '—', [r.material, r.condition_or_temper].filter(Boolean).join(' ') || (exp && exp.material) || '']);
      if (f.specs || (r.material_specifications || []).length) rows.push(['Spec', f.specs || '—', (r.material_specifications || []).join(', ')]);
      const hl = [f.heat && `heat ${f.heat}`, f.lot && `lot ${f.lot}`].filter(Boolean).join(' · ');
      if (hl || metal) rows.push(['Heat / lot', hl || 'none', '', hl ? '' : 'bad']);
      // Химия и механика — только если их нет у металла (у неметалла их может не быть)
      if (metal && !(f.chemistry && f.mechanical)) {
        rows.push(['Properties', `${f.chemistry ? '' : 'no chemistry'}${!f.chemistry && !f.mechanical ? ', ' : ''}${f.mechanical ? '' : 'no mechanical'}`, '', 'bad']);
      }
      if (f.processing || r.processing) rows.push(['Processing', f.processing || '—', r.processing || '']);
    } else if (key === 'finish' && c.facts) {
      rows.push(['Finish', f.finish || '—', r.finish_required || (exp && exp.finish) || '']);
      if (f.specs || (r.finish_specifications || []).length) rows.push(['Spec', f.specs || '—', (r.finish_specifications || []).join(', ')]);
      // Официальные требования Xometry к Finish Cert — одной строкой
      const req5 = [['letterhead', f.letterhead && f.finisher], ['address', f.address], ['part no.', f.partIdOk],
        ['qty', f.quantity], ['signature', f.signed], ['date', f.date]];
      const missing = req5.filter(([, ok]) => !ok).map(([n]) => n);
      rows.push(['Cert has', req5.map(([n, ok]) => `${ok ? '✓' : '✗'} ${n}`).join('  '), '', missing.length ? 'bad' : 'ok']);
      if (f.quantity && exp && exp.quantity && Number(String(f.quantity).replace(/[^\d.]/g, '')) !== Number(exp.quantity)) {
        rows.push(['Quantity', f.quantity, `ordered ${exp.quantity}`, 'warn']);
      }
    } else if (key === 'trace') {
      // Сама цепочка — схемой над таблицей (aiTraceChain)
      if (!f.endBuyer) rows.push(['Partner', 'no document shows the partner bought it', '', 'bad']);
      if (f.heats) rows.push(['Heat', f.heats, '']);
    } else if (key === 'cofc') {
      // Только поля с ошибкой или под вопросом; верные — в свёрнутом «Fields OK»
      (c.rows || []).filter((x) => x.status === 'bad' || x.status === 'warn')
        .forEach((x) => rows.push([x.field, x.found || 'empty', [x.expected, x.note].filter(Boolean).join(' — '), x.status]));
    }
    return rows;
  }
  function aiRowsHtml(rows, reqTitle) {
    if (!rows.length) return '';
    const showReq = rows.some((x) => x[2]);
    const icon = { ok: '✓', bad: '✗', warn: '⚠' };
    const cell = 'padding:2px 6px;vertical-align:top;word-break:break-word;border-top:1px solid #f0f0f0';
    return `<table style="border-collapse:collapse;width:100%;margin-top:4px">
      ${showReq ? `<tr style="color:${AI_MUTED};font-size:10px"><td></td><td style="padding:0 6px">Document</td><td style="padding:0 6px">${escapeHtml(reqTitle)}</td></tr>` : ''}
      ${rows.map(([label, doc, req, st]) => `<tr><td style="${cell};color:${AI_MUTED};white-space:nowrap;width:1%">${escapeHtml(label)}</td>
        <td style="${cell};${st ? `color:${COLORS[st]};` : ''}font-weight:600">${st ? `${icon[st]} ` : ''}${escapeHtml(doc)}</td>
        ${showReq ? `<td style="${cell};color:#3e3e3c">${escapeHtml(req)}</td>` : ''}</tr>`).join('')}</table>`;
  }

  // Material Cert: таблица «источник требования × параметр». Колонки — ERP (PO Xometry — внутри, только если отличается),
  // чертёж, PO заказчика и сам сертификат; ✓ / ✗ у требования — выполняет ли его сертификат. Наведение — цитата и страница.
  // Старый ответ AI (без facts.bySource) — '' (тогда показываются прежние строки)
  const AI_SOURCES = [['erp', 'ERP'], ['drawing', 'Drawing'], ['customer_po', 'Customer PO']];
  // overridden — требование источника отменено staff note (не считается)
  const AI_MARK = { yes: ['✓', COLORS.ok], no: ['✗', COLORS.bad], unclear: ['?', COLORS.warn], overridden: ['↷', COLORS.info] };
  function aiMaterialTable(c, reqIn, exp) {
    const f = c.facts || {};
    if (!f.bySource) return '';
    const req = reqIn || {};   // нет файлов заказчика — шага 1 нет, требования только из ERP
    const bs = req.material_by_source || [];
    const by = f.bySource || {};
    const metal = f.materialClass === 'metal';
    const of = (s) => bs.filter((x) => x.source === s);
    const uniq = (list, get) => [...new Set(list.map(get).filter(Boolean))].join(' / ');
    const matOf = (list) => uniq(list, (x) => [x.material, x.temper].filter(Boolean).join(' '));
    const specOf = (list) => uniq(list, (x) => (x.specs || []).join(', '));
    const tipOf = (list) => list.filter((x) => x.quote).map((x) => `${x.file || ''}${x.page ? ` p.${x.page}` : ''}: "${x.quote}"`).join('\n');
    const norm = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const td = 'padding:3px 5px;vertical-align:top;word-break:break-word;border-top:1px solid #eef0f3';
    const certTd = `${td};background:#f8f9fb;font-weight:600`;
    const muted = (t) => `<span style="color:#b0adab">${escapeHtml(t)}</span>`;
    const mark = (st) => (AI_MARK[st] ? `<b style="color:${AI_MARK[st][1]}">${AI_MARK[st][0]}</b> ` : '');
    // Ячейка требования одного источника: значение + ✓/✗; ERP — с PO Xometry, если тот говорит другое
    const reqCell = (s, field) => {
      const get = field === 'material' ? matOf : specOf;
      let list = of(s);
      let text = get(list);
      if (s === 'erp' && !text && field === 'material') text = (exp && exp.material) || '';
      let extra = '';
      if (s === 'erp') {
        const xp = of('xometry_po');
        const xt = get(xp);
        if (xt && norm(xt) !== norm(text)) {
          extra = `<div style="margin-top:2px;font-size:10px;color:#514f4d">${mark((by.xometry_po || {})[field])}Xometry PO: ${escapeHtml(xt)}</div>`;
          list = [...list, ...xp];
        }
      }
      const tip = tipOf(list);
      return `<td style="${td}"${tip ? ` title="${escapeHtml(tip)}"` : ''}>${text ? `${mark((by[s] || {})[field])}${escapeHtml(text)}` : muted('—')}${extra}</td>`;
    };
    const rev = req.drawing_revision ? ` rev ${req.drawing_revision}` : '';
    const head = `<tr style="color:${AI_MUTED};font-size:10px"><td style="width:1%"></td>${AI_SOURCES.map(([s, l]) => `<td style="padding:0 5px">${escapeHtml(l)}${s === 'drawing' ? escapeHtml(rev) : ''}</td>`).join('')}<td style="padding:0 5px;background:#f8f9fb">Certificate</td></tr>`;
    const label = (t) => `<td style="${td};color:${AI_MUTED};white-space:nowrap">${escapeHtml(t)}</td>`;
    const certCell = (text, st) => `<td style="${certTd};${st ? `color:${COLORS[st]}` : ''}">${st === 'bad' ? '✗ ' : ''}${text ? escapeHtml(text) : muted('—')}</td>`;
    const wide = (text) => `<td colspan="3" style="${td};color:#3e3e3c">${text ? escapeHtml(text) : ''}</td>`;
    const rows = [];
    rows.push(`<tr>${label('Material')}${AI_SOURCES.map(([s]) => reqCell(s, 'material')).join('')}${certCell(f.material)}</tr>`);
    rows.push(`<tr>${label('Standard')}${AI_SOURCES.map(([s]) => reqCell(s, 'spec')).join('')}${certCell(f.specs || (metal ? 'none' : ''), !f.specs && metal ? 'bad' : '')}</tr>`);
    const hl = [f.heat && `heat ${f.heat}`, f.lot && `lot ${f.lot}`].filter(Boolean).join(' · ');
    rows.push(`<tr>${label('Lot / heat')}${wide('')}${certCell(hl || (metal ? 'none' : ''), !hl && metal ? 'bad' : '')}</tr>`);
    // Дополнительные строки — только когда важны
    if (req.processing || f.processing) rows.push(`<tr>${label('Processing')}${wide(req.processing)}${certCell(f.processing, req.processing && !f.processing ? 'bad' : '')}</tr>`);
    if (metal && !(f.chemistry && f.mechanical)) {
      rows.push(`<tr>${label('Properties')}${wide('')}${certCell([!f.chemistry && 'no chemistry', !f.mechanical && 'no mechanical'].filter(Boolean).join(', '), 'bad')}</tr>`);
    }
    const rs = f.restriction;
    if (rs && rs.verdict && rs.verdict !== 'not_applicable') {
      rows.push(`<tr>${label('Source')}${wide(rs.note)}${certCell(rs.verdict === 'ok' ? '✓ respected' : rs.verdict === 'violated' ? 'violated' : '? unclear',
        rs.verdict === 'ok' ? 'ok' : rs.verdict === 'violated' ? 'bad' : 'warn')}</tr>`);
    }
    return `<table style="border-collapse:collapse;width:100%;margin-top:5px;font-size:11px">${head}${rows.join('')}</table>`;
  }

  // Traceability: цепочка «завод → … → партнёр»; оборванное звено — красное, причина — при наведении и строкой ниже
  function aiTraceChain(f) {
    const hops = f.hops || [];
    if (!hops.length) return `<div style="margin-top:5px;color:${COLORS.bad};font-weight:600">✗ No chain shown</div>`;
    // Сверху вниз: звено — рамка с компанией; между звеньями — стрелка и чем они связаны (полностью, тёмным текстом)
    const node = (t, bad) => `<div style="display:inline-block;max-width:100%;box-sizing:border-box;padding:2px 9px;border:1px solid ${bad ? COLORS.bad : '#c9ced6'};border-radius:5px;background:#f8f9fb;font-weight:600">${escapeHtml(t || '?')}</div>`;
    const link = (h) => `<div style="display:flex;gap:8px;align-items:center;margin:1px 0 1px 14px" title="${escapeHtml(h.note || '')}">
        <span style="flex:none;font-size:15px;line-height:1;font-weight:700;color:${h.linked ? COLORS.ok : COLORS.bad}">${h.linked ? '↓' : '✗'}</span>
        <span style="color:${h.linked ? '#3e3e3c' : COLORS.bad};font-size:11px;padding:3px 0 3px 8px;border-left:2px solid ${h.linked ? '#c9ced6' : COLORS.bad}">${h.linked
          ? escapeHtml(h.by || 'linked') : `<b>Not linked:</b> ${escapeHtml(h.note || '?')}`}</span></div>`;
    return `<div style="margin-top:6px">${node(hops[0].from)}${hops.map((h) => `${link(h)}${node(h.to, !h.linked)}`).join('')}</div>`;
  }

  // Статус Material Verification одной строкой (вкладки Material Cert и Traceability):
  // зелёный — VQC Pass, красный — Fail, жёлтый — кейса нет или он ещё не закрыт. Номер кейса — ссылка в Salesforce
  function mvStatusLine(e, key) {
    if (!e) return '';
    const cases = e.mvCases || [];
    const vqcOf = (c) => (/fail/i.test(c.vqcStatus || '') ? 'bad' : /pass/i.test(c.vqcStatus || '') ? 'ok' : 'warn');
    const st = cases.some((c) => vqcOf(c) === 'bad') ? 'bad' : cases.some((c) => vqcOf(c) === 'ok') ? 'ok' : 'warn';
    const bg = { ok: '#f1faf3', bad: '#fdf0f0', warn: '#fff8ec' }[st];
    const wrap = (inner) => `<div title="Material Verification: a separate Salesforce case where a colleague checks the material of this job. Heat treatment is not covered by it."
      style="margin:6px 8px 2px;padding:4px 8px;border-left:3px solid ${COLORS[st]};border-radius:3px;background:${bg};display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline">${inner}</div>`;
    if (!cases.length) {
      if (e.mvError) return wrap(`<span style="color:${COLORS.warn}">⚠ Material Verification: could not load the cases (${escapeHtml(e.mvError)})</span>`);
      if (!e.mvLoaded) return wrap(`<span style="color:${COLORS.info}">Material Verification: loading…</span>`);
      return wrap(`<b style="color:${COLORS.warn}">● Material not verified yet</b><span style="color:${AI_MUTED}">no Material Verification case</span>`);
    }
    const title = { ok: 'Material verified', bad: 'Material verification FAILED', warn: 'Material verification not finished' }[st];
    const list = cases.map((c) => {
      const num = c.sfUrl ? `<a href="${escapeHtml(c.sfUrl)}" target="_blank" rel="noopener" style="color:#0176d3">${escapeHtml(c.caseNumber)} ↗</a>` : escapeHtml(c.caseNumber);
      const closed = /^(closed|solved)$/i.test(c.status || '');
      const vqc = c.vqcLoaded ? `VQC ${escapeHtml(c.vqcStatus || 'empty')}`
        : c.vqcError ? `<span title="${escapeHtml(c.vqcError)}">VQC n/a</span>` : 'VQC…';
      return `<span style="color:#3e3e3c">case ${num} · <b style="color:${COLORS[vqcOf(c)]}">${vqc}</b>${closed ? '' : ` · ${escapeHtml(c.status || 'open')}`}${c.owner ? ` · ${escapeHtml(c.owner)}` : ''}</span>`;
    }).join('');
    // MV пройден — AI не нужен, но документ на вкладке можно проверить и так (если ещё не проверяли)
    const anyway = st === 'ok' && key && docFilesOf(e.exp, key).length && !aiCheckOf(e, key) && !(e.ai && e.ai.running[key])
      ? ` · ${aiBtn('haiku', 'check with AI anyway', 'link', key)}` : '';
    return wrap(`<b style="color:${COLORS[st]}">● ${title}</b>${list}${st === 'ok' ? `<span style="color:${AI_MUTED}">AI check not needed${anyway}</span>` : ''}`);
  }

  function aiBlock(e, key) {
    if (!AI_KINDS.includes(key)) return '';
    const tab = (e.tabs || []).find((t) => t.key === key);
    if (!tab || !tab.doc.files.length) return '';
    // Нейтральная рамка: цветом — только вердикт и значки в строках
    const box = (inner) => `<div style="margin:6px 8px 4px;padding:6px 8px;border:1px solid #d8dde6;border-radius:6px;background:#fff">${inner}</div>`;
    const ai = e.ai || { running: {}, errors: {} };
    const run = ai.running[key];
    if (run) {
      const secs = Math.round((Date.now() - run.started) / 1000);
      return box(`🤖 <b>AI (${AI_MODELS[run.model]}) is checking…</b> <span style="color:${AI_MUTED}">${secs} s · usually 15–60 s</span>`);
    }
    const store = ai.store || { checks: {}, errors: {} };
    const c = aiCheckOf(e, key);
    // Материал уже проверен в кейсе MV (VQC Pass) и AI не запускали — об этом говорит строка MV над блоком
    if (!c && mvPassCase(e) && MV_KINDS.includes(key)) return '';
    const reqV = store.req && store.req.view;
    // Ошибка шага 1 (чертёж / PO) — только там, где нужны требования; Traceability их не использует
    const sErr = (store.errors || {})[key];
    const rErr = (store.errors || {}).requirements;
    const pErr = (store.errors || {}).po;
    const err = ai.errors[key] || (sErr && sErr.message) || (key !== 'trace' && rErr ? `Drawing not read: ${rErr.message}` : '')
      || (key !== 'trace' && pErr ? `Purchase orders not read: ${pErr.message}` : '');
    if (!c) {
      return box(`<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${err
        ? `<span style="color:${COLORS.bad}">🤖 ${escapeHtml(err)}</span>` : `<span style="color:${AI_MUTED}">🤖 Not checked by AI yet</span>`}
        <span style="margin-left:auto;white-space:nowrap">${aiModelBtns(key, true)}</span></div>`);
    }
    const v = AI_VERDICT[c.verdict] || AI_VERDICT.check;
    const meta = `AI suggestion — check against the document before deciding.\n${c.modelName || c.model} · ${new Date(c.time).toLocaleString()}${c.cost != null ? ` · $${c.cost.toFixed(3)}` : ''}`;
    const why = c.why || [];
    const stale = aiStale(e, key);
    const details = [...(c.info || []), ...((reqV && (key === 'finish' ? reqV.finish_conflicts : reqV.conflicts)) || []).map((x) => `Requirements differ: ${x}`),
      ...(c.skipped || []).map((x) => `Not sent to AI: ${x}`)];
    const fold = (title, items, color, icon) => (items.length
      ? `<details style="margin-top:3px"><summary style="cursor:pointer;color:${AI_MUTED};font-size:11px">${title} (${items.length})</summary>${aiList(items, color, icon)}</details>` : '');
    const reqTitle = key === 'cofc' ? 'Expected' : `Required${reqV && reqV.drawing_revision ? ` (drawing rev ${reqV.drawing_revision})` : ''}`;
    const okFields = key === 'cofc' ? (c.rows || []).filter((x) => x.status === 'ok' || x.status === 'info').map((x) => `${x.field}: ${x.found || '—'}`) : [];
    // Требования (шаг 1) читаются один раз на деталь; перечитать — если AI неверно прочитал чертёж или PO
    const reread = key !== 'trace' ? `<button type="button" data-a="ai-req" data-kind="${key}" data-model="${c.model || 'haiku'}"
      title="Read the drawing and POs again (Haiku), then re-check this document with ${AI_MODELS[c.model] || 'Haiku'}"
      style="font:inherit;font-size:11px;cursor:pointer;padding:0;border:0;background:none;color:#0176d3;text-decoration:underline">re-read drawing &amp; POs</button>` : '';
    // 1) вердикт + главная причина · 2) 2–4 строки «документ / требуется» · 3) остальное свёрнуто
    return box(`<div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap">
        <span title="${escapeHtml(meta)}" style="font-weight:700;color:#fff;background:${v.color};border-radius:4px;padding:1px 8px;white-space:nowrap">${v.icon} ${v.text}</span>
        ${why[0] ? `<span style="flex:1 1 200px;color:#181818" title="${escapeHtml(why.join('\n'))}">${escapeHtml(why[0])}</span>` : `<span style="flex:1 1 200px;color:${AI_MUTED}">${escapeHtml(c.modelName || '')}</span>`}
        ${stale ? `<span style="color:${COLORS.warn};font-size:11px" title="${stale === 'files' ? 'The partner uploaded other files after this AI check'
          : 'The customer files, the ERP requirement or the notes / staff notes changed after this AI check'}">⚠ ${stale === 'files' ? 'files' : 'requirements'} changed</span>` : ''}
        ${c.reusedFrom ? `<span style="color:#0176d3;font-size:11px;white-space:nowrap" title="Part ${escapeHtml(c.reusedFrom.part)} of this job has byte-identical ${key === 'trace' ? 'Traceability and Material Cert files' : 'Material Cert files and the same material requirements'}: its AI result (${escapeHtml(new Date(c.reusedFrom.time).toLocaleString())}) is shown here without a new request. ↻ checks this part again.">↺ same files as part ${escapeHtml(c.reusedFrom.part)}</span>` : ''}
        <span style="white-space:nowrap;color:${AI_MUTED};font-size:11px" title="${escapeHtml(meta)}">${escapeHtml(AI_MODELS[c.model] || c.modelName || '')} · ${aiModelBtns(key, false)}</span></div>
      ${err ? `<div style="color:${COLORS.bad};margin-top:3px">${escapeHtml(err)}</div>` : ''}
      ${(key === 'material' && aiMaterialTable(c, reqV, e.exp))
        || `${key === 'trace' ? aiTraceChain(c.facts || {}) : ''}${aiRowsHtml(aiRows(key, c, reqV, e.exp), reqTitle)}`}
      <div style="margin-top:2px">
        ${fold('Why', why.length > 1 && key !== 'cofc' ? why : [], v.color === COLORS.ok ? COLORS.bad : v.color, '✗')}
        ${fold('Fields OK', okFields, COLORS.ok, '✓')}
        ${fold('AI notes', c.problems || [], '#3e3e3c', '•')}
        ${fold('Details', details, AI_MUTED, '·')}
        ${reread ? `<div style="margin-top:3px;text-align:right">${reread}</div>` : ''}
      </div>`);
  }
  // Итог AI в заголовке (виден и у свёрнутой карточки): 🤖 Material ✓ · Finish ?
  function aiHeadSummary(e) {
    const short = { material: 'Material', trace: 'Trace', finish: 'Finish', cofc: 'CofC' };
    const parts = AI_KINDS.map((k) => {
      if (e.ai.running[k]) return `<span style="color:#0176d3" title="AI is checking ${short[k]}">${short[k]} …</span>`;
      const c = aiCheckOf(e, k);
      if (!c) return '';
      const v = AI_VERDICT[c.verdict] || AI_VERDICT.check;
      return `<span style="color:${v.color};font-weight:700" title="AI: ${short[k]} ${v.text}${aiStale(e, k) ? ' (outdated)' : ''}">${short[k]} ${v.icon}${aiStale(e, k) ? '*' : ''}</span>`;
    }).filter(Boolean);
    return parts.length ? `<span style="font-size:11px;display:inline-flex;gap:6px">🤖 ${parts.join('')}</span>` : '';
  }

  // Значок AI на вкладке
  function aiBadge(e, key) {
    if (e && e.ai && e.ai.running[key]) return ` <span title="AI is checking" style="color:#0176d3;font-size:10px">AI …</span>`;
    const c = aiCheckOf(e, key);
    if (!c) return '';
    const v = AI_VERDICT[c.verdict] || AI_VERDICT.check;
    return ` <span title="AI: ${v.text}" style="color:${v.color};font-weight:700;font-size:10px;border:1px solid ${v.color};border-radius:3px;padding:0 3px">AI ${v.icon}</span>`;
  }

  function html() {
    const e = results.get(`${current.job}|${current.part}`);
    const s = e && e.summary;
    const aiRunning = Object.values((e && e.ai && e.ai.running) || {});
    const head = `<div data-a="toggle" title="Drag to move · click to collapse / expand" style="display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:move;user-select:none">
      <b>Document check</b>
      ${e && e.error ? `<span style="color:${COLORS.bad}" title="${escapeHtml(e.error)}">⚠ ${escapeHtml(e.error.slice(0, 60))}</span>`
        : e && e.loading ? `<span style="color:${COLORS.info}">${escapeHtml(e.step || 'Loading…')}</span>`
        : s ? `<b style="color:${COLORS[s.status]}">${ICONS[s.status]} ${escapeHtml(s.text)}</b>` : ''}
      ${e && e.ai ? aiHeadSummary(e) : ''}
      ${aiRunning.length ? `<span style="color:#0176d3">🤖 ${Math.round((Date.now() - Math.min(...aiRunning.map((r) => r.started))) / 1000)} s</span>` : ''}
      ${e && e.ai && e.ai.note ? `<span style="color:${AI_MUTED};font-size:11px">${escapeHtml(e.ai.note)}</span>` : ''}
      <span style="margin-left:auto;display:flex;gap:6px;align-items:center">
        ${e && e.exp && aiKindsWithFiles(e).length
          ? `<span title="Check all documents with AI (already checked with the same model and unchanged are skipped). Single documents: buttons on their tabs."
          style="display:inline-flex;align-items:center;border:1px solid #0176d3;border-radius:4px;overflow:hidden;font-size:12px">${Object.keys(AI_MODELS).map((m, i) => `<button type="button" data-a="ai" data-model="${m}"
            title="Check all documents with Claude ${AI_MODELS[m]} (${AI_PRICE[m]} per document)"
            style="border:0;${i ? 'border-left:1px solid #0176d3;' : ''}background:${i ? '#fff' : '#0176d3'};color:${i ? '#0176d3' : '#fff'};cursor:pointer;font-size:12px;padding:0 6px">${i ? AI_MODELS[m] : '🤖 All · Haiku'}</button>`).join('')}</span>` : ''}
        ${e && e.exp ? `<button type="button" data-a="save" title="Save for test: the job JSON, all documents of this part and your verdict → Downloads\\xometry-testing (temporary)"
          style="border:1px solid ${saveOpen ? '#0176d3' : '#c9c9c9'};border-radius:4px;background:${saveOpen ? '#eef4ff' : '#fff'};cursor:pointer;color:#0176d3;font-size:12px;padding:0 6px">💾 Save for test</button>` : ''}
        <button type="button" data-a="refresh" title="Check again (reload from ERP)" style="border:0;background:none;cursor:pointer;color:#0176d3;font-size:14px">↻</button>
        <button type="button" data-a="collapse" title="${open ? 'Collapse the panel' : 'Expand the panel'}"
          style="display:inline-flex;align-items:center;justify-content:center;width:26px;height:22px;padding:0;
          border:1px solid #0176d3;border-radius:5px;background:${open ? '#fff' : '#0176d3'};color:${open ? '#0176d3' : '#fff'};
          cursor:pointer;font-size:16px;line-height:1;font-weight:700">${open ? '▾' : '▴'}</button></span></div>`;
    const tabs = (e && e.tabs) || [];
    const mvCases = (e && e.mvCases) || [];
    // Итог по VQC Status: Fail хоть в одном — красный, все Pass — зелёный, иначе (пусто / ещё грузится / ошибка) — оранжевый
    const vqcOf = (c) => (/fail/i.test(c.vqcStatus || '') ? 'bad' : /pass/i.test(c.vqcStatus || '') ? 'ok' : 'warn');
    const mvState = mvCases.some((c) => vqcOf(c) === 'bad') ? 'bad'
      : mvCases.length && mvCases.every((c) => vqcOf(c) === 'ok') ? 'ok' : 'warn';
    if (!open || !tabs.length) return head;
    const active = tabs.find((t) => t.key === activeTab) || tabs.find((t) => t.key === 'cofc') || tabs[0];
    // Вкладки: документ и его статус; ⋯ — ещё проверяется
    const bar = `<div style="display:flex;flex-wrap:wrap;gap:2px;padding:0 6px;border-bottom:1px solid #e5e5e5">${tabs.map((t) => {
      const st = t.pending ? null : t.summary.status;
      const icon = st ? `<span style="color:${COLORS[st]};font-weight:700">${ICONS[st]}</span>` : `<span style="color:${COLORS.info}">⋯</span>`;
      const on = t === active;
      const mv = t.key === 'material' && mvCases.length
        ? ` <span title="Material Verification case ${escapeHtml(mvCases.map((c) => `${c.caseNumber}: VQC ${c.vqcStatus || '?'}`).join(', '))}" style="color:${COLORS[mvState]};font-weight:700;font-size:10px;border:1px solid ${COLORS[mvState]};border-radius:3px;padding:0 3px">MV${mvState === 'ok' ? ' ✓' : mvState === 'bad' ? ' ✗' : ''}</span>` : '';
      return `<button type="button" data-tab="${escapeHtml(t.key)}" title="${escapeHtml(t.pending ? 'Checking…' : t.summary.text || t.label)}"
        style="border:0;border-bottom:2px solid ${on ? '#0176d3' : 'transparent'};background:none;padding:5px 8px;cursor:pointer;
        font:inherit;color:${on ? '#0176d3' : '#181818'};font-weight:${on ? 700 : 400}">${icon} ${escapeHtml(t.label)}${mv}${aiBadge(e, t.key)}</button>`;
    }).join('')}</div>`;
    const rows = active.pending
      ? `<tr><td style="padding:6px 10px;color:${COLORS.info}">Checking…</td></tr>`
      : active.rows.map((r) => `<tr style="border-top:1px solid #f0f0f0">
      <td style="padding:2px 6px;color:${COLORS[r.status]};font-weight:700;text-align:center">${ICONS[r.status]}</td>
      <td style="padding:2px 6px;color:#706e6b;white-space:nowrap">${escapeHtml(r.label)}</td>
      <td style="padding:2px 6px;font-weight:600;word-break:break-word">${escapeHtml(r.value || '—')}</td>
      <td style="padding:2px 6px;color:${r.status === 'ok' ? '#706e6b' : COLORS[r.status]};word-break:break-word;white-space:pre-line">${escapeHtml(r.note || '')}</td></tr>`).join('');
    // Есть ответ AI по этой вкладке — простые проверки расширения свёрнуты под «Basic checks»
    const aiDone = !!aiCheckOf(e, active.key);
    const basic = (inner) => (aiDone && !active.pending
      ? `<details style="margin:2px 8px"><summary style="cursor:pointer;color:#706e6b;font-size:11px">Basic checks (${active.rows.length})</summary>${inner}</details>` : inner);
    // Статус Material Verification — первой строкой на вкладках Material Cert и Traceability
    const mvBanner = MV_KINDS.includes(active.key) ? mvStatusLine(e, active.key) : '';
    return `${head}${bar}<div style="flex:1 1 auto;min-height:0;${size.height ? '' : 'max-height:55vh;'}overflow:auto">
      ${mvBanner}
      ${aiBlock(e, active.key)}
      ${basic(`${active.file ? `<div style="padding:4px 10px;color:#706e6b">${escapeHtml(active.file)}</div>` : ''}
      <table style="border-collapse:collapse;width:100%">${rows}</table>`)}</div>`;
  }

  function render() {
    if (!current.job || !current.part) { card.style.display = 'none'; return; }
    card.style.display = 'flex';
    // Свёрнута — по высоте заголовка; развёрнута — заданная высота (если её меняли)
    const e = results.get(`${current.job}|${current.part}`);
    const hasTable = open && e && e.tabs && e.tabs.length;
    const h = hasTable && size.height ? `${size.height}px` : 'auto';
    if (card.style.height !== h) { applyingSize = true; card.style.height = h; }
    const next = html();
    if (next !== lastHtml) { lastHtml = next; main.innerHTML = next; }
    saveBox.style.display = saveOpen && open ? 'block' : 'none';
  }

  // ---------------- ВРЕМЕННО: Save for test ----------------
  // Джоба (JSON), все документы этой детали и вердикт пользователя → Загрузки\xometry-testing\<J…>_<деталь>\.
  // Тестовый скрипт ИИ-проверки сам переносит эти папки в testing/ проекта и сравнивает ответ модели с вердиктом.
  let saveOpen = false;
  let saveFor = '';   // для какой детали построена форма
  const VERDICTS = [['', '—'], ['accept', 'Accept'], ['reject', 'Reject']];
  function buildSaveBox() {
    const e = results.get(`${current.job}|${current.part}`);
    saveFor = `${current.job}|${current.part}`;
    const tabs = (e && e.tabs) || [];
    const sel = (key) => `<select data-v="${escapeHtml(key)}" style="font:inherit;padding:0 2px">${VERDICTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>`;
    saveBox.innerHTML = `<div style="font-weight:700;margin-bottom:4px">Save for test · your verdict</div>
      <div style="display:grid;grid-template-columns:auto auto;gap:3px 10px;justify-content:start;align-items:center">
        ${tabs.map((t) => `<span>${escapeHtml(t.label)}${t.doc.files.length ? '' : ' <span style="color:#706e6b">(not uploaded)</span>'}</span>${sel(t.key)}`).join('')}
      </div>
      <textarea data-v="comment" rows="2" placeholder="Comment: what is wrong / why (e.g. no chemistry, wrong temper)"
        style="box-sizing:border-box;width:100%;margin-top:5px;font:inherit;resize:vertical"></textarea>
      <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
        <button type="button" data-s="go" style="font:inherit;padding:2px 10px;border:1px solid #0176d3;border-radius:4px;background:#0176d3;color:#fff;cursor:pointer">Save</button>
        <span data-s="status" style="color:#706e6b;white-space:pre-line"></span>
      </div>`;
  }
  const saveStatus = (text, color = '#706e6b') => {
    const s = saveBox.querySelector('[data-s="status"]');
    if (s) { s.textContent = text; s.style.color = color; }
  };
  async function saveForTest() {
    const e = results.get(`${current.job}|${current.part}`);
    if (!e || !e.exp) return;
    const btn = saveBox.querySelector('[data-s="go"]');
    btn.disabled = true;
    saveStatus('Saving…');
    try {
      const verdicts = {};
      saveBox.querySelectorAll('select[data-v]').forEach((s) => { if (s.value) verdicts[s.dataset.v] = s.value; });
      const comment = saveBox.querySelector('[data-v="comment"]').value.trim();
      const job = await XT.erp.getJson(XT.erp.jobApiUrl(current.job), { fresh: false });
      const files = [];
      e.exp.docs.forEach((d) => d.files.forEach((f) => {
        if (!files.some((x) => x.url === f.href)) files.push({ name: `${d.key}__${f.name}`, url: f.href });
      }));
      // Чертежи детали (все версии, в порядке ERP): тестовый скрипт берёт последнюю версию
      const li = (job.lineItems || []).find((x) => x.jobLineItemId === e.exp.lineItemId) || {};
      const pv = li.partView || {};
      const drawings = [];
      ((pv.fileUrls || {}).drawings || []).forEach((dr, i) => {
        if (!dr || !dr.href || files.some((x) => x.url === dr.href)) return;
        const name = `drawing__${i + 1}__${dr.name || 'drawing.pdf'}`;
        files.push({ name, url: dr.href });
        drawings.push({ file: name, erpIndex: i, name: dr.name || '' });
      });
      // PO Xometry → партнёр (последняя ревизия) — требования, которые партнёр получил
      const partnerPo = ((job._files || {}).purchaseOrder || {}).href;
      if (partnerPo) files.push({ name: `po__${current.job}-purchase-order.pdf`, url: partnerPo });
      // PO заказчика из заказа ERP (подписанные ссылки — скачивает страница)
      const po = await customerPoFiles(li);
      const blobs = po.files.map((f) => ({ name: `custpo__${f.name}`, base64: f.base64 }));
      const customerPo = { orderId: li.orderId || '', number: po.number, files: blobs.map((b) => b.name), error: po.error };
      const verdict = {
        job: current.job, part: current.part, savedAt: new Date().toISOString(),
        required: { material: e.exp.material, finish: e.exp.finish, quantity: e.exp.quantity, revision: e.exp.revision,
          docs: e.exp.docs.map((d) => ({ key: d.key, label: d.label, optional: d.optional, files: d.files.map((f) => `${d.key}__${f.name}`) })) },
        materialVerificationCases: e.mvCases || [], drawings, partRevision: { display: pv.partRevisionFullDisplay || pv.partRevisionDisplay || '', count: pv.revisionCount, pending: !!pv.pendingRevision },
        customerPo, partnerPo: partnerPo ? `po__${current.job}-purchase-order.pdf` : '',
        verdicts, comment, ai: (e.ai && e.ai.store) || null,
        extensionCheck: (e.tabs || []).map((t) => ({ key: t.key, status: t.summary && t.summary.status, text: t.summary && t.summary.text })),
      };
      const r = await XT.sendToBackground({
        type: 'SAVE_FOR_TEST', folder: `${current.job}_${current.part}`, files, blobs,
        texts: [{ name: `${current.job}.json`, content: JSON.stringify(job, null, 2) },
          { name: 'verdict.json', content: JSON.stringify(verdict, null, 2) }],
      });
      if (r.needGrant) { saveStatus('Allow saving files in the window that opened, then press Save again.', COLORS.warn); return; }
      saveStatus(`Saved ${r.saved.length} file(s) to Downloads\\${r.dir.replace(/\//g, '\\')}`
        + (r.failed.length ? `\nNot saved: ${r.failed.join('; ')}` : ''), r.failed.length ? COLORS.warn : COLORS.ok);
    } catch (err) {
      saveStatus(`⚠ ${err.message}`, COLORS.bad);
    } finally {
      btn.disabled = false;
    }
  }
  saveBox.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (ev.target.closest('[data-s="go"]')) saveForTest();
  });
  // Ввод в форме не должен доходить до горячих клавиш QCC
  ['keydown', 'keyup', 'keypress'].forEach((t) => saveBox.addEventListener(t, (ev) => ev.stopPropagation()));

  // ---------------- Перетаскивание за заголовок; положение — в chrome.storage.local ----------------
  const POS_KEY = `xt:pos:${SCRIPT_ID}`;
  let dragged = false;   // клик после перетаскивания не сворачивает карточку
  function place(pos) {
    if (!pos) return;
    // Окно могли уменьшить: карточка остаётся на экране хотя бы заголовком
    const left = Math.min(Math.max(0, pos.left), Math.max(0, window.innerWidth - 120));
    const top = Math.min(Math.max(0, pos.top), Math.max(0, window.innerHeight - 32));
    Object.assign(card.style, { left: `${left}px`, top: `${top}px`, bottom: 'auto' });
  }
  // Размер: { width, height } — меняют уголком (CSS resize), запоминаем после отпускания
  const SIZE_KEY = `xt:size:${SCRIPT_ID}`;
  let size = {};
  let applyingSize = false;   // высоту поменяли мы (свернули/развернули), а не пользователь
  chrome.storage.local.get([POS_KEY, SIZE_KEY]).then((r) => {
    place(r[POS_KEY]);
    size = r[SIZE_KEY] || {};
    if (size.width) card.style.width = `${size.width}px`;
    lastHtml = '';
    render();
  }).catch(() => {});
  let sizeTimer = null;
  new ResizeObserver(() => {
    if (applyingSize) { applyingSize = false; return; }
    if (card.style.display === 'none') return;
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(() => {
      const r = card.getBoundingClientRect();
      const next = { width: Math.round(r.width) };
      // Высоту запоминаем, только если её задал пользователь (уголком) при развёрнутой таблице
      const userHeight = /px$/.test(card.style.height) && card.style.height !== `${size.height}px`;
      next.height = userHeight ? Math.round(r.height) : size.height;
      if (next.width === size.width && next.height === size.height) return;
      const heightChanged = next.height !== size.height;
      size = next;
      chrome.storage.local.set({ [SIZE_KEY]: size }).catch(() => {});
      if (heightChanged) { lastHtml = ''; render(); }   // без ограничения 55vh у таблицы
    }, 400);
  }).observe(card);
  window.addEventListener('resize', () => {
    const r = card.getBoundingClientRect();
    if (card.style.top && card.style.top !== 'auto') place({ left: r.left, top: r.top });
  });
  card.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || !ev.target.closest('[data-a="toggle"]') || ev.target.closest('button')) return;
    const start = card.getBoundingClientRect();
    const sx = ev.clientX;
    const sy = ev.clientY;
    dragged = false;
    const move = (e) => {
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (!dragged && Math.abs(dx) + Math.abs(dy) < 5) return;
      dragged = true;
      place({ left: start.left + dx, top: start.top + dy });
      e.preventDefault();
    };
    const up = () => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      if (dragged) {
        const r = card.getBoundingClientRect();
        chrome.storage.local.set({ [POS_KEY]: { left: Math.round(r.left), top: Math.round(r.top) } }).catch(() => {});
      }
    };
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
    ev.preventDefault();   // без выделения текста при перетаскивании
  });

  card.addEventListener('click', (ev) => {
    const tabBtn = ev.target.closest('[data-tab]');
    if (tabBtn) { ev.stopPropagation(); activeTab = tabBtn.dataset.tab; render(); return; }
    const a = ev.target.closest('[data-a]');
    if (!a) return;
    if (dragged && a.dataset.a === 'toggle') { dragged = false; ev.stopPropagation(); return; }
    ev.stopPropagation();
    if (a.dataset.a === 'refresh') check(current.job, current.part, true);
    else if (a.dataset.a === 'ai' || a.dataset.a === 'ai-req') {
      const model = a.dataset.model || 'haiku';
      if (a.dataset.kind) {
        // Один документ — кнопка на его вкладке; ai-req — сначала перечитать чертёж и PO.
        // Первая проверка может взять результат соседней детали с теми же файлами; ↻ (результат уже есть) — всегда заново
        const ent = results.get(`${current.job}|${current.part}`);
        const again = !!(ent && aiCheckOf(ent, a.dataset.kind));
        runAi(current.job, current.part, model, { kinds: [a.dataset.kind], freshReq: a.dataset.a === 'ai-req', noReuse: again });
      } else {
        // Все документы: результат — на вкладках; если открыта другая вкладка, переходим на первую проверяемую
        const ent = results.get(`${current.job}|${current.part}`);
        if (ent && ent.tabs && !AI_KINDS.includes(activeTab)) {
          const t = ent.tabs.find((x) => AI_KINDS.includes(x.key) && x.doc.files.length);
          if (t) activeTab = t.key;
        }
        open = true;
        runAi(current.job, current.part, model, { all: true });
      }
    }
    else if (a.dataset.a === 'save') {
      saveOpen = !saveOpen;
      if (saveOpen) { open = true; if (saveFor !== `${current.job}|${current.part}`) buildSaveBox(); }
    } else open = !open;
    render();
  });

  // ---------------- Цикл ----------------
  let timer = null;
  function sync() {
    if (document.hidden) return;
    if (!card.isConnected) document.documentElement.appendChild(card);
    const ids = pageIds();
    if (ids.job !== current.job || ids.part !== current.part) { current = ids; lastHtml = ''; saveOpen = false; open = false; }
    if (current.job && current.part) check(current.job, current.part, false);
    render();
  }
  function start() {
    if (timer) return;
    sync();
    timer = setInterval(sync, 2000);
  }
  function stop() {
    clearInterval(timer);
    timer = null;
    card.remove();
  }
  XT.settings.watch(SCRIPT_ID, (on) => (on ? start() : stop()));
})();
