const fs = require('fs');
const http = require('http');
const path = require('path');
const qrcode = require('qrcode-terminal');

if (
  process.env.PUPPETEER_EXECUTABLE_PATH &&
  !fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)
) {
  console.warn(
    `Ignoring invalid PUPPETEER_EXECUTABLE_PATH="${process.env.PUPPETEER_EXECUTABLE_PATH}" (not found); falling back to bundled Chromium.`
  );
  delete process.env.PUPPETEER_EXECUTABLE_PATH;
}

const { Client, LocalAuth } = require('whatsapp-web.js');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

// ============================================================================
// CONFIGURATION
// ============================================================================

const DATES_FILE = path.join(__dirname, 'dates.json');
const MOROCCO_OFFSET = '+01:00';
const COOLDOWN_MS = 5000; // 5-second per-chat cooldown for public commands

// Optional: Add specific WhatsApp group IDs (e.g. '120363012345678901@g.us')
// obtained via the !groupid command. Leave empty [] to respond in all groups.
const ALLOWED_GROUPS = [];

// Allow the bot owner (msg.fromMe) to test commands in personal/DM chats too.
const ALLOW_OWNER_DM = true;

// Per-chat cooldown tracker: Map<chatId, lastReplyTimestampMs>
const chatCooldowns = new Map();

// ============================================================================
// DATE & COUNTDOWN HELPERS (MOROCCO TIME +01:00)
// ============================================================================

function loadDates() {
  const raw = fs.readFileSync(DATES_FILE, 'utf8');
  return JSON.parse(raw);
}

function saveDates(dates) {
  const tempFile = `${DATES_FILE}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(dates, null, 2)}\n`, 'utf8');
  fs.renameSync(tempFile, DATES_FILE);
}

function isValidCalendarDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [year, month, day] = dateStr.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function getTargetTimestampMs(entry) {
  const time = entry.time || '08:00:00';
  const offset = entry.offset || MOROCCO_OFFSET;
  return Date.parse(`${entry.date}T${time}${offset}`);
}

