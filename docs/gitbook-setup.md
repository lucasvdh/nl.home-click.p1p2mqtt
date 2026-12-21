# GitBook setup (handoff)

A checklist for Claude Desktop (with a browser) or a person to publish an app's user docs on GitBook, the same way as the other Homey apps (RDW, NS, Omnik, Philips TV, Home Connect, App Insights for Developers). GitBook has no API or MCP for Git Sync, so this is done in the GitBook UI.

Replace `{{slug}}` with the app's GitBook slug (e.g. `homey-home-connect`), `{{App}}` with its display name and `{{repo}}` with `lucasvdh/codes.lucasvdh.<name>`.

## Before you start

- [ ] `docs/en` and `docs/nl` (each with `README.md`, `SUMMARY.md` and `.gitbook/assets/`) are merged to `main`. Git Sync reads `main`; syncing before the merge imports empty folders.
- [ ] Lucas is logged in to GitBook and GitHub in the browser. Claude doesn't type passwords or solve captchas.

## Target

| Item | Value |
| --- | --- |
| Site URL | `https://{{slug}}.gitbook.io` |
| English | `/en`, content from `docs/en` |
| Dutch | `/nl`, content from `docs/nl` |
| Repository | `{{repo}}`, branch `main` |
| Logo and icon | `docs/en/.gitbook/assets/<app id>.png` |
| Links that depend on it | `.homeycompose/app.json` (`homepage` = `/en/`, `support` = `/en/overview/faq`), and any docs link in `locales/*.json` or settings pages |

## Steps

1. **Copy the existing pattern first.** Open an existing site in GitBook (e.g. `homey-omnik.gitbook.io`) and note:
   - how the site is built: one site with an English and a Dutch variant, or two spaces;
   - the space names (e.g. "Homey Omnik (EN)" / "(NL)") and the variant slugs (`en`, `nl`);
   - the Git Sync settings of each space: repository, branch, project directory, and the sync direction that is set now;
   - the site's theme, logo, icon and visibility.

   Use exactly that pattern below. Where this checklist and the existing site differ, follow the site and tell Lucas.
2. **Create the spaces**, named the same way: "Homey {{App}} (EN)" and "Homey {{App}} (NL)".
3. **Connect Git Sync** on each space:
   - Provider GitHub, repository `{{repo}}`, branch `main`.
   - Project directory `docs/en` for EN and `docs/nl` for NL.
   - First sync **from GitHub to GitBook**. Never the other way on the first sync; that would overwrite the repo with an empty space.
   - If the repository is not in the list, the GitBook GitHub app needs access to it. **Ask Lucas before** changing the app's repository access on GitHub.
4. **Create the site** (or add the variants to it) with the slug `{{slug}}`: EN as the default variant at `/en`, NL at `/nl`. Set the logo and icon from the asset above, and the same theme as the existing sites.
5. **Publish.** **Ask Lucas before** making the site public.

## Check

- [ ] `https://{{slug}}.gitbook.io/en` and `/nl` load, with the table of contents from `SUMMARY.md`.
- [ ] `https://{{slug}}.gitbook.io/en/overview/faq` loads (the manifest's `support` link).
- [ ] Docs links in the app settings open the right language.
- [ ] A small test edit pushed to `docs/en/README.md` on `main` shows up on the site.
- [ ] A missing page returns a real 404 (`curl -o /dev/null -w '%{http_code}'`), so a 200 on the pages above means they exist.

If a URL differs from the table above (for example a different slug), update `.homeycompose/app.json` and the links in `locales/*.json`.
