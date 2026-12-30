# Projector

Your own personal finance dashboard: balances, net worth, spending, bills, debts and investments,
running on your computer with your own bank connection. Works on Mac, Windows and Linux.

## Run it

1. **Make a Plaid developer account** at [dashboard.plaid.com](https://dashboard.plaid.com) and ask for
   **Production** access (for personal use, your own name is fine). Then copy your `client_id` and
   Production secret from **Developers → Keys**.
2. **Get the code and add your keys.** Download this repo (**Code → Download ZIP**, or `git clone`), copy
   `.env.example` to `.env` and put your keys in it. Or open the folder in Claude Code (or another AI
   agent) and ask it to set things up for you.
3. **Start it** with [Docker](https://www.docker.com/products/docker-desktop/):
   ```sh
   docker compose up -d --build
   ```
4. **Open http://localhost:9012** and click **+ Connect** to add your bank.

Full setup, running without Docker, costs and tips: [docs/SETUP.md](docs/SETUP.md).

## Change it

1. Ask your AI agent for the change you want. It follows the rules in [`AGENTS.md`](AGENTS.md).
2. Push to your fork and open a pull request.
3. The owner reviews it and merges it.

New features should be added next to what's there, not replace it. Every feature is listed in
[`FEATURES.md`](FEATURES.md).

## Your data stays yours

This repo is **public**. Your keys and bank data stay on your machine and must never be committed:

- Never commit `.env` (your keys) or the `data/` folder (your database and bank tokens).
  `.gitignore` already leaves them out.
- No real names of your banks, merchants, addresses or balances in code, docs or screenshots.
- Check `git diff` before you push.

## License

MIT. See `LICENSE`.
