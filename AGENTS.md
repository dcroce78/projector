# Notes for AI coding agents

This repository is **public**. Read "Your data stays yours" in README.md and follow it:

- Never read out, print, commit or push `.env`, `data/`, Plaid keys, access tokens or `encryption.key`.
- Never put the owner's personal details (merchant names from their history, banks, lenders, account
  names, addresses, balances, IP addresses, server paths) in code, docs, commit messages or screenshots.
  Per-user settings belong in the database, not in files.
- Before every push, check the diff for anything personal.
- Keep it working on Mac, Windows and Linux: npm scripts must not rely on shell-only commands
  (`cp`, `mkdir -p`, `rm`); use Node for file work.