function formatMoroccoNow(nowMs = Date.now()) {
  // Shift epoch by +1 hour and read UTC fields so output is always exact UTC+01:00
  const moroccoDate = new Date(nowMs + 60 * 60 * 1000);
  const year = moroccoDate.getUTCFullYear();
  const month = String(moroccoDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(moroccoDate.getUTCDate()).padStart(2, '0');
  const hours = String(moroccoDate.getUTCHours()).padStart(2, '0');
  const minutes = String(moroccoDate.getUTCMinutes()).padStart(2, '0');
  const seconds = String(moroccoDate.getUTCSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} (UTC+1)`;
}

function computeCountdown(entry, nowMs = Date.now()) {
  const targetMs = getTargetTimestampMs(entry);
  const diffMs = targetMs - nowMs;

  if (diffMs <= 0) {
    return {
      isPast: true,
      totalDays: 0,
      weeks: 0,
      remainingDays: 0,
      hours: 0,
      minutes: 0,
      seconds: 0,
    };
  }

  const totalSeconds = Math.floor(diffMs / 1000);
  const totalDays = Math.floor(totalSeconds / 86400);
  const weeks = Math.floor(totalDays / 7);
  const remainingDays = totalDays % 7;
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return {
    isPast: false,
    totalDays,
    weeks,
    remainingDays,
    hours,
    minutes,
    seconds,
  };
}

function formatSingleCountdown(entry, nowMs = Date.now()) {
  const c = computeCountdown(entry, nowMs);
  const targetDisplay = `${entry.date} at ${(entry.time || '08:00:00').slice(0, 5)} (Morocco UTC+1)`;

  if (c.isPast) {
    return [
      `*${entry.label}* — ${entry.fullName}`,
      `Target: ${targetDisplay}`,
      `Status: The exam date has arrived or passed. Good luck!`,
    ].join('\n');
  }

  return [
    `*${entry.label}* — ${entry.fullName}`,
    `Target: ${targetDisplay}`,
    `Remaining: *${c.totalDays}d ${c.hours}h ${c.minutes}m ${c.seconds}s*`,
    `Breakdown: ${c.weeks} week${c.weeks === 1 ? '' : 's'} and ${c.remainingDays} day${c.remainingDays === 1 ? '' : 's'}`,
  ].join('\n');
}

function formatHelpMessage() {
  return [
    '*CNC & CNAEM Countdown Bot*',
    '',
    '*Public Commands:*',
    '• `!cnc` — Time remaining until CNC',
    '• `!cnaem` — Time remaining until CNAEM',
    '• `!concours` or `!timer` — Both countdowns together',
    '• `!help` — Show this command list',
    '',
    '*Admin Commands (Owner only):*',
    '• `!setdate cnc YYYY-MM-DD` — Update CNC date',
    '• `!setdate cnaem YYYY-MM-DD` — Update CNAEM date',
    '• `!groupid` — Print the current chat ID (`@g.us`)',
  ].join('\n');
}

// ============================================================================
// WHATSAPP CLIENT INITIALIZATION
// ============================================================================

const puppeteerOptions = {
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
  ],
};

if (
  process.env.PUPPETEER_EXECUTABLE_PATH &&
  fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)
) {
  puppeteerOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
}

const client = new Client({
  authStrategy: new LocalAuth({
    dataPath: path.join(__dirname, '.wwebjs_auth'),
  }),
  puppeteer: puppeteerOptions,
});

const botState = {
  status: 'initializing',
  qrAscii: null,
  lastError: null,
};

client.on('qr', (qr) => {
  botState.status = 'qr';
  botState.lastError = null;
  qrcode.generate(qr, { small: true }, (ascii) => {
    botState.qrAscii = ascii;
  });
  console.log('\nScan this QR code with WhatsApp (Linked Devices -> Link a Device):\n');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => {
  botState.status = 'authenticated';
  botState.qrAscii = null;
  botState.lastError = null;
  console.log('WhatsApp session authenticated and saved locally.');
});

client.on('auth_failure', (message) => {
  botState.status = 'auth_failure';
  botState.lastError = String(message || 'Authentication failed');
  console.error('Authentication failed:', message);
});

client.on('ready', () => {
  botState.status = 'ready';
  botState.qrAscii = null;
  botState.lastError = null;
  console.log('CNC & CNAEM Countdown Bot is online and listening for commands.');
});

client.on('disconnected', (reason) => {
  botState.status = 'disconnected';
  botState.lastError = String(reason || 'Disconnected');
  console.warn('WhatsApp client disconnected:', reason);
});

// ============================================================================
// MESSAGE HANDLER (message_create handles both msg.fromMe and group members)
// ============================================================================

client.on('message_create', async (msg) => {
  try {
    const rawBody = (msg.body || '').trim();
    if (!rawBody.startsWith('!')) {
      return;
    }

    const parts = rawBody.split(/\s+/);
    const command = parts[0].toLowerCase();

    // Ignore unknown ! prefixes immediately so normal messages/replies never trigger anything
    const knownCommands = new Set([
      '!cnc',
      '!cnaem',
      '!concours',
      '!timer',
      '!help',
      '!setdate',
      '!groupid',
    ]);
    if (!knownCommands.has(command)) {
      return;
    }

    // Identify conversation ID cleanly for both outgoing (fromMe) and incoming messages
    const chatId = msg.fromMe ? msg.to : msg.from;
    if (!chatId) {
      return;
    }

    const isGroup = chatId.endsWith('@g.us');

    // Admin commands (owner only: msg.fromMe required)
    if (command === '!groupid') {
      if (!msg.fromMe) {
        return;
      }
      const label = isGroup ? 'Group ID' : 'Chat ID';
      await msg.reply(`*${label}:* \`${chatId}\``);
      return;
    }

    if (command === '!setdate') {
      if (!msg.fromMe) {
        return;
      }

      const targetKey = (parts[1] || '').toLowerCase();
      const newDate = parts[2] || '';

      if ((targetKey !== 'cnc' && targetKey !== 'cnaem') || !isValidCalendarDate(newDate)) {
        await msg.reply(
          [
            '*Invalid syntax.*',
            'Usage:',
            '• `!setdate cnc YYYY-MM-DD`',
            '• `!setdate cnaem YYYY-MM-DD`',
          ].join('\n')
        );
        return;
      }

      const dates = loadDates();
      dates[targetKey].date = newDate;
      saveDates(dates);

      const nowMs = Date.now();
      await msg.reply(
        [
          `*Updated ${dates[targetKey].label} date to ${newDate} (Morocco UTC+1).*`,
          '',
          formatSingleCountdown(dates[targetKey], nowMs),
        ].join('\n')
      );
      return;
    }

    // Public command scope check:
    // - Always allow in groups (filtered by ALLOWED_GROUPS if non-empty)
    // - Allow owner to test in personal DM if ALLOW_OWNER_DM is true
    if (isGroup) {
      if (ALLOWED_GROUPS.length > 0 && !ALLOWED_GROUPS.includes(chatId)) {
        return;
      }
    } else if (!(msg.fromMe && ALLOW_OWNER_DM)) {
      return;
    }

    // Per-chat cooldown (5 seconds) to prevent group spam
    const nowMs = Date.now();
    const lastUsed = chatCooldowns.get(chatId) || 0;
    if (nowMs - lastUsed < COOLDOWN_MS) {
      return;
    }
    chatCooldowns.set(chatId, nowMs);

    const dates = loadDates();

    if (command === '!cnc') {
      await msg.reply(
        `${formatSingleCountdown(dates.cnc, nowMs)}\n\n_Morocco Time: ${formatMoroccoNow(nowMs)}_`
      );
      return;
    }

    if (command === '!cnaem') {
      await msg.reply(
        `${formatSingleCountdown(dates.cnaem, nowMs)}\n\n_Morocco Time: ${formatMoroccoNow(nowMs)}_`
      );
      return;
    }

    if (command === '!concours' || command === '!timer') {
      const response = [
        formatSingleCountdown(dates.cnc, nowMs),
        '',
        '---',
        '',
        formatSingleCountdown(dates.cnaem, nowMs),
        '',
        `_Morocco Time: ${formatMoroccoNow(nowMs)}_`,
      ].join('\n');
      await msg.reply(response);
      return;
    }

    if (command === '!help') {
      await msg.reply(formatHelpMessage());
    }
  } catch (err) {
    console.error('Error handling message_create:', err);
  }
});

