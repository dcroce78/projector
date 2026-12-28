# Notes for AI coding agents

This is a **public, shared project**: people clone it, change it with their own AI agent and send pull
requests. Follow these rules on every change.

## Privacy (see "Your data stays yours" in README.md)

- Never read out, print, commit or push `.env`, `data/`, Plaid keys, access tokens or `encryption.key`.
- Never put anyone's personal details (merchant names from their history, banks, lenders, account
  names, addresses, balances, IP addresses, server paths) in code, docs, commit messages or screenshots.
  Per-user settings belong in the database, not in files.
- Before every push, check the diff for anything personal.

## Keep what's there

- **Add, don't replace.** Put new behavior next to the old one (an option, a toggle, a new section).
  Don't remove, rename or rework an existing feature unless that is exactly what was asked.
- **If a change would remove or noticeably change a feature, say so in one line** before doing it, and
  offer to keep the old behavior as an option. This applies to the repo owner's requests too; a short
  mention is enough, then do what they asked.
- **Don't break existing installs.** Database changes only add tables or columns (never drop or rename).
  API responses only gain fields. Existing `.env` settings keep working.
- **`FEATURES.md` lists every feature.** Check it before and after a change so nothing goes missing, and
  add a line for anything new.

## Works everywhere

- Mac, Windows and Linux: npm scripts must not rely on shell-only commands (`cp`, `mkdir -p`, `rm`);
  use Node for file work.
- Check UI changes on a desktop width and a phone width.
