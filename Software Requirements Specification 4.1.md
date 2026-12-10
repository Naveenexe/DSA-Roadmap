# Software Requirements Specification 4.1
**Chainline: System Design module.** Adds to SRS 1.0, 2.0 and 3.0. This is the only document for version 4.

## 0. Before starting
The owner supplies this file and `system-design-all-modules.zip`. The zip is unzipped into the repo root, giving `public/data/system-design/index.json` and `modules/` with 51 files. If they are missing, stop and ask; do not create replacement content.

## 1. Rules for Antigravity
1. Do **one milestone at a time**. After each, run the checks, report the changed files and wait for the owner's approval.
2. This version only adds. Do not change DSA data, progress, reviews, timer, notes, companies, stats, settings, Supabase files or the mobile bottom bar.
3. The only existing files you may edit are `src/App.jsx` (routes), `src/pages/Dashboard.jsx` (one card), `src/config/features.js` (one flag), `package.json` and `package-lock.json`.
4. Work on branch `v4`. Tag the current deployed version first.
5. Everything sits behind the flag `systemDesign`. When it is off, the app behaves as before.
6. No database changes.
7. If something here conflicts with the code or is unclear, stop and ask.

## 2. What to build
- A **System Design card on Home**, showing how many modules are marked read out of the ready modules. It is the only entry point. Navbar and bottom bar stay unchanged.
- Routes `/system-design` and `/system-design/:slug`.
- Desktop: topic list on the left, grouped by stage; the note in the middle, scrollable. Phone: the list opens from a "Topics" button.
- Module titles and order come from `public/data/system-design/index.json`. No titles or counts typed into code.
- `coming-soon` modules are listed, greyed and not clickable.
- Previous and Next buttons follow index order.
- Mark as read (can be undone), Quick Check with tap-to-reveal answers, and a personal note box that auto-saves.
- Read marks and notes use `localStorage`, separately per username or guest (`chainline_sd_read_<user>`, `chainline_sd_notes_<user>`). They do not sync across devices and are not in the Settings backup.

## 3. Technical design
- New code only in `src/pages/SystemDesign.jsx`, `src/components/system-design/` and `src/system-design.css`.
- Content: `public/data/system-design/modules/<slug>.md`.
- Libraries: `react-markdown`, `remark-gfm`, `mermaid`. Load them lazily so the DSA pages do not get heavier.
- **Diagrams:** every `mermaid` block is rendered as an SVG picture. The reader must never see Mermaid code. While loading show a placeholder; on failure show "Diagram unavailable" and log the error.
- Diagrams follow the Light, Evening and Dark themes, fit the screen width, and open enlarged when tapped.
- An unknown slug redirects to `/system-design`.

## 4. Module format
Headings, in this order: What and why, How it works, Spring Boot connection, Real-world example, Trade-offs, Confusion trap, Interview tip, Quick check. No page title in the file. Under Quick check, each `###` line is a question and the text below it is its answer. The Stage 1 files are the reference.

## 5. Content is already written
All 51 modules and `index.json` are supplied in `public/data/system-design/`, all marked `ready`. Do not rewrite, shorten or regenerate them. If one has a rendering or formatting error, report it and make only the smallest fix after approval. Do not generate images; the diagrams are the Mermaid blocks.

### Rules for any later content change (only when the owner asks)
- Teach a developer who knows Java, Spring Boot, JPA and MySQL. Start from the problem and define every term.
- Keep the headings in section 4, at least one Mermaid diagram per module, and quote node labels containing punctuation.
- Always give advantages, disadvantages and, where useful, an alternative.
- Do not invent facts about how companies work. Use publicly documented behaviour or call the design illustrative.
- Label example numbers as assumptions and write in your own words.
- Case studies put requirements, estimates, API, data model, deep dive and an architecture diagram under "How it works".
- Diagrams are Mermaid, not AI-generated images.

## 6. Milestones
| # | Work | Done when |
| --- | --- | --- |
| 1 | Flag, routes, Home card, topic list from index.json | 51 modules show in 6 stages; flag off hides everything; DSA pages work |
| 2 | Reader: Markdown, diagrams, themes, phone layout, and `scripts/check-system-design.mjs` | Script passes for all 51; diagrams show as pictures in all three themes; no sideways page scroll at 390 px |
| 3 | Mark as read, Quick check, notes, previous and next | State survives refresh and is separate for guest and signed-in user |
| 4 | Visual review of Stages 1 and 2 (22 modules) | Every diagram is readable on desktop and phone |
| 5 | Visual review of Stages 3 and 4 (11 modules) | Same |
| 6 | Visual review of Stages 5 and 6 (18 modules), update README | Same, and the final checks pass |

The check script fails if a module has no file, a heading is missing or a Mermaid block does not parse.

## 7. Final checks
- `npm run build` succeeds.
- Earlier SRS acceptance checks still pass.
- Home, Roadmap, Question, Today, Notes, Companies, Stats and Settings behave as before.
- Every `ready` module opens by direct link on the Vercel preview, with all diagrams visible.
- Merge to main only after the owner approves.