// ============================================================================
// HTTP STATUS & QR PREVIEW SERVER (PORT 3000)
// ============================================================================

function getStatusPayload() {
  const nowMs = Date.now();
  const dates = loadDates();
  return {
    status: botState.status,
    lastError: botState.lastError,
    qrAscii: botState.qrAscii,
    moroccoNow: formatMoroccoNow(nowMs),
    dates: {
      cnc: {
        ...dates.cnc,
        countdown: computeCountdown(dates.cnc, nowMs),
      },
      cnaem: {
        ...dates.cnaem,
        countdown: computeCountdown(dates.cnaem, nowMs),
      },
    },
  };
}

const STATUS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CNC &amp; CNAEM WhatsApp Countdown Bot</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; color: #111; line-height: 1.5; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    .meta { color: #555; font-size: 0.95rem; margin-bottom: 1.5rem; }
    .card { border: 1px solid #ddd; border-radius: 6px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
    .card h2 { margin: 0 0 0.25rem 0; font-size: 1.15rem; }
    .timer { font-size: 1.35rem; font-weight: 600; margin: 0.35rem 0; }
    pre { background: #111; color: #fff; padding: 1rem; border-radius: 6px; overflow-x: auto; font-size: 10px; line-height: 1; display: inline-block; }
    code { background: #f3f3f3; padding: 0.1rem 0.35rem; border-radius: 4px; }
    ul { padding-left: 1.25rem; margin: 0.5rem 0 0 0; }
  </style>
</head>
<body>
  <h1>CNC &amp; CNAEM WhatsApp Countdown Bot</h1>
  <div class="meta">Morocco Time: <strong id="morocco-now">Loading...</strong> &middot; Bot Status: <strong id="bot-status">initializing</strong></div>
  <div id="error-box" class="card" style="display:none; border-color:#c00; color:#900;"></div>
  <div id="qr-box" class="card" style="display:none;">
    <h2>Link WhatsApp Device</h2>
    <p>Open WhatsApp on your phone &rarr; <strong>Settings &rarr; Linked Devices &rarr; Link a Device</strong> and scan:</p>
    <pre id="qr-ascii"></pre>
  </div>
  <div class="card">
    <h2 id="cnc-title">CNC</h2>
    <div id="cnc-target" class="meta" style="margin-bottom:0.25rem;"></div>
    <div id="cnc-timer" class="timer"></div>
    <div id="cnc-breakdown"></div>
  </div>
  <div class="card">
    <h2 id="cnaem-title">CNAEM</h2>
    <div id="cnaem-target" class="meta" style="margin-bottom:0.25rem;"></div>
    <div id="cnaem-timer" class="timer"></div>
    <div id="cnaem-breakdown"></div>
  </div>
  <div class="card">
    <h2>WhatsApp Commands</h2>
    <ul>
      <li><code>!cnc</code> — Time remaining until CNC</li>
      <li><code>!cnaem</code> — Time remaining until CNAEM</li>
      <li><code>!concours</code> or <code>!timer</code> — Both countdowns together</li>
      <li><code>!help</code> — Command list</li>
      <li><code>!setdate cnc YYYY-MM-DD</code> / <code>!setdate cnaem YYYY-MM-DD</code> — Admin update</li>
      <li><code>!groupid</code> — Print current chat ID</li>
    </ul>
  </div>
  <script>
    function renderEntry(prefix, entry) {
      document.getElementById(prefix + '-title').textContent = entry.label + ' — ' + entry.fullName;
      document.getElementById(prefix + '-target').textContent = 'Target: ' + entry.date + ' at ' + (entry.time || '08:00:00').slice(0, 5) + ' (Morocco UTC+1)';
      var c = entry.countdown;
      if (c.isPast) {
        document.getElementById(prefix + '-timer').textContent = 'The exam date has arrived or passed. Good luck!';
        document.getElementById(prefix + '-breakdown').textContent = '';
      } else {
        document.getElementById(prefix + '-timer').textContent = c.totalDays + 'd ' + c.hours + 'h ' + c.minutes + 'm ' + c.seconds + 's';
        document.getElementById(prefix + '-breakdown').textContent = c.weeks + ' week' + (c.weeks === 1 ? '' : 's') + ' and ' + c.remainingDays + ' day' + (c.remainingDays === 1 ? '' : 's');
      }
    }
    async function refresh() {
      try {
        var res = await fetch('/api/status');
        if (!res.ok) return;
        var data = await res.json();
        document.getElementById('morocco-now').textContent = data.moroccoNow;
        document.getElementById('bot-status').textContent = data.status;
        var errBox = document.getElementById('error-box');
        if (data.lastError) {
          errBox.style.display = 'block';
          errBox.textContent = 'WhatsApp client notice: ' + data.lastError;
        } else {
          errBox.style.display = 'none';
        }
        var qrBox = document.getElementById('qr-box');
        if (data.qrAscii) {
          qrBox.style.display = 'block';
          document.getElementById('qr-ascii').textContent = data.qrAscii;
        } else {
          qrBox.style.display = 'none';
        }
        renderEntry('cnc', data.dates.cnc);
        renderEntry('cnaem', data.dates.cnaem);
      } catch (e) {}
    }
    refresh();
    setInterval(refresh, 1000);
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: botState.status }));
    return;
  }

  if (urlPath === '/api/status') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getStatusPayload()));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(STATUS_HTML);
});

