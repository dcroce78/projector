# Features

One line per feature. Keep this list working; add to it when you add something (see AGENTS.md).

## Everywhere
- Tabs: Overview, Cash flow, Invest, Activity (transactions), Debt; phone layout with a sticky two-row header
- Connect banks through your own Plaid account (Production); Reconnect a broken login; disconnect
- Refresh pulls new data on demand only (at most once a minute) with per-bank progress
- Privacy mode hides amounts, account names, last-4 digits and addresses
- Optional password (`APP_PASSWORD`); bank tokens encrypted on disk
- CSV export of transactions and accounts
- Color themes from the palette button in the top bar: Classic, Dark, Forest, Plum, Graphite (remembered per browser)

## Overview
- Net worth with history chart (show/hide, 1M–All ranges), assets and debts totals
- Assets and Debts columns grouped by type, sorted by balance; hide/unhide accounts; view hidden accounts
- Hand-entered assets and debts: homes, cars, metals, crypto, collectibles, other, loans; rename and update values
- "What you own" bar by kind (biggest first) with one line of shares under it (amounts on hover; kinds under 1% only in the bar), plus home equity after mortgages
- Coming up: next 7 days of expected bills and income
- Debt plan card: the debt to focus on now (balance, APR, payoff month) and the debt-free-except-mortgages date; when a debt is missing its rate or payment, "Set rate" / "Set payment" buttons right in the card
- Sidebar: last 48 hours (category pills), credit card usage (limits, APR, due dates, editable limit) (loans are in the Debts column, the Debt tab and each loan's page)
- Account, item and holding detail pages with balance history; loan payoff estimate and pay-more scenarios
- Credit card detail page: set or change the minimum payment (yours overrides the bank's; used by the Debt plan)
- Detail pages add a section for each kind of account (the shared page stays the same for all):
  - Cash: money in, out and net over 30 days, 90-day average balance, yearly inflation cost
  - Credit card: payoff at the minimum, minimum + $100, or within a year, plus a statement-balance tip
  - Investment account: gain or loss, cash waiting to invest, a by-type donut and its own holdings table
  - Home: purchase price and date, starting mortgage, rate and term, plus a linked mortgage account, giving appreciation, down payment, equity, the schedule, interest so far, payoff date and an equity chart
  - Link loans to a home or vehicle from either page, any number per property (a loan belongs to one property; picking one that's elsewhere asks before moving it). No loan linked counts as paid off. Both pages show each loan, the total owed, equity, combined loan-to-value, and principal and interest paid so far. A connected loan's own terms fill in whatever you left blank
  - Home and vehicle pages list their loans in one place (balance, Unlink, total, then Add a loan); vehicles show mileage at the top; everything about a thing you own is edited at the top of its page (value, rename, delete, loan type); blank mortgage boxes use the lender's numbers
  - Home and vehicle summary: equity headline with a yours/owed bar, then Purchase (price, down payment you can type or price minus the mortgage, gain) and Mortgage (payment, principal and interest paid, payoff and schedule) as simple rows
  - Mortgage paid-down chart on a home (from the loan's start to today's real balance); link badges on the Overview mark loans and the homes or vehicles they're linked to
  - Home mortgage uses what you typed first (price minus down payment = starting loan; purchase date = start), then the lender: real payments set "at your pace" and the payoff date, extra paid each month, bill with escrow, interest paid this year
  - Home loan chart: the plan when the loan started vs. your path (estimated before today) and the rest at today's pace, with how far ahead or behind you are
  - Vehicle and other things you own: purchase price and date (and a linked loan for vehicles) giving the gain or loss and equity

## Cash flow
- Two-month bill calendar (today highlighted, past days muted), click a day for details
- Recurring income and bills found from history; add your own, remove ones that aren't recurring; sortable
- Spending by month (click a month) and where it went by category (click a category)

## Invest
- Switch between "Investment accounts" and "Everything you own"; and between "By type" and "By account" (one donut, biggest first)
- Totals: value, gain or loss, holdings and accounts (or investments and share invested for everything you own)
- By type: stocks, bonds, cash, crypto, metals (ETFs counted by what they hold); everything you own adds real estate, vehicles, collectibles
- Holdings table, sortable, with filter pills (each type, single stocks, ETFs & funds) and a Type you can change per ticker; ticker pages with a TradingView chart

## Activity
- Transactions by month with search; change a merchant's category (applies to every transaction from it)

## Debt
- Avalanche and snowball plans vs minimums only, debt-free date, total-debt chart, payoff timeline
- Set your own rate or minimum per debt
- What-if panel: extra per month, one-time payment, include or leave out debts
