# Chrome Web Store — данные для публикации

Сборка: `powershell -ExecutionPolicy Bypass -File pack.ps1` → `dist/xometry-tools-<version>.zip`.
Перед каждой загрузкой поднимать `version` в `manifest.json` (магазин не примет ту же или меньшую версию).

## Store listing

**Name:** Xometry Tools (из manifest)

**Summary** (из manifest, ≤132 символов):
Helper tools for the Xometry VQC team in Salesforce and QC Center: ERP cards, highlights, partner rating, quick text and more.

**Description:**
```
Internal helper tools for the Xometry VQC team. Requires access to Xometry ERP.

Salesforce:
• SF cases sidebar — job, partner and customer details next to Salesforce records
• Open in ERP — opens the job of the current Case in ERP
• Take case — assigns the open Case to you in one click
• Child case — creates a child case of the open Case from a short form (record type, job, subject) and posts a ready-to-edit message to the Case Manager
• Quick text — your own buttons that insert prepared text into a Case
• Partner rating — personal red / yellow / green marks for partners (right-click menu)
• Partners and Customers — your own lists with notes; matching ERP cards get a warning sign
• Additional VQC Email check — reminds to add the case's Additional VQC Email to CC before sending
• Text highlighter — highlights words and phrases you choose
• Auto refresh — reloads the page on a timer, never while you are typing
• New STD templates (temporary) — marks Standard cases where the partner must use the Xometry report template

QC Center:
• Part info bar — part number, the ballooned drawing and report template from ERP
• Accept All / Follow up / Reject All in the Submit Verdict dialog
• Text highlighter

Every tool can be turned on or off in the popup; the built-in guide (Guide button in the popup) explains each one.
Settings can be exported and imported.
The extension talks to Xometry ERP and your Salesforce org using your existing logins. Usage statistics (which tools
are on, how often they are used and your Salesforce name; no case or customer data) go to the developer and can be
turned off in Settings.
```

**Category:** Workflow & Planning (или Developer Tools)
**Language:** English

**Графика** (обязательно):
- Иконка 128×128 — `icons/icon128.png` (уже есть)
- Минимум 1 скриншот 1280×800 или 640×400 (PNG/JPEG). Замазать имена клиентов, email, номера джобов
- Small promo tile 440×280 — обязателен для публичных/unlisted

## Privacy practices

**Single purpose:**
```
Adds productivity tools for the Xometry VQC team to Salesforce and Xometry QC Center: showing related ERP job data, creating child cases, quick text insertion, text highlighting and verdict shortcuts.
```

**Permission justifications:**
- `storage`: `Stores the user's settings (enabled tools, highlight rules, quick-text buttons), personal partner ratings and a short-lived cache of ERP responses.`
- `contextMenus`: `Adds a "Partner rating" item to the right-click menu on Salesforce pages so the user can mark a partner link or selected name.`
- `declarativeNetRequestWithHostAccess`: `Sets the Origin and Referer headers to www.xometry.com on the extension's own requests to the Xometry ERP GraphQL endpoint, which rejects requests with an extension origin. The requests read job and order data and, only when the user turns on the "Shipping block toggle" tool and confirms each change, switch the job's Partner Shipping Block. One static rule, no other requests are changed.`
- Host permissions (`api.xometry.com`, `www.xometry.com/api`, `www.xometry.com/graphql`): `The background service worker requests job, partner and customer data from Xometry ERP APIs with the user's own ERP session, to show it next to Salesforce records.`
- Optional `cookies` + optional host `*.my.salesforce.com` (не запрашиваются при установке; кнопкой в popup — для Child case, Queue summary в режиме «from last Pending» и админских Case timeline / Staff stats): `Optional, requested only when the user grants it in the popup. Uses the user's own Salesforce session with the Salesforce API to load case history (owner and status changes) shown on Salesforce case lists, and — only when the user turns on the "Child case" tool, fills in its form and presses Create — to create a child case of the open case, post the user's message to its feed and assign it to the owner the user chose.`
- Optional host `docs.google.com` (не запрашивается при установке; кнопкой в popup или по клику на метку «Tmpl 🔑» — для временного New STD templates): `Optional, requested only when the user grants it. Reads one team Google Sheet (the list of partners that must use the Xometry report template) with the user's own Google login, about once an hour, and keeps only the partner IDs. Nothing is written to Google.`
- `offscreen`: `Plays a short sound when the user's "New case alert" tool finds a new case in a Salesforce case list open in a background tab (a background tab cannot play sound by itself). Only the sound; nothing else runs in the offscreen document.`
- `alarms`: `Wakes the extension every 1–5 minutes (the user's setting) to check the user's Salesforce case list for new cases, only while the user's "New case alert" tool is on and Salesforce API access is granted.`
- Optional `notifications` (кнопкой в popup, для New case alert): `Optional, requested only when the user turns on "New case alert" and grants it. Shows a desktop notification with the case number and subject when a new case appears in the user's open Salesforce case list; clicking it opens the case.`
- Content scripts (`*.lightning.force.com`, `*.xometry.com/qc-center-app`): `The tools run only on Salesforce Lightning and Xometry QC Center pages, where they add buttons, a sidebar and highlights.`

**Remote code:** No, I am not using remote code.

**Data usage** — отметить:
- Personally identifiable information (имена/email клиентов из ERP отображаются на странице; имя пользователя
  Salesforce уходит в статистику)
- User activity (статистика: счётчики нажатий кнопок расширения, с версии 1.2.0)
- Website content

И все три подтверждения:
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL:**
https://github.com/ArtemKolchyk/xometry-tools/blob/main/xometry-extension/PRIVACY.md
(репозиторий должен быть публичным, иначе нужен другой хостинг)
