# Xometry Tools — Privacy Policy

_Last updated: 2026-12-09_

Xometry Tools is a browser extension for members of the Xometry VQC team. It adds helper tools to
Salesforce (`*.lightning.force.com`) and Xometry QC Center.

## What data the extension handles

- **ERP data.** To show job, partner and customer details next to Salesforce records, the extension
  requests them from Xometry ERP APIs (`api.xometry.com`, `www.xometry.com/api`) using the user's
  existing ERP login session. This data may include company names, contact names, email addresses and job shipping addresses.
  It is only displayed to the user and kept in a short-lived local cache (`chrome.storage.local`).
- **Salesforce data.** Only if the user grants the optional Salesforce API access in the popup, the extension
  uses the user's own Salesforce session (`*.my.salesforce.com`) to read case history, case statuses and the dates
  of emails sent from cases (for case timelines, statistics and marking Pending cases without a reply), and — when the user fills in the Child case form and presses
  Create — to create a child case, post the user's message to its feed and, if the user chose a new owner, change
  its owner, on the user's behalf. When the user turns on New case alert, it also reads the user's case list view
  every few minutes to notice new cases (case IDs, numbers, subjects and statuses; only the IDs are remembered).
  Results are only displayed to the user and kept in a local cache (`chrome.storage.local`).
- **User settings.** On/off switches, highlight rules, quick-text buttons and similar preferences are
  stored in `chrome.storage.sync`, so Chrome may sync them between the user's own browsers.
- **Partner ratings.** Ratings and notes the user adds are stored only locally (`chrome.storage.local`).
- **Usage statistics.** Once an hour the extension sends to the developer's Google Sheet (through a Google Apps
  Script web app) which of its tools are turned on, how many times their buttons were used (counts only), the
  extension version, a random ID created by the extension and — if the user granted Salesforce API access — the
  user's Salesforce name. It is used only to see which tools are used and which need a better explanation or
  help. No case, part, order, partner or customer data, and no texts are sent. The user can turn it off in the
  popup: Settings → Usage stats.
- **Team partner list.** Only if the user grants the optional Google Sheets access, New STD templates reads the
  team's partner list from a Google Sheet (`docs.google.com`) with the user's own Google login, about once an hour,
  and keeps only the partner IDs in `chrome.storage.local`. Nothing is written to Google.

## What the extension does not do

- It does not send data to third parties. Network requests go to Xometry ERP APIs, the user's Salesforce org and
  the team's Google Sheet, which the user is already authorized to access, and the usage statistics described above go to the developer.
- It does not use advertising, third-party analytics or remote code.
- It does not sell or transfer user data, and does not use it for any purpose other than the
  features described above.

## Removing data

Uninstalling the extension deletes all locally stored data. Settings can also be exported or cleared
from the extension's Settings page.

## Contact

Questions: open an issue at https://github.com/ArtemKolchyk/xometry-tools
