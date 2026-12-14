// AI-проверка документов детали (QCC Document check): Material Cert, Material Traceability, Finish Cert — Claude API.
// Подключается из service-worker.js (importScripts). Та же логика, что у тестового скрипта testing/_tools/doccheck.py:
//   шаг 1 — требования к материалу и покрытию из чертежа, PO заказчика, PO Xometry и ERP (модель читает, цитирует);
//   шаг 2 — сертификаты против этих требований; вердикт (accept / reject / check / ask CM) выносит код по правилам VQC:
//     чертёж главный; документ проходит по одному источнику и не проходит по другому (чертёж vs PO / ERP) → ask CM;
//     металл: heat/lot, спецификация, мех. и хим. свойства; спецификация с чертежа должна быть в сертификате;
//     доработка (термообработка) — свой документ, привязанный к джобе; Traceability — цепочка от завода до партнёра;
//     Finish Cert — официальные требования Xometry (бланк и адрес финишера, номер детали, спецификация, кол-во, подпись, дата).
//   Есть кейс Material Verification с VQC Pass — Material Cert и Traceability не проверяем (страница не присылает их).
// Ключ API — chrome.storage.local (вводится в popup, в страницу не попадает). Запросы — прямо в api.anthropic.com
// (CORS через заголовок anthropic-dangerous-direct-browser-access), без host permission.
'use strict';

