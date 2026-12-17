---
name: Extainium
colors:
  accent: "light #0b57d0-like oklch(0.5 0.19 259) / dark oklch(0.8 0.1 255)"
  neutrals: "cool blue-grey, hue 250-258, chroma 0.003-0.02"
  status: "ok green 150, warn amber 65-80, err red 25-27; update = accent"
typography:
  family: "system-ui (Roboto on Android); no web font"
  scale: "13 / 14 / 16 / 18 / 22 px (--fs-xs..--fs-xl); weights 400 / 600 / 700 (h1 only)"
radius: "8 small (icon badge, kind tag) / 12 controls / 16 cards and sheet / full for chips"
---

# Extainium UI

Self-picked direction (brief: "If a look decision is genuinely undecided, pick one and say so").
Tokens live in `src/style.css` :root; the popup shares them.

## Color
One accent: the blue the badge already uses (#0b57d0, set in lib/manager.js), so the page and the toolbar badge match. Not violet. Light/dark follow prefers-color-scheme through light-dark().
Theme setting (Files & settings > Theme: System / Light / Dark): data-theme on <html> sets color-scheme before the first paint; with System the options page uses its own scheme and records it, and the popup uses that recorded scheme (Titanium's popup reports light while its tabs are dark). Status chips are tinted surfaces with a dot and a word: Up to date (green), Update available (accent), Not installed (neutral), Ambiguous asset / No asset / Version unknown / Not offered (amber; a store record the server offers no build of, with "the store flags it as malware" when the answer says so), Not applied yet (neutral; an install handed to the browser after its prompt that the browser has not confirmed: Chromium may apply it when the extension restarts, or the prompt was cancelled), Error (red, when the last check failed).

## Type
16px base, 14px meta, 18px card titles, 22px app name. Tabular figures for versions, dates, counts. Inputs 16px (no zoom on focus).

## Layout
Phone: single column, max 720px (desktop: see Build decisions), fluid padding clamp(12px, 4vw, 24px). Sticky header: name, update count, Check all, and two tabs: Extensions (add field, last check line, cards) and Files & settings (Install from file, GitHub token + rate info, Backup with the key warning). 44px minimum controls.

## Build decisions
- Tree: header(tabs) > panelList(addForm, addPreview, checkInfo, listFilters, list of card sections, empty) | panelTools(groups); dialog#pickerSection (bottom sheet <720px, centered ≥720px); header status strip (#message / #messageAlert).
- Add preview: Add looks the input up (lib previewAdd, read-only, the same server reading as the first check) and shows a card under the field: the card head (avatar or extension icon, title, source badge with the repo link or the extension ID, status chip for store items), Installed / Latest tiles (GitHub: one "Latest release" tile with date and notes link), for a GitHub repo a "Release file to follow" select of the release's .crx/.zip files (first one preselected; none: a hint, and the asset sheet opens after adding, as before), then Add to Extainium (filled) and Cancel. Nothing is tracked before Add to Extainium; it calls addRepo with the chosen file, so the template is set in the same operation, then the new card is shown and focused. Missing hosts (the submit asks for them first; declined, or a redirect to a new host): a notice naming the hosts and Allow access (filled), which requests in its click and looks up again. Input that is already tracked clears the field, resets the list filter and focuses that card, with "This is tracked already. Its card is shown below." under the field. Editing the field drops the preview; errors show in the Add status line.
- Extensions list: sections in action-first order with an h2 and a muted count: Updates (update, not applied yet), New (not installed; asset to choose before the first install), Needs attention (identity change, not offered, version unknown, asset to choose again for an installed extension, failed check of an otherwise current entry), Up to date. A failed check keeps an entry in Updates or New. Filter chips (radius full, aria-pressed; the pressed chip filled with the accent) above the list: All and the non-empty sections with counts; the choice persists across renders, falls back to All when its section empties, and showCard resets it to All.
- Card: avatar 48 (github.com/<owner>.png) with the installed extension's icon (management icons) as a 24px corner badge; title (extension name or repo), owner/repo link, status chip; Installed / Latest tiles (release date, notes link); inline candidates for ambiguous; inline errors; one primary action (Install/Update filled, Reinstall tonal, Choose asset when no pattern); "More" disclosure with Choose asset, Check, pattern, pre-releases, specific release, facts, Remove.
- Not applied yet (every install handed to the browser and not confirmed after its prompt; Extainium cannot tell an accepted update that Chromium delays from a cancelled prompt or a failed install, so it never guesses from the downloaded file): the card's neutral status line says "Chromium has not applied <v> yet. If you clicked Add, it applies when <name> restarts, at the latest after a browser restart. If you cancelled, install again.", and the install button stays, tonal, labelled Install again. Only the browser's install event or a changed version resolves it; a browser restart without it offers the update again. Install from file shows the same line, and "added" only on that evidence. Extainium never turns an extension off or on to apply an update.
- States: empty (dashed box with next step), checking (spinner in Check all + header progress line), busy card (top progress line + step text), card error / check error (red tinted box on the card). Messages sit in the flow, never over a control: an inline status line under the control that raised them, card errors on the card, and a status strip inside the sticky header (pushes content) for Check all and Remove results; each stays until the next action in that place or Dismiss.
- Motion: press scale 0.97 / 120 ms; sheet 240 ms ease-out; all reduced under prefers-reduced-motion.
- Sources: one add field takes owner/repo, GitHub links, Chrome Web Store links and 32-letter IDs. Every card shows a source badge (kind-tag shape, radius 8, surface-2: "GitHub", "Chrome Web Store" or the update host) before its link (owner/repo, "Store page", "Update feed"). Store and self-hosted cards use the extension icon as the 48px image, show Latest as version + size, and have no asset, template, pre-release or release controls; More holds Check, facts (source, ID, update URL, checked) and Remove. A record that still needs host access shows a notice with "Allow access"; Allow access, Check and Install call chrome.permissions.request inside the click before the lib.
- Installed tab (between Extensions and Files & settings): rows grouped by kind in this order: Chrome Web Store, Updated from their own server, No update source, Tracked by Extainium, Provided by the browser; heading with a muted count, a hint only where it adds a fact (desktop: the browser does not update them). Row: 32px icon (radius 8), name, version · source, one action on the right: Track (tonal), Link repo (opens an inline owner/repo form; then the asset sheet), a "Tracked ›" link that opens the card, or none. Results and errors sit under the row.
- Desktop flag banner: a notice-surface block at the top of main, shown once when environment().installNeedsFlag and view.installBlocked; Copy flag address and Dismiss (remembered in localStorage).
- Desktop ≥1024px: frame 1200px; the cards of each section and the installed groups in two CSS columns (column order, no row gaps); add field, preview, banner and Files & settings stay 720px; tabs sized to their labels.
- Open for the build: none.

## Popup and icon

- Popup: brand row, a status circle with the headline (update count / N updates not applied yet (neutral circle) / All up to date / No tracked extensions), a last-check line, one card listing the repos with updates (48px avatar, installed → latest), an inline error box, then Check now and Open Extainium.
- Icon: an accent-blue block with one connector knob and a white up arrow. Source `src/icons/icon.svg`; the PNGs are made with `rsvg-convert -w N -h N src/icons/icon.svg -o src/icons/icon-N.png` for N = 16, 32, 48, 128.