server.listen(PORT, HOST, () => {
  console.log(`Status server listening on http://${HOST}:${PORT}`);
});

// Graceful shutdown
async function shutdown(signal) {
  console.log(`\nReceived ${signal}. Closing WhatsApp client...`);
  try {
    server.close();
  } catch (err) {
    console.error('Error closing HTTP server:', err);
  }
  try {
    await client.destroy();
  } catch (err) {
    console.error('Error during shutdown:', err);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

function cleanStaleChromeLocks() {
  const sessionDir = path.join(__dirname, '.wwebjs_auth', 'session');
  const lockPath = path.join(sessionDir, 'SingletonLock');
  try {
    const target = fs.readlinkSync(lockPath);
    const match = target.match(/-(\d+)$/);
    if (!match) {
      return;
    }
    const oldPid = Number(match[1]);
    const procStatPath = `/proc/${oldPid}/stat`;
    if (fs.existsSync(procStatPath)) {
      const stat = fs.readFileSync(procStatPath, 'utf8');
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(afterComm[1]);
      const cmdline = fs.readFileSync(`/proc/${oldPid}/cmdline`, 'utf8');
      if (ppid === 1 && cmdline.includes(sessionDir)) {
        try {
          process.kill(oldPid, 'SIGKILL');
        } catch (_) {}
      } else {
        return;
      }
    }
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try {
        fs.unlinkSync(path.join(sessionDir, name));
      } catch (_) {}
    }
  } catch (_) {}
}

console.log('Starting CNC & CNAEM WhatsApp Countdown Bot...');
cleanStaleChromeLocks();
client.initialize().catch((err) => {
  botState.status = 'error';
  botState.lastError = err && err.message ? err.message : String(err);
  console.error('WhatsApp client initialization error:', err);
});
