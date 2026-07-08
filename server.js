/* ============================================================================
 *  DomainFund chat server — Node + Socket.io, hosted on Render.
 *
 *  Keeps chat history in memory (fast, ephemeral) and periodically flushes
 *  unsaved messages to the Google Sheet behind the Apps Script web app, via
 *  its doPost endpoint. On boot, it hydrates memory from the same sheet.
 *
 *  Required environment variables (set these in the Render dashboard):
 *    APPS_SCRIPT_URL   the deployed Apps Script web app /exec URL
 *    CHAT_API_SECRET   the same secret set via Code.gs > setChatSecret()
 *    ALLOWED_ORIGIN    the origin your Apps Script page is served from
 *                       (e.g. https://script.google.com) — use "*" while testing
 * ==========================================================================*/

const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const { randomUUID } = require('crypto');

const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL;
const CHAT_API_SECRET = process.env.CHAT_API_SECRET;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

const MAX_MEMORY_MESSAGES = 200;
const IDLE_FLUSH_MS = 5 * 60 * 1000;      // flush 5 min after the last message
const SAFETY_FLUSH_MS = 5 * 60 * 1000;    // also flush every 5 min regardless of activity

if (!APPS_SCRIPT_URL || !CHAT_API_SECRET) {
  console.warn('Warning: APPS_SCRIPT_URL / CHAT_API_SECRET are not set — chat will run in memory only, nothing will be saved.');
}

const app = express();
app.use(cors({ origin: ALLOWED_ORIGIN }));
app.get('/healthz', (req, res) => res.status(200).send('ok'));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: ALLOWED_ORIGIN } });

/* ------------------------------------------------------------------------ */
/*  In-memory chat state                                                     */
/* ------------------------------------------------------------------------ */
let messages = [];       // { id, name, message, ts }
let syncedCount = 0;     // how many leading messages are already saved to the Sheet
let idleTimer = null;

function pushMessage(name, text) {
  const msg = { id: randomUUID(), name: String(name || 'Anonymous').slice(0, 40), message: String(text || '').slice(0, 500), ts: new Date().toISOString() };
  messages.push(msg);
  if (messages.length > MAX_MEMORY_MESSAGES) {
    const overflow = messages.length - MAX_MEMORY_MESSAGES;
    messages = messages.slice(overflow);
    syncedCount = Math.max(0, syncedCount - overflow);
  }
  return msg;
}

/* ------------------------------------------------------------------------ */
/*  Sync with the Apps Script / Sheet backend                                */
/* ------------------------------------------------------------------------ */
async function loadHistoryFromSheet() {
  if (!APPS_SCRIPT_URL || !CHAT_API_SECRET) return;
  try {
    const url = APPS_SCRIPT_URL + '?action=chatHistory&token=' + encodeURIComponent(CHAT_API_SECRET);
    const res = await fetch(url);
    const data = await res.json();
    if (data.success && Array.isArray(data.messages)) {
      messages = data.messages.slice(-MAX_MEMORY_MESSAGES);
      syncedCount = messages.length; // everything we just loaded is already saved
      console.log('Loaded', messages.length, 'chat messages from the Sheet.');
    }
  } catch (err) {
    console.error('loadHistoryFromSheet failed:', err.message);
  }
}

async function flushToSheet() {
  if (!APPS_SCRIPT_URL || !CHAT_API_SECRET) return;
  const unsynced = messages.slice(syncedCount);
  if (!unsynced.length) return;

  try {
    const res = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ 
        action: "chatFlush", 
        token: CHAT_API_SECRET, 
        messages: unsynced }),
    });
    const data = await res.json();
    if (data.success) {
      syncedCount = messages.length; // only advance the pointer once the save actually succeeded
      console.log('Flushed', unsynced.length, 'chat messages to the Sheet.');
    } else {
      console.error('flushToSheet rejected:', data.error);
    }
  } catch (err) {
    console.error('flushToSheet failed:', err.message); // leave syncedCount as-is, retry next time
  }
}

function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(flushToSheet, IDLE_FLUSH_MS);
}

/* ------------------------------------------------------------------------ */
/*  Socket.io wiring                                                         */
/* ------------------------------------------------------------------------ */
io.on('connection', (socket) => {
  socket.emit('chat:history', messages);

  socket.on('chat:message', (payload) => {
    if (!payload || typeof payload.message !== 'string' || !payload.message.trim()) return;
    const msg = pushMessage(payload.name, payload.message.trim());
    io.emit('chat:message', msg);
    resetIdleTimer();
  });
});

/* Backstop flush — runs regardless of the idle timer, so a chat that never
 * goes quiet still gets saved periodically instead of only on idle/shutdown. */
setInterval(flushToSheet, SAFETY_FLUSH_MS);

/* Best-effort flush on shutdown. Render's grace period before a hard kill
 * isn't guaranteed, so this is a bonus save, not the primary mechanism —
 * the interval above is what you should actually rely on. */
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, attempting a final flush...');
  await flushToSheet();
  process.exit(0);
});

const PORT = process.env.PORT || 3000;
loadHistoryFromSheet().then(() => {
  server.listen(PORT, () => console.log('Chat server listening on port', PORT));
});