(function () {
  const XT = (globalThis.XT = globalThis.XT || {});
  const KEY_STORE = 'xt:anthropicKey';
  const RESULT_PREFIX = 'xt:ai:';   // `${RESULT_PREFIX}${job}|${part}` → { fp, result }
  const MODELS = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' };
  const MODEL_NAMES = { haiku: 'Haiku 5.5', sonnet: 'Sonnet 5.5', opus: 'Opus 5.5' };
  const PRICES = { 'claude-haiku-5-5': [0.10, 0.50], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] };
  const FALLBACK_OK = new Set(['claude-sonnet-5-5', 'claude-opus-5-5']);
  const API_URL = 'https://api.anthropic.com/v1/messages';
  const REQUEST_TIMEOUT_MS = 4 * 60 * 1000;
  const MAX_REQUEST_B64 = 28 * 1024 * 1024;   // предел запроса API — 32 МБ
  const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  const LABELS = {
    customer: 'CUSTOMER FILE', customer_po: 'CUSTOMER PO', xometry_po: 'XOMETRY PO',
    material: 'MATERIAL CERT FILE', trace: 'TRACEABILITY FILE', finish: 'FINISH CERT FILE', cofc: 'COFC FILE',
  };
  const KINDS = ['material', 'trace', 'finish', 'cofc'];

  // ---------------- Схемы ответа (как в doccheck.py) ----------------
  const S = { type: 'string' };   // «нет значения» = пустая строка: с null грамматика схемы слишком большая
  const B = { type: 'boolean' };
  const LIST = { type: 'array', items: S };
  const obj = (props) => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false });
  const en = (...values) => ({ type: 'string', enum: values });

  const REQ_SCHEMA = obj({
    drawing_file: S, drawing_revision: S, other_versions_ignored: LIST, requirement_sources: LIST,
    material: S, material_specifications: LIST, condition_or_temper: S,
    // Таблица на плашке: что про материал говорит каждый источник отдельно
    material_by_source: { type: 'array', items: obj({
      source: en('drawing', 'customer_po', 'xometry_po', 'erp'), material: S, temper: S, specs: LIST,
      file: S, page: { type: 'integer' }, quote: S }) },
    processing_required: S, processing_specifications: LIST, other_material_notes: LIST,
    quotes: { type: 'array', items: obj({ file: S, page: { type: 'integer' }, quote: S }) },
    conflicts: LIST, drawing_part_numbers: LIST,
    finish_required: S, finish_specifications: LIST, finish_notes: LIST, finish_conflicts: LIST,
  });
  const REQ_PROMPT = `You are preparing the material and finish requirements for one machined part, for a quality reviewer.

ERP (Xometry) material requirement: {material}
ERP (Xometry) finish requirement: {finish}
ERP notes for this part (quote notes; may state accepted equivalents and finish details): {erp_notes}
Part: Xometry part ID {part_id}; customer part / drawing: {drawings}

The attached CUSTOMER FILES are everything the customer attached to this part: the drawing (possibly several revisions of it) and supporting documents (material/process specifications, statement of work, quotes, forms…).
Files labeled CUSTOMER PO are the customer's purchase order; XOMETRY PO is the purchase order Xometry issued to the partner (it repeats the requirements the partner must meet). Both are requirement sources: use only the lines/notes for this part ({part_id} / {drawings}) and order-wide notes; ignore other parts' lines.
- Find the drawing of this part. If there are several revisions, use ONLY the latest (\`drawing_file\`, \`drawing_revision\`; older ones in \`other_versions_ignored\`).
- Collect the MATERIAL requirements from the latest drawing (title block MATERIAL field and notes) and from customer documents that state material requirements for this part (\`requirement_sources\` = files used). Ignore quotes, forms and files without material requirements.
- \`material_specifications\`: specification DOCUMENTS of the raw material, e.g. "AMS 5659", "ASTM B209", "MIL-…", a customer spec number. NOT alloy/temper designations such as "AL-7050-T7451", "6061-T6", "304 SS" — those go to \`material\` / \`condition_or_temper\`. \`processing_specifications\`: specifications of processing that changes the material's condition (heat treatment, aging, stress relief), e.g. "AMS 2759/3". Do NOT include finishing/coating/plating/painting specs (anodize, E-coat, zinc plating…) there: those go to the finish fields.
- \`processing_required\`: processing that changes the material's condition (heat treatment, aging, stress relief, cold work); empty if none. NOT the manufacturing process of the part (machining, 3D printing / SLA / SLS / FDM, print resolution, sheet cutting, welding, bending).
- \`other_material_notes\`: DFARS, country of origin, approved sources, allowed alternates/equivalents, etc.
- \`material_by_source\`: what EACH source says about the material, separately, one entry per source: drawing (latest revision only), customer_po, xometry_po, erp (the ERP material requirement above; file "ERP", page 0). \`material\` = alloy / grade as written there (e.g. "AL 7050"), \`temper\` = condition / temper (e.g. "T7451"; empty if none), \`specs\` = material specification documents that source names, \`quote\` = verbatim text with \`file\` and 1-based \`page\`. Skip a source that says nothing about the material.
- \`quotes\`: verbatim quotes with file name and 1-based page for every requirement you list (material and finish).
- Source priority: the latest DRAWING has the highest priority, then the POs, then ERP. Any discrepancy between the drawing and a PO or ERP is decided by the CM, so it must be listed as a conflict.
- \`conflicts\`: MATERIAL contradictions between the drawing, the POs, ERP and other customer documents: two sources allow DIFFERENT materials, grades, specs, types/classes or conditions — including when one source narrows or widens the choices the drawing gives (drawing "Type I or Type II" vs PO "Type I"; drawing "T651" vs ERP "T6/T651"). Not a conflict: one source only adds detail without changing what is allowed (e.g. adds the spec number of the same material), or a source is silent (blank MATERIAL field, no material note, no spec) — then the other source governs. Empty list if none.
- \`drawing_part_numbers\`: the part / drawing numbers printed on the latest drawing (title block, parts list).
- \`finish_required\`: the finish (coating, plating, painting, anodize, passivation…) the drawing and customer documents require, with color/class/type; empty if none.
- \`finish_specifications\`: finish specification designations that the drawing or customer documents REQUIRE for this part (e.g. "MIL-A-8625 Type II", "1E1850"). If a drawing only lists reference standards in a table, include a finish standard from it only when it is the one governing the finish, and say so in \`finish_notes\`.
- \`finish_notes\`: masking, threads/surfaces to keep free of coating, thickness, gloss, approved sources, etc.
- \`finish_conflicts\`: contradictions about the finish (finish type, color, class, spec) between the drawing, the POs, ERP and customer documents (same rules as \`conflicts\`, narrowing included).
Copy specification designations character by character (e.g. Caterpillar specs start with the digit 1: "1E4685", not "IE4685").
Use empty strings / empty lists when something is not stated. Never guess.
`;

  const LINK = obj({
    type: en('job_id', 'part_number', 'drawing_number', 'order_or_po', 'heat_or_lot', 'partner', 'other'),
    value: S, page: { type: 'integer' }, quote: S,
  });
  const SOURCE_ITEM = obj({
    source: en('drawing', 'customer_po', 'xometry_po', 'erp', 'other_customer_doc'),
    requirement: S,
    complies: en('yes', 'no', 'unclear'),
  });
  // Материал: отдельно — сам материал (сплав + состояние) и спецификация, для ✓ / ✗ в таблице на плашке
  const ITEM_OK = en('yes', 'no', 'unclear', 'not_stated');
  const MAT_SOURCE_ITEM = obj({ ...SOURCE_ITEM.properties, material_ok: ITEM_OK, spec_ok: ITEM_OK });
  const MAT_SOURCE_PROMPT = `\n  For the material also: \`material_ok\` = the certified alloy/grade and condition satisfy what that source states; \`spec_ok\` = the material specification that source names is certified. not_stated when the source does not state it.`;
  const sourcePrompt = (what) => `- \`source_compliance\`: one entry per requirement SOURCE that states a ${what} requirement for this part — drawing (latest revision), customer_po, xometry_po, erp, other_customer_doc. \`requirement\` = what that source allows (quote it briefly); \`complies\` = does the certified ${what} satisfy THAT source: yes / no / unclear. Judge each source on its own (a source that allows several options is satisfied by any of them). Skip sources that are silent about the ${what}. Judge only the ${what} itself (${what === 'material' ? 'material, grade, condition, material specification' : 'finish type, color/class, finish specification'}): requirements for SEPARATE certificates or compliance statements (RoHS, REACH, conflict minerals, CofC, FAI, test reports) are not ${what} requirements — do not list them here, mention them in \`problems\` if relevant.`;

  const CERT_SCHEMA = obj({
    documents: { type: 'array', items: obj({
      file_name: S,
      kind: en('mill_cert', 'distributor_cert', 'processing_cert', 'packing_slip_or_invoice', 'not_a_material_document', 'other'),
      duplicate_of: S, is_scanned_image: B, issuer: S, alloy_or_grade: S, condition_or_temper: S, processing_done: S,
      specifications: LIST, heat_number: S, lot_number: S, chemistry_present: B, mechanical_present: B,
      job_links: { type: 'array', items: LINK },
    }) },
    spec_compliance: { type: 'array', items: obj({ required_spec: S, applies: B, certified: B, certified_as: S, note: S }) },
    source_restriction: obj({ verdict: en('ok', 'violated', 'unclear', 'not_applicable'), note: S }),
    material_class: en('metal', 'non_metal', 'unknown'),
    final_condition_source: en('as_supplied', 'processing_cert', 'not_shown', 'not_applicable'),
    requirement_check: obj({ verdict: en('match', 'mismatch', 'unclear'), reason: S }),
    source_compliance: { type: 'array', items: MAT_SOURCE_ITEM },
    problems: LIST,
  });
  const CERT_PROMPT = `You are a quality reviewer checking the material certification package a machine shop (the partner) uploaded for one part.

Job (from Xometry ERP):
- Required material (ERP): {material}
- ERP notes for this part: {erp_notes}
- Job: {job_id}; Xometry part ID: {part_id}; customer part / drawing: {drawings}; order: {order}; quantity: {quantity}
- Partner: {partner}

Customer requirements (read earlier from the drawing and customer documents):
{requirements}

The attached MATERIAL CERT files ({count} file(s), each preceded by its file name) are all the files uploaded as "Material Cert" for this part. Treat them as ONE package: e.g. a mill cert for the raw material plus a separate certificate for heat treatment that brought it to the required condition.

Fill the JSON schema:
- One \`documents\` entry per file, in the given order. \`duplicate_of\`: file name of an earlier file with the same certificate, else empty.
- \`kind\`: mill_cert / distributor_cert = certifies the raw material; processing_cert = heat treatment, aging, stress relief or other processing of the material.
- Copy identifiers (heat, lot, batch, cert numbers) character by character as printed; a "batch number" is a lot number. Empty string when absent. Never guess.
- \`chemistry_present\` / \`mechanical_present\`: chemical composition / mechanical test values (tensile, yield, elongation, hardness…) are printed in that file.
- \`job_links\`: everything in that file that ties it to THIS job: job ID, Xometry part ID, customer part or drawing number, order/PO number, the partner's name, or a heat/lot that also appears in the raw-material cert. Page (1-based) and verbatim quote. Empty list if none.
- \`spec_compliance\`: one entry per specification in the customer requirements' material_specifications and processing_specifications. certified=true only if a certificate in the package states that same specification designation (revision letters may differ; say so in \`note\`). A different spec for the same alloy and temper does NOT count (e.g. required AMS 5659, cert only ASTM A564 → false). \`applies\`=false for specs of an ALTERNATIVE the requirements allow but the package did not use (e.g. "6061-T651 per AMS 4027, or 6061-T6511 per AMS 4150": T651 plate supplied → AMS 4150 applies=false). Empty list if there are none.
- \`source_restriction\`: if the requirements restrict where the material may come from (e.g. "McMaster-Carr not to be used for raw material", approved sources, country of origin), is it respected by the package (distributor / mill / packing slip)? not_applicable if there is no such restriction.
- \`final_condition_source\`: how the required condition/temper is certified: as_supplied, processing_cert, not_shown, or not_applicable (no condition required).
- \`requirement_check\`: does the package certify the required material in the required condition? Standard equivalents count as a match (e.g. "Ti-6Al-4V" = "Titanium Grade 5", "6061-T651" satisfies "6061-T6", "15Cr-5Ni AMS 5659" = 15-5PH). Explain in \`reason\`. Judge only the material and its condition: a raw-material cert that does not name this job, partner or part is NOT a reason for "unclear" (only processing certs must be tied to the job). Neither is a packing slip or invoice that also lists other items or other heats/lots without certificates: judge the certified material; mention the other lines in \`problems\` only. If the sources contradict each other, judge against the drawing and mention it.
${sourcePrompt('material')}${MAT_SOURCE_PROMPT}
- \`problems\`: what a reviewer should notice (illegible values, results of another heat, processing cert not tied to this job…). Empty list if none.
`;

  const QUOTE = obj({ value: S, page: { type: 'integer' }, quote: S });
  const FINISH_SCHEMA = obj({
    documents: { type: 'array', items: obj({
      file_name: S, kind: en('finish_cert', 'other_document'), duplicate_of: S,
      finisher_company: QUOTE, finisher_address: QUOTE, on_finisher_letterhead: B,
      part_identifiers: { type: 'array', items: obj({
        type: en('xometry_part_id', 'drawing_part_number', 'job_id', 'order_or_po', 'other'),
        value: S, page: { type: 'integer' }, quote: S }) },
      finish_type: S, color_or_class: S, specifications: LIST, quantity: QUOTE,
      signature_present: B, signer: S, date: QUOTE,
    }) },
    spec_compliance: { type: 'array', items: obj({ required_spec: S, applies: B, certified: B, certified_as: S, note: S }) },
    finish_check: obj({ verdict: en('match', 'mismatch', 'unclear'), reason: S }),
    source_compliance: { type: 'array', items: SOURCE_ITEM },
    problems: LIST,
  });
  const FINISH_PROMPT = `You are a quality reviewer checking the finish certification a supplier uploaded for one part.

Job (from Xometry ERP):
- Required finish (ERP): {finish}
- ERP notes for this part: {erp_notes}
- Job: {job_id}; Xometry part ID: {part_id}; customer part / drawing: {drawings}; order: {order}; quantity ordered: {quantity}
- Partner (the shop that made the part): {partner}

Customer requirements (read earlier from the drawing and customer documents):
{requirements}

The attached FINISH CERT files ({count} file(s), each preceded by its file name) are all the files uploaded as "Finish Cert" for this part; treat them as one package.

Fill the JSON schema, one \`documents\` entry per file in the given order. Copy values exactly as printed, with 1-based page and a verbatim quote; empty strings when absent; never guess.
- \`finisher_company\` / \`finisher_address\`: the company that did the finishing and its address as printed on the document. \`on_finisher_letterhead\`: the document is on that company's letterhead / own form (logo or company header with its address), not a plain unbranded sheet.
- \`part_identifiers\`: the drawing part number, Xometry part ID, job ID or PO printed on it.
- \`finish_type\`, \`color_or_class\`, \`specifications\`: what the cert says was applied and to which specification(s). A color code that is also a specification designation counts as a specification.
- \`quantity\`: quantity of parts finished for this part number.
- \`signature_present\`: a handwritten or electronic signature of the finisher (a typed name alone in a signature field counts only if marked as an electronic signature). \`date\`: the date of the certification/signature.
- \`spec_compliance\`: one entry per required finish specification from the customer requirements; certified=true only if the cert states that same designation; \`applies\`=false only for a spec of an alternative finish the requirements allow but that was not used. If the customer requirements list no finish specification, leave this list empty.
- \`finish_check\`: does the certified finish (type, color/class, spec) match the required finish? match / mismatch / unclear with a reason. The drawing has the highest priority; if the sources contradict each other, judge against the drawing and mention it.
${sourcePrompt('finish')}
- \`problems\`: anything a reviewer should notice (masking/plugging vs. surfaces that must stay uncoated, thickness, quantity differs from the order, illegible values…). Empty list if none.
`;

  const TRACE_SCHEMA = obj({
    documents: { type: 'array', items: obj({
      file_name: S,
      kind: en('mill_cert', 'distributor_cert', 'invoice_or_packing_slip', 'purchase_order', 'processing_cert', 'other'),
      duplicate_of: S, issuer: S, seller: S, buyer_or_ship_to: S, material: S,
      heat_numbers: LIST, other_identifiers: LIST, date: S,
    }) },
    producer: obj({ company: S, is_mill: B, file: S }),
    chain: { type: 'array', items: obj({
      from_company: S, to_company: S, evidence_files: LIST, linked_by: S, quote: S, linked: B, note: S }) },
    partner_is_end_buyer: obj({ value: B, evidence: S }),
    heat_consistent: obj({ value: B, note: S }),
    problems: LIST,
  });
  const TRACE_PROMPT = `You are a quality reviewer checking the MATERIAL TRACEABILITY package a machine shop (the partner) uploaded for one part.

Job (from Xometry ERP):
- Required material (ERP): {material}
- Job: {job_id}; Xometry part ID: {part_id}; order: {order}; quantity: {quantity}
- Partner (the shop that made the part = must be the END BUYER of the material): {partner}

The attached files (each preceded by a label and file name) are the TRACEABILITY files and the MATERIAL CERT files uploaded for this part. Together they must show the path of the material from the producing mill, through any distributors / processors, to the partner. Every hop must be linked to the previous one by the heat number or another shared identifier (cert number, PO, lot…).

Fill the JSON schema:
- One \`documents\` entry per file in the given order (copy identifiers character by character; empty when absent; never guess). \`seller\` / \`buyer_or_ship_to\`: who sold / who bought or received, as printed (invoices, packing slips, distributor certs "sold to / ship to").
- \`producer\`: the company that produced (melted/rolled) the material and the file that shows it; is_mill=false if no mill/producer document is present.
- \`chain\`: the hops in order, starting at the producer and ending at the partner: from_company → to_company, the files that prove that hop, \`linked_by\` (identifier shared with the previous hop, e.g. "heat F3222"), a verbatim quote, \`linked\`=true only if a document actually shows this transfer and the identifier ties it to the previous hop. If a hop is missing (e.g. nothing shows the partner bought from the distributor), still list it with linked=false and explain in \`note\`.
- Branches, locations and divisions of the same company (e.g. "Alro Steel Corporation, Jackson MI" and "Alro Steel, Oshkosh WI") are ONE company, not a separate hop. A processor shown as "c/o" (care of) or toll processor acting for a company is not a separate owner of the material.
- \`partner_is_end_buyer\`: a document shows the partner ({partner}) bought / received this material (name may differ slightly: DBA, abbreviations).
- \`heat_consistent\`: the same heat (or lot) runs through all hops.
- \`problems\`: missing pages, other heats, unreadable values, partner not named… Empty list if none.
`;

  // ---------------- CofC (шаблон Xometry: часть полей заполнила Xometry, остальное — партнёр, он может ошибаться) ----------------
  const MATCH = obj({ verdict: en('yes', 'no', 'unclear'), note: S });
  const COFC_FIELDS = ['customer_name', 'customer_po', 'customer_po_line', 'customer_part_name', 'customer_rev',
    'customer_serial', 'xometry_order_id', 'xometry_part_id', 'manufacturer_lot', 'material', 'material_lot', 'finish',
    'quantity', 'country_of_origin', 'notes', 'printed_name', 'title', 'date'];
  const COFC_SCHEMA = obj({
    is_cofc: B,
    form: en('xometry_template', 'partner_own_form', 'other'),
    // Только значения: со страницей и цитатой у каждого из 18 полей грамматика схемы слишком большая для API
    fields: obj(Object.fromEntries(COFC_FIELDS.map((k) => [k, S]))),
    signature_present: B,
    manufacturer_lot_field_on_form: B,   // в старой версии шаблона Xometry поля «Manufacturing Lot # / Batch #» нет
    po_line: obj({ line_in_customer_po: S, quote: S, note: S }),
    part_name_match: MATCH,
    material_match: MATCH,
    finish_match: MATCH,
    material_lot_in_cert: obj({ verdict: en('yes', 'no', 'unclear', 'no_cert'), cert_file: S, note: S }),
    problems: LIST,
  });
  const COFC_PROMPT = `You are a quality reviewer checking the Certificate of Conformance (CofC) a machine shop (the partner) uploaded for one part. Xometry gives the partner a partly pre-filled CofC form; the partner completes it, and can make mistakes.

Reference data (Xometry ERP):
- Job: {job_id}; Xometry order ID: {order}; Xometry part ID: {part_id}; quantity ordered: {quantity}
- Customer PO number (from the order): {customer_po_number}
- Required material (ERP): {material}; required finish (ERP): {finish}
- Customer part / drawing: {drawings}

Customer requirements (read earlier from the drawing and POs):
{requirements}

Attached (each preceded by a label and file name): the COFC FILE, the CUSTOMER PO (if any) and the MATERIAL CERT files (if any).

Fill the JSON schema:
- \`fields\`: copy every CofC field value exactly as printed or handwritten (value only, without the field label); empty string when the field is blank or absent. "N/A" is copied as "N/A". \`signature_present\`: a handwritten or electronic signature (not just a typed name) is in the signature area. \`manufacturer_lot_field_on_form\`: the form has a "Manufacturing Lot # / Batch #" field at all (some versions of the form do not).
- \`po_line\`: the line / item number of THIS part (customer part / drawing number above) in the CUSTOMER PO, with a quote of that line; empty if there is no customer PO or the part is not found (say why in \`note\`).
- \`part_name_match\`: does the CofC customer part name / number identify the same part as the drawing (revision suffixes and file extensions may differ)?
- \`material_match\`: does the CofC material state the required material? Judge against the drawing first. A shorter name of the same material is a match (e.g. "Accura Xtreme" for "ABS ACCURA XTREME GRAY"; "6061-T6" for "Aluminum 6061-T6"); a different alloy, grade or temper is not.
- \`finish_match\`: does the CofC finish agree with the required finish? Judge against the drawing first. "None", "Natural", "As machined", "Standard" mean no finish and agree with each other.
- \`material_lot_in_cert\`: is the CofC material lot / heat printed in one of the MATERIAL CERT files? no_cert if no material cert is attached.
- \`problems\`: anything else a reviewer should notice (crossed-out values, a different part on the form, illegible fields…). Empty list if none.
`;

  // Вердикт CofC: сверка полей кодом. rows: [{ field, found, expected, status: ok|bad|warn|info, note }]
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const blank = (s) => !String(s || '').trim() || /^(n\/?a|none|-+|tbd)$/i.test(String(s).trim());
  function parseUsDate(s) {
    const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s || '');
    if (!m) return null;
    const d = new Date(m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[1]) - 1, Number(m[2]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  function cofcVerdict(d, ctx = {}) {
    const f = d.fields;
    const v = (k) => String(f[k] || '');
    const rows = [];
    const add = (field, found, expected, status, note = '') => rows.push({ field, found, expected: expected || '', status, note });
    const same = (a, b) => norm(a) === norm(b);
    const fromMatch = (field, k, m, expected) => {
      if (blank(v(k))) add(field, v(k), expected, 'bad', 'Empty');
      else add(field, v(k), expected, m.verdict === 'yes' ? 'ok' : m.verdict === 'no' ? 'bad' : 'warn', m.note);
    };
    if (!d.is_cofc) return { verdict: 'reject', why: ['The file is not a Certificate of Conformance'], info: [], rows };

    const po = ctx.customer_po_number && ctx.customer_po_number !== 'unknown' ? ctx.customer_po_number : '';
    if (blank(v('customer_po'))) add('Customer PO', v('customer_po'), po, 'bad', 'Empty');
    else if (!po) add('Customer PO', v('customer_po'), '', 'warn', 'No PO number in the ERP order: check manually');
    else add('Customer PO', v('customer_po'), po, same(v('customer_po'), po) ? 'ok' : 'bad');

    const line = d.po_line.line_in_customer_po;
    const lineNum = (s) => String(parseInt(String(s).replace(/^\D+/, ''), 10));
    if (blank(v('customer_po_line'))) add('Customer PO line', v('customer_po_line'), line, line ? 'bad' : 'warn', 'Empty');
    else if (!line) add('Customer PO line', v('customer_po_line'), '', 'warn', d.po_line.note || 'Line not found in the customer PO: check manually');
    else add('Customer PO line', v('customer_po_line'), line, lineNum(v('customer_po_line')) === lineNum(line) ? 'ok' : 'bad', d.po_line.quote);

    fromMatch('Customer part', 'customer_part_name', d.part_name_match, ctx.drawings);

    const rev = ctx.drawing_revision || '';
    const revNorm = (s) => norm(s).replace(/^rev(ision)?/, '');
    if (blank(v('customer_rev'))) add('Customer rev', v('customer_rev'), rev, rev ? 'warn' : 'info', rev ? 'Not filled: the drawing is rev ' + rev : '');
    else if (!rev) add('Customer rev', v('customer_rev'), '', 'warn', 'No revision found on the drawing: check manually');
    else add('Customer rev', v('customer_rev'), rev, revNorm(v('customer_rev')) === revNorm(rev) ? 'ok' : 'bad', revNorm(v('customer_rev')) === revNorm(rev) ? '' : `Latest drawing is rev ${rev}`);

    add('Xometry order ID', v('xometry_order_id'), ctx.order, blank(v('xometry_order_id')) ? 'bad' : same(v('xometry_order_id'), ctx.order) ? 'ok' : 'bad');
    add('Xometry part ID', v('xometry_part_id'), ctx.part_id, blank(v('xometry_part_id')) ? 'bad' : same(v('xometry_part_id'), ctx.part_id) ? 'ok' : 'bad');
    if (blank(v('manufacturer_lot')) && !d.manufacturer_lot_field_on_form) add('Manufacturer lot', '', '', 'info', 'No such field on this version of the form');
    else add('Manufacturer lot', v('manufacturer_lot'), ctx.job_id, blank(v('manufacturer_lot')) ? 'bad'
      : norm(v('manufacturer_lot')).includes(norm(ctx.job_id)) ? 'ok' : 'bad', blank(v('manufacturer_lot')) ? 'Empty' : '');

    fromMatch('Material', 'material', d.material_match, ctx.material);
    // Материал уже проверен в кейсе Material Verification (VQC Pass) — расхождение с чертежом не ошибка, а «посмотри»
    const matRow = rows[rows.length - 1];
    if (ctx.mv_case && matRow.status === 'bad' && !blank(v('material'))) {
      Object.assign(matRow, { status: 'warn', note: `Material verified in MV case ${ctx.mv_case} (VQC Pass). ${matRow.note}` });
    }
    const ml = d.material_lot_in_cert;
    if (blank(v('material_lot'))) add('Material lot', v('material_lot'), '', 'bad', 'Empty');
    else add('Material lot', v('material_lot'), '', { yes: 'ok', no: 'bad', unclear: 'warn', no_cert: 'warn' }[ml.verdict],
      ml.verdict === 'yes' ? `In ${ml.cert_file}` : ml.verdict === 'no_cert' ? 'No material cert to compare' : ml.note);
    fromMatch('Finish', 'finish', d.finish_match, ctx.finish);

    const qty = Number((/\d[\d,]*/.exec(v('quantity')) || [''])[0].replace(/,/g, ''));
    const want = Number(ctx.quantity) || 0;
    if (!qty) add('Quantity', v('quantity'), String(want || ''), 'bad', 'Empty');
    else if (!want || qty === want) add('Quantity', v('quantity'), String(want || ''), want ? 'ok' : 'info');
    else if (qty < want) add('Quantity', v('quantity'), String(want), 'warn', 'Less than ordered: partial shipment?');
    else add('Quantity', v('quantity'), String(want), 'bad', 'More than ordered');

    add('Country of origin', v('country_of_origin'), '', blank(v('country_of_origin')) ? 'warn' : 'ok', blank(v('country_of_origin')) ? 'Empty' : '');
    add('Printed name', v('printed_name'), '', blank(v('printed_name')) ? 'bad' : 'ok', blank(v('printed_name')) ? 'Empty' : '');
    add('Title', v('title'), '', blank(v('title')) ? 'bad' : 'ok', blank(v('title')) ? 'Empty' : '');
    add('Signature', d.signature_present ? 'present' : 'none', '', d.signature_present ? 'ok' : 'bad');
    const dt = parseUsDate(v('date'));
    if (blank(v('date'))) add('Date', v('date'), '', 'bad', 'Empty');
    else if (!dt) add('Date', v('date'), '', 'warn', 'Not a date (MM/DD/YYYY)');
    else if (dt.getTime() > Date.now() + 864e5) add('Date', v('date'), '', 'bad', 'In the future');
    else if (ctx.accepted && dt.getTime() < new Date(ctx.accepted).getTime() - 864e5) add('Date', v('date'), '', 'warn', 'Before the job was accepted');
    else add('Date', v('date'), '', 'ok');
    if (!blank(v('customer_serial'))) add('Customer serial', v('customer_serial'), '', 'info');
    if (!blank(v('notes'))) add('Notes', v('notes'), '', 'info');

    const label = (r) => `${r.field}: ${r.found || 'empty'}${r.expected ? ` (expected ${r.expected})` : ''}${r.note ? ` — ${r.note}` : ''}`;
    const bad = rows.filter((r) => r.status === 'bad').map(label);
    const warn = rows.filter((r) => r.status === 'warn').map(label);
    const info = [`Form: ${d.form}`];
    if (bad.length) return { verdict: 'reject', why: [...bad, ...warn], info, rows };
    if (warn.length) return { verdict: 'check', why: warn, info, rows };
    return { verdict: 'accept', why: [], info, rows };
  }

  const fill = (tpl, ctx) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in ctx ? String(ctx[k]) : m));

  // ---------------- Вердикты (правила VQC, как в doccheck.py) ----------------
  // Чертёж главный; расхождение чертежа с PO/ERP решает CM: проходит по одному источнику и не проходит по другому —
  // ask CM; не проходит ни по одному — reject; проходит по всем — противоречия источников не важны.
  function sourceSplit(d) {
    // Источник может прийти несколькими записями: не проходит хотя бы по одной — не проходит
    const sc = d.source_compliance || [];
    const failed = new Set(sc.filter((s) => s.complies === 'no').map((s) => s.source));
    return {
      no: sc.filter((s) => s.complies === 'no').map((s) => `${s.source}: ${s.requirement}`),
      yes: [...new Set(sc.filter((s) => s.complies === 'yes' && !failed.has(s.source)).map((s) => s.source))],
    };
  }

  function materialVerdict(d) {
    const rc = d.requirement_check;
    const docs = d.documents.filter((x) => !x.duplicate_of);
    const info = d.documents.filter((x) => x.duplicate_of).map((x) => `${x.file_name}: duplicate of ${x.duplicate_of}`);
    const { no, yes } = sourceSplit(d);
    if (no.length && yes.length) return { verdict: 'ask CM', why: [...no.map((x) => `Fails ${x}`), `Satisfies ${yes.join(', ')}`], info };
    if (no.length || rc.verdict === 'mismatch') {
      return { verdict: 'reject', why: no.length ? no.map((x) => `Fails ${x}`) : [`Material mismatch: ${rc.reason}`], info };
    }
    const base = docs.filter((x) => x.kind === 'mill_cert' || x.kind === 'distributor_cert');
    const proc = docs.filter((x) => x.kind === 'processing_cert');
    const has = (f) => base.some(f);
    const metal = d.material_class !== 'non_metal';
    const missing = !base.length ? ['No raw-material certificate'] : [
      [has((x) => x.heat_number || x.lot_number), 'No heat/lot number'],
      [has((x) => x.specifications.length), 'No standard/specification'],
      [has((x) => x.mechanical_present), 'No mechanical properties'],
      [has((x) => x.chemistry_present), 'No chemical properties'],
    ].filter(([ok]) => !ok).map(([, msg]) => msg);
    const bad = metal ? [...missing] : [];
    if (!metal) missing.forEach((m) => info.push(`(non-metal) ${m}`));
    if (d.final_condition_source === 'processing_cert') {
      const unlinked = proc.filter((x) => !x.job_links.length).map((x) => x.file_name);
      if (!proc.length || unlinked.length === proc.length) bad.push(`Processing cert not tied to this job: ${unlinked.join(', ') || 'none found'}`);
      else proc.filter((x) => x.job_links.length).forEach((x) => info.push(`${x.file_name} tied by ${x.job_links.map((l) => `${l.type}=${l.value}`).join('; ')}`));
    }
    d.spec_compliance.forEach((s) => {
      if (!s.applies) info.push(`Alternative spec ${s.required_spec} not used`);
      else if (!s.certified) bad.push(`Required spec ${s.required_spec} not certified${s.certified_as ? ` (cert: ${s.certified_as})` : ''}: ${s.note}`);
      else info.push(`Spec ${s.required_spec} certified${s.certified_as ? ` as ${s.certified_as}` : ''}`);
    });
    const src = d.source_restriction;
    if (src.verdict === 'violated') bad.push(`Source restriction violated: ${src.note}`);
    else if (src.verdict === 'ok' || src.verdict === 'unclear') info.push(`Source restriction ${src.verdict}: ${src.note}`);
    if (bad.length) return { verdict: 'reject', why: bad, info };
    if (rc.verdict === 'unclear' || d.final_condition_source === 'not_shown') return { verdict: 'check', why: [`Material/condition unclear: ${rc.reason}`], info };
    return { verdict: 'accept', why: [], info };
  }

  function finishVerdict(d) {
    const docs = d.documents.filter((x) => !x.duplicate_of && x.kind === 'finish_cert');
    const info = d.documents.filter((x) => x.duplicate_of).map((x) => `${x.file_name}: duplicate of ${x.duplicate_of}`);
    d.documents.filter((x) => x.kind !== 'finish_cert' && !x.duplicate_of).forEach((x) => info.push(`${x.file_name}: not a finish cert`));
    if (!docs.length) return { verdict: 'reject', why: ['No finish certificate'], info };
    const has = (f) => docs.some(f);
    const bad = [
      [has((x) => x.finisher_company.value && x.on_finisher_letterhead), 'Not on the finisher\'s letterhead'],
      [has((x) => x.finisher_address.value), 'No finisher address'],
      [has((x) => x.part_identifiers.some((i) => i.type === 'drawing_part_number' || i.type === 'xometry_part_id')), 'No drawing part number / part ID'],
      [has((x) => x.specifications.length), 'No finish specification'],
      [has((x) => x.quantity.value), 'No quantity'],
      [has((x) => x.signature_present), 'No finisher signature'],
      [has((x) => x.date.value), 'No date'],
    ].filter(([ok]) => !ok).map(([, msg]) => msg);
    d.spec_compliance.forEach((s) => {
      if (s.applies && !s.certified) bad.push(`Required spec ${s.required_spec} not certified${s.certified_as ? ` (cert: ${s.certified_as})` : ''}: ${s.note}`);
    });
    const fc = d.finish_check;
    const { no, yes } = sourceSplit(d);
    if (no.length && yes.length) return { verdict: 'ask CM', why: [...no.map((x) => `Fails ${x}`), `Satisfies ${yes.join(', ')}`, ...bad], info };
    if (no.length) no.forEach((x) => bad.push(`Fails ${x}`));
    else if (fc.verdict === 'mismatch') bad.push(`Finish mismatch: ${fc.reason}`);
    if (bad.length) return { verdict: 'reject', why: bad, info };
    if (fc.verdict === 'unclear') return { verdict: 'check', why: [`Finish unclear: ${fc.reason}`], info };
    return { verdict: 'accept', why: [], info };
  }

  function traceVerdict(d) {
    const docs = d.documents.filter((x) => !x.duplicate_of);
    const info = d.documents.filter((x) => x.duplicate_of).map((x) => `${x.file_name}: duplicate of ${x.duplicate_of}`);
    let bad = [];
    if (!d.producer.is_mill) bad.push('No producing mill document');
    if (!d.chain.length) bad.push('No chain shown');
    d.chain.forEach((h) => (h.linked ? info : bad).push(`${h.from_company || '?'} → ${h.to_company || '?'}: `
      + (h.linked ? `linked by ${h.linked_by}` : `BROKEN ${h.note}`)));
    if (!d.partner_is_end_buyer.value) bad.push(`No document shows the partner bought the material: ${d.partner_is_end_buyer.evidence}`);
    if (!d.heat_consistent.value) bad.push(`Heat/lot not consistent: ${d.heat_consistent.note}`);
    if (!docs.length) bad = ['No traceability documents'];
    return bad.length ? { verdict: 'reject', why: bad, info } : { verdict: 'accept', why: [], info };
  }

  // Короткие данные для плашки
  function materialFacts(d) {
    const base = d.documents.filter((x) => !x.duplicate_of && (x.kind === 'mill_cert' || x.kind === 'distributor_cert'));
    const proc = d.documents.filter((x) => !x.duplicate_of && x.kind === 'processing_cert');
    const uniq = (a) => [...new Set(a.filter(Boolean))];
    return {
      material: uniq(base.map((x) => `${x.alloy_or_grade} ${x.condition_or_temper}`.trim())).join('; '),
      heat: uniq(base.map((x) => x.heat_number)).join(', '),
      lot: uniq(base.map((x) => x.lot_number)).join(', '),
      specs: uniq(base.flatMap((x) => x.specifications)).join(', '),
      issuer: uniq(base.map((x) => x.issuer)).join(', '),
      processing: uniq(proc.map((x) => x.processing_done)).join('; '),
      chemistry: base.some((x) => x.chemistry_present), mechanical: base.some((x) => x.mechanical_present),
      materialClass: d.material_class,
      // ✓ / ✗ по каждому источнику (таблица на плашке); «нет» хоть в одной записи источника — «нет»
      bySource: d.source_compliance.reduce((m, s) => {
        const worse = (a, b) => (['no', 'unclear', 'yes', 'not_stated'].find((v) => v === a || v === b) || a || b);
        const o = m[s.source] || {};
        m[s.source] = { material: worse(o.material, s.material_ok), spec: worse(o.spec, s.spec_ok),
          note: [o.note, s.requirement].filter(Boolean).join('; ') };
        return m;
      }, {}),
      restriction: d.source_restriction,
    };
  }
  function finishFacts(d) {
    const x = d.documents.find((y) => y.kind === 'finish_cert' && !y.duplicate_of);
    if (!x) return null;
    return {
      finisher: x.finisher_company.value, address: x.finisher_address.value, letterhead: x.on_finisher_letterhead,
      partIdOk: x.part_identifiers.some((i) => i.type === 'drawing_part_number' || i.type === 'xometry_part_id'),
      finish: `${x.finish_type} ${x.color_or_class}`.trim(), specs: x.specifications.join(', '),
      ids: x.part_identifiers.map((i) => i.value).join(', '), quantity: x.quantity.value,
      signed: x.signature_present, signer: x.signer, date: x.date.value,
    };
  }
  function traceFacts(d) {
    return {
      chain: d.chain.length ? [d.chain[0].from_company, ...d.chain.map((h) => h.to_company)] : [],
      hops: d.chain.map((h) => ({ from: h.from_company, to: h.to_company, linked: h.linked, by: h.linked_by, note: h.note })),
      endBuyer: d.partner_is_end_buyer.value,
      heats: [...new Set(d.documents.flatMap((x) => x.heat_numbers))].join(', '),
    };
  }

  // ---------------- Вызов модели ----------------
  async function apiKey() {
    const r = await chrome.storage.local.get(KEY_STORE);
    const key = String(r[KEY_STORE] || '').trim();
    if (!key) throw new Error('No Anthropic API key: enter it in the popup (Documents → Document check)');
    return key;
  }

  async function ask(key, model, parts, prompt, schema) {
    const content = [];
    parts.forEach((p) => {
      content.push({ type: 'text', text: `${p.label}: ${p.name}` });
      content.push(p.mediaType === 'application/pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.base64 } }
        : { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.base64 } });
    });
    content.push({ type: 'text', text: prompt });
    const size = parts.reduce((s, p) => s + p.base64.length, 0);
    if (size > MAX_REQUEST_B64) throw new Error(`Files too large for one request (${Math.round(size / 1048576)} MB)`);
    const body = {
      model, max_tokens: 16000, messages: [{ role: 'user', content }],
      output_config: { format: { type: 'json_schema', schema } },
    };
    const headers = {
      'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    // Sonnet / Opus: отказ классификатора → сервер сам повторяет на запасной модели
    if (FALLBACK_OK.has(model)) { headers['anthropic-beta'] = 'server-side-fallback-2026-07-01'; body.fallbacks = 'default'; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const t0 = Date.now();
    let r;
    try {
      r = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'Claude API timed out' : `Claude API request failed: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || `HTTP ${r.status}`;
      throw new Error(r.status === 401 ? 'Claude API: invalid API key' : `Claude API: ${msg}`);
    }
    const [pin, pout] = PRICES[model] || [0, 0];
    const u = data.usage || {};
    const cost = (u.input_tokens || 0) * pin / 1e6 + (u.output_tokens || 0) * pout / 1e6;
    if (data.stop_reason === 'refusal') throw new Error('The model declined this request');
    if (data.stop_reason === 'max_tokens') throw new Error('The answer was cut off (max tokens)');
    const text = ((data.content || []).find((b) => b.type === 'text') || {}).text;
    if (!text) throw new Error('Empty answer from the model');
    return { data: JSON.parse(text), cost, secs: (Date.now() - t0) / 1000 };
  }

  // Файл → { label, name, mediaType, base64 } | null (не PDF и не картинка — модели не отдаём)
  async function loadPart(f, loadUrl) {
    const ext = (/\.([a-z0-9]+)$/i.exec(f.name || '') || [])[1];
    const lower = (ext || '').toLowerCase();
    let base64 = f.base64;
    let type = '';
    if (!base64) {
      const file = await loadUrl(f.url);
      base64 = file.base64;
      type = file.type || '';
    }
    // Тип — по содержимому, не по имени: «.pdf» бывает картинкой или HTML-страницей ошибки, и тогда API отклоняет весь запрос
    const head = sniff(base64);
    if (head.pdfAt > 0) base64 = reencodeFrom(base64, head.pdfAt);   // мусор перед %PDF (читатели PDF его терпят, API — нет)
    const mediaType = head.pdfAt >= 0 ? 'application/pdf' : head.image
      || (lower === 'pdf' || /pdf/i.test(type) || IMAGE_TYPES[lower] || /^image\//i.test(type) ? 'invalid' : '');
    if (mediaType === 'invalid') throw new Error('not a valid PDF or image');
    if (!mediaType) return null;
    return { label: LABELS[f.role], name: f.name, role: f.role, mediaType, base64 };
  }
  // Первые байты файла: где начинается %PDF (в пределах 1 КБ) или какая это картинка
  function sniff(base64) {
    let bytes = '';
    try { bytes = atob(base64.slice(0, 1368)); } catch (e) { return { pdfAt: -1, image: '' }; }
    const image = bytes.startsWith('\x89PNG') ? 'image/png' : bytes.startsWith('\xff\xd8\xff') ? 'image/jpeg'
      : bytes.startsWith('GIF8') ? 'image/gif' : bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP' ? 'image/webp' : '';
    return { pdfAt: bytes.indexOf('%PDF'), image };
  }
  function reencodeFrom(base64, offset) {
    const bin = atob(base64);
    const chunks = [];
    for (let i = offset; i < bin.length; i += 0x8000) chunks.push(bin.slice(i, i + 0x8000));
    return btoa(chunks.join(''));
  }

  // pkg: { job, part, fp, ctx: { material, finish, erp_notes, job_id, part_id, drawings, order, quantity, partner },
  //        kinds: ['material','trace','finish'], files: [{ role, name, url? , base64? }] }
  // loadUrl(url) → { base64, type } (файл из ERP с cookies пользователя)
  async function run(pkg, modelKey, loadUrl, onStep = () => {}) {
    const model = MODELS[modelKey];
    if (!model) throw new Error('Unknown model');
    const key = await apiKey();
    const kinds = (pkg.kinds || []).filter((k) => KINDS.includes(k));
    if (!kinds.length) throw new Error('Nothing to check: no Material Cert, Traceability, Finish Cert or CofC files');
    // Не даём service worker заснуть, пока ждём ответы модели (запрос идёт дольше 30 с)
    const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 20000);
    try {
      onStep('Downloading the files…');
      const skipped = [];
      const loaded = [];
      for (const f of pkg.files || []) {
        try {
          const p = await loadPart(f, loadUrl);
          if (p) loaded.push(p); else skipped.push(`${f.name} (not a PDF or image)`);
        } catch (e) { skipped.push(`${f.name} (${e.message})`); }
      }
      const of = (...roles) => loaded.filter((p) => roles.includes(p.role));
      const ctx = pkg.ctx;
      let cost = 0;
      const result = { model: modelKey, modelName: MODEL_NAMES[modelKey], time: Date.now(), skipped, checks: {}, errors: {},
        mvCase: pkg.mvCase || '' };

      // Шаг 1 — требования. Модель шага 1 — всегда Haiku: на тестах ей хватало, а дорогая перепроверка — про сертификаты
      let req = null;
      const reqParts = of('customer', 'customer_po', 'xometry_po');
      if (reqParts.length) {
        onStep('Reading the drawing and POs…');
        try {
          const a = await ask(key, MODELS.haiku, reqParts, fill(REQ_PROMPT, ctx), REQ_SCHEMA);
          req = a.data;
          cost += a.cost;
        } catch (e) { result.errors.requirements = e.message; }
      }
      result.req = req && {
        drawing_file: req.drawing_file, drawing_revision: req.drawing_revision, material: req.material,
        material_specifications: req.material_specifications, condition_or_temper: req.condition_or_temper,
        material_by_source: req.material_by_source || [],
        processing: [req.processing_required, ...req.processing_specifications].filter(Boolean).join(' '),
        other_material_notes: req.other_material_notes, conflicts: req.conflicts,
        finish_required: req.finish_required, finish_specifications: req.finish_specifications,
        finish_notes: req.finish_notes, finish_conflicts: req.finish_conflicts,
      };
      const pick = (keys) => (req ? JSON.stringify(Object.fromEntries(keys.map((k) => [k, req[k]])), null, 1)
        : 'No customer files: only the ERP requirement is known.');

      // Шаг 2 — сертификаты, параллельно
      onStep('Checking the certificates…');
      const jobs = [];
      if (kinds.includes('material') && of('material').length) {
        const parts = of('material');
        jobs.push(['material', parts, fill(CERT_PROMPT, { ...ctx, count: parts.length, requirements: pick(['drawing_file', 'drawing_revision',
          'material', 'material_specifications', 'condition_or_temper', 'material_by_source', 'processing_required', 'processing_specifications',
          'other_material_notes', 'conflicts']) }), CERT_SCHEMA, materialVerdict, materialFacts]);
      }
      if (kinds.includes('finish') && of('finish').length) {
        const parts = of('finish');
        jobs.push(['finish', parts, fill(FINISH_PROMPT, { ...ctx, count: parts.length, requirements: pick(['drawing_file',
          'drawing_revision', 'drawing_part_numbers', 'finish_required', 'finish_specifications', 'finish_notes',
          'finish_conflicts']) }), FINISH_SCHEMA, finishVerdict, finishFacts]);
      }
      if (kinds.includes('trace') && of('trace').length) {
        // Цепочку читаем по Traceability + Material Cert вместе: сертификат завода часто лежит только в Material Cert
        jobs.push(['trace', [...of('trace'), ...of('material')], fill(TRACE_PROMPT, ctx), TRACE_SCHEMA, traceVerdict, traceFacts]);
      }
      if (kinds.includes('cofc') && of('cofc').length) {
        // Строку PO ищем в PO заказчика, lot — в сертификатах на материал; ревизия — последняя ревизия чертежа (шаг 1)
        const cctx = { ...ctx, drawing_revision: (req && req.drawing_revision) || '', mv_case: pkg.mvCase || '' };
        jobs.push(['cofc', [...of('cofc'), ...of('customer_po'), ...of('material')], fill(COFC_PROMPT, { ...cctx,
          requirements: pick(['drawing_file', 'drawing_revision', 'drawing_part_numbers', 'material', 'condition_or_temper',
            'finish_required', 'finish_specifications']) }), COFC_SCHEMA, (d) => cofcVerdict(d, cctx), () => ({})]);
      }
      await Promise.all(jobs.map(async ([kind, parts, prompt, schema, decide, facts]) => {
        try {
          const a = await ask(key, model, parts, prompt, schema);
          cost += a.cost;
          const v = decide(a.data);
          result.checks[kind] = { ...v, facts: facts(a.data), problems: a.data.problems || [],
            files: parts.map((p) => p.name), secs: Math.round(a.secs) };
        } catch (e) { result.errors[kind] = e.message; }
      }));
      result.cost = cost;
      await chrome.storage.local.set({ [`${RESULT_PREFIX}${pkg.job}|${pkg.part}`]: { fp: pkg.fp || '', result } });
      return result;
    } finally {
      clearInterval(keepAlive);
    }
  }

  async function cached(job, part) {
    const k = `${RESULT_PREFIX}${job}|${part}`;
    const r = await chrome.storage.local.get(k);
    return r[k] || null;
  }

  XT.aiDocCheck = { run, cached, MODELS, KEY_STORE, RESULT_PREFIX,
    _test: { materialVerdict, finishVerdict, traceVerdict, cofcVerdict, fill } };
})();
