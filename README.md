# CNC & CNAEM WhatsApp Countdown Bot

A Node.js WhatsApp countdown timer bot for **CNC** (Concours National Commun) and **CNAEM** (Concours National d'Accès aux Écoles de Management) in Morocco time (`+01:00`). Runs on your personal WhatsApp account via `whatsapp-web.js` (`LocalAuth`) and responds to both you (`msg.fromMe`) and members in your WhatsApp groups.

## Prerequisites

- **Node.js 18+** installed on your machine or server

## Quick Start

1. Navigate to the bot directory and install dependencies:
   ```bash
   cd bot
   npm install
   ```

2. Start the bot:
   ```bash
   npm start
   ```

3. Scan the terminal QR code once:
   - Open **WhatsApp** on your phone.
   - Go to **Settings -> Linked Devices -> Link a Device**.
   - Scan the QR code printed in your terminal.

Your session is saved locally in `.wwebjs_auth/` via `LocalAuth`, so future restarts reconnect automatically without rescanning.

## Commands

### Public Commands (Anyone in a group + You)
- `!cnc` — Exact remaining time until CNC (days, hours, minutes, seconds, plus weeks and remaining days) in Morocco time (`+01:00`).
- `!cnaem` — Exact remaining time until CNAEM.
- `!concours` or `!timer` — Both CNC and CNAEM timers together.
- `!help` — Lists all available commands.

### Admin Commands (Your WhatsApp number only)
- `!setdate cnc YYYY-MM-DD` — Dynamically updates the CNC exam date and saves it to `dates.json`.
- `!setdate cnaem YYYY-MM-DD` — Dynamically updates the CNAEM exam date and saves it to `dates.json`.
- `!groupid` — Replies with the current chat ID (`@g.us`).

## Optional: Restrict Bot to Specific Groups

1. Send `!groupid` inside each WhatsApp group where you want the bot active.
2. Copy the printed `@g.us` ID into the `ALLOWED_GROUPS` array at the top of `index.js`:
   ```js
   const ALLOWED_GROUPS = [
     '120363012345678901@g.us',
   ];
   ```
3. Restart the bot (`npm start`). Leave `ALLOWED_GROUPS = []` to respond in all groups.

## Spam Protection

Public commands enforce a **5-second per-chat cooldown** (`COOLDOWN_MS = 5000` in `index.js`) so rapid repeated messages in active groups are ignored.
