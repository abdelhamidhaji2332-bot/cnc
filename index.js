const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth } = require('whatsapp-web.js');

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

if (process.env.PUPPETEER_EXECUTABLE_PATH) {
  puppeteerOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
}

const client = new Client({
  authStrategy: new LocalAuth({
    dataPath: path.join(__dirname, '.wwebjs_auth'),
  }),
  puppeteer: puppeteerOptions,
});

client.on('qr', (qr) => {
  console.log('\nScan this QR code with WhatsApp (Linked Devices -> Link a Device):\n');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => {
  console.log('WhatsApp session authenticated and saved locally.');
});

client.on('auth_failure', (message) => {
  console.error('Authentication failed:', message);
});

client.on('ready', () => {
  console.log('CNC & CNAEM Countdown Bot is online and listening for commands.');
});

client.on('disconnected', (reason) => {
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

// Graceful shutdown
async function shutdown(signal) {
  console.log(`\nReceived ${signal}. Closing WhatsApp client...`);
  try {
    await client.destroy();
  } catch (err) {
    console.error('Error during shutdown:', err);
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

console.log('Starting CNC & CNAEM WhatsApp Countdown Bot...');
client.initialize();
