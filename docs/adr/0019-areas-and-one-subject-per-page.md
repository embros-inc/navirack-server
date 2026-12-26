# 0019. Areas, and one subject per page

- Status: Accepted (no schema change)
- Date: 2026-12-22

## Context

Pages had grown by stacking: the page of a server held its health, firewall, upkeep, databases, e-mail relay, tasks and
terminal on more than 5000 pixels; Security, Settings and the overview of an environment did the same. A setting was
found by scrolling, had no address to share, and the menu could not say where it was.

## Decision

- **One page, one subject.** A page answers one question or changes one thing, and has its own address. A new setting
  goes to the page of its subject, or to a new page; never at the end of the nearest one.
- **Two ways to group pages**, picked on the number of pages:
  - up to four or five pages of one subject: tabs (`SectionTabs`), each with its address (`/integrations/webhooks`);
  - more, or subjects of different kinds: an **area** (`apps/web/src/areas.tsx`). Its menu, in groups, replaces the main
    menu while you are in it, with the way back on top. There are four: a server, an environment, Security, Settings.
- **The address is the only state**: the area, its active entry and the breadcrumb are derived from it. Entries a person
  cannot use (rights, plan, simple view) are left out of the menu, and the quick search offers the same entries.
- On a phone, a button above the page names the current subject and opens the menu of the area.
- **An area is read on two levels** (2026-12-26). With every page in it, the menu of an environment had some twenty-five
  entries and scrolled. The side menu now holds the subjects (ten at most), and the pages of the subject you are in are
  tabs in the header (five at most, « More » when the window is narrow). Two layouts were compared: turning the former
  groups into subjects gave seven tabs under « Files and data » and hid the backups; subjects named after what people
  come to do (files, database, backups, web address…) keep the frequent pages one click away. The latter was kept.
- **The main menu lists subjects, not tools**: hosting, domains and e-mails, customers, infrastructure, access and
  integrations, administration, customisation.
- **Modules** get a page of their own instead of the end of someone else's: slots `client.resale` (tab of a customer) and
  `settings.brand` (page of the settings). The host lists its slots in `host.slots`, so that a module keeps the former
  places on an older panel, and gives modules `SectionTabs`.

## Consequences

- Former addresses keep working: anchors of the Security page (`/security#…`) lead to the new pages.
- `e2e/crawl.mjs` opens every page of every area, on a computer and on a phone, and fails on a horizontal overflow.
