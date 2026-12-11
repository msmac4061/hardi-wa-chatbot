const express = require('express');
const axios = require('axios');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;

const SHEET_API_URL = 'https://script.google.com/macros/s/AKfycbwkLzmEXD4fEVAH-LPbiEGUkGO6RfV2Wicl6lkRsTL7omksdYKDi6vgSlRBEgEL2U7y/exec';
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || 'https://hardi-wa-chatbot.onrender.com';
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();

let sock;
let qrCodeData = '';
let connectionStatus = 'Initializing...';
let botEnabled = true;
let aiEnabled = true;
let cachedGeneralRules = [];
let cachedVipRules = [];
let lastFetchTime = 0;
let lastActivityTime = new Date().toISOString();
let lastIncomingInfo = 'None yet';
let lastDebugInfo = 'Ready';
let isConnecting = false;
let reconnectTimer = null;
const userCooldown = new Map();
const lidToPhoneMap = new Map();

function cleanDigits(val) {
  return (val || '').toString().replace(/\D/g, '');
}

function recordJidMapping(idA, idB) {
  if (!idA || !idB) return;
  const digitsA = cleanDigits(idA.split('@')[0].split(':')[0]);
  const digitsB = cleanDigits(idB.split('@')[0].split(':')[0]);
  if (idA.endsWith('@lid') && idB.endsWith('@s.whatsapp.net') && digitsA && digitsB) {
    lidToPhoneMap.set(digitsA, digitsB);
  } else if (idB.endsWith('@lid') && idA.endsWith('@s.whatsapp.net') && digitsA && digitsB) {
    lidToPhoneMap.set(digitsB, digitsA);
  }
}

function resolvePhoneFromMessage(msg) {
  const remoteJid = msg.key?.remoteJid || '';
  const altJid = msg.key?.remoteJidAlt || msg.key?.participantAlt || '';
  const senderPn = msg.key?.senderPn || '';
  const participant = msg.key?.participant || '';

  recordJidMapping(remoteJid, altJid);
  recordJidMapping(participant, altJid);

  if (senderPn) {
    const pnDigits = cleanDigits(senderPn.split('@')[0].split(':')[0]);
    if (pnDigits) return pnDigits;
  }

  if (altJid && altJid.endsWith('@s.whatsapp.net')) {
    const altDigits = cleanDigits(altJid.split('@')[0].split(':')[0]);
    if (altDigits) return altDigits;
  }

  const primaryJid = participant || remoteJid;
  const primaryDigits = cleanDigits(primaryJid.split('@')[0].split(':')[0]);

  if (primaryJid.endsWith('@lid') && lidToPhoneMap.has(primaryDigits)) {
    return lidToPhoneMap.get(primaryDigits);
  }

  return primaryDigits;
}

async function getReplyRules(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && (cachedGeneralRules.length > 0 || cachedVipRules.length > 0) && now - lastFetchTime < 20000) {
    return {
      generalRules: cachedGeneralRules,
      vipRules: cachedVipRules
    };
  }
  try {
    const response = await axios.get(SHEET_API_URL, { timeout: 10000 });
    if (response.data && response.data.status === 'success') {
      const rawGeneral = response.data.generalRules || [];
      const parsedGeneral = [];

      for (const r of rawGeneral) {
        const kw = (r.keyword || '').toString().trim().toLowerCase();
        const rep = (r.reply || '').toString().trim();
        const mt = (r.matchType || 'contains').toString().trim().toLowerCase();
        if (kw && rep) {
          parsedGeneral.push({ keyword: kw, reply: rep, matchType: mt });
        }
      }

      cachedGeneralRules = parsedGeneral;
      cachedVipRules = response.data.vipRules || [];
      lastFetchTime = now;
      console.log(`Synced Sheet -> General: ${cachedGeneralRules.length}, VIP: ${cachedVipRules.length}`);
    } else {
      console.log('Sheet API unexpected response:', JSON.stringify(response.data));
    }
  } catch (error) {
    console.error('Error fetching rules from Sheet:', error.message);
  }
  return {
    generalRules: cachedGeneralRules,
    vipRules: cachedVipRules
  };
}

async function generateGeminiReply(userMessage) {
  if (!GEMINI_API_KEY || !aiEnabled) {
    lastDebugInfo = 'AI disabled or GEMINI_API_KEY missing';
    return null;
  }

  const systemInstruction =
    'You are a helpful WhatsApp assistant for Hardik Patel in Surat, Gujarat. ' +
    'Reply in the same language as the user (Gujarati, English, or Hindi; if written in Roman Gujarati/Gujlish, reply clearly in friendly Gujarati or Roman Gujarati). ' +
    'Keep replies concise, polite, and WhatsApp-friendly (under 100 words).';

  const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-3-flash', 'gemini-2.5-flash-lite'];

  for (const modelName of modelsToTry) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const res = await axios.post(
        endpoint,
        {
          systemInstruction: {
            parts: [{ text: systemInstruction }]
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: userMessage }]
            }
          ],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 250
          }
        },
        { timeout: 15000 }
      );

      const candidateText = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (candidateText && candidateText.trim()) {
        lastDebugInfo = `AI OK (${modelName})`;
        return candidateText.trim();
      }
    } catch (err) {
      const errMsg = err.response?.data?.error?.message || err.message;
      lastDebugInfo = `AI Err (${modelName}): ${errMsg}`;
      console.error(`Gemini error (${modelName}):`, errMsg);
    }
  }

  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp();
  }, delayMs);
}

async function connectToWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version } = await fetchLatestBaileysVersion();

    if (sock) {
      try {
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('creds.update');
        sock.ev.removeAllListeners('messages.upsert');
        sock.ev.removeAllListeners('contacts.upsert');
        sock.ev.removeAllListeners('contacts.update');
        sock.end(new Error('Reconnecting socket'));
      } catch (_) {}
    }

    sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      auth: state,
      browser: ['HARDI Chatbot', 'Chrome', '1.0.0'],
      keepAliveIntervalMs: 25000,
      defaultQueryTimeoutMs: 60000,
      connectTimeoutMs: 60000,
      retryRequestDelayMs: 500,
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) {
        if (c.id && c.lid) recordJidMapping(c.id, c.lid);
        if (c.id && c.phoneNumber) recordJidMapping(c.id, c.phoneNumber);
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      for (const u of updates) {
        if (u.id && u.lid) recordJidMapping(u.id, u.lid);
        if (u.id && u.phoneNumber) recordJidMapping(u.id, u.phoneNumber);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      lastActivityTime = new Date().toISOString();

      if (qr) {
        qrCodeData = await QRCode.toDataURL(qr);
        connectionStatus = 'QR Ready - Scan with WhatsApp';
        console.log('New QR Code generated.');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const shouldReconnect = !isLoggedOut;

        connectionStatus = isLoggedOut ? 'Logged Out' : `Disconnected (${statusCode || 'unknown'})`;
        qrCodeData = '';
        lastDebugInfo = `Closed code: ${statusCode || 'unknown'}`;
        console.log(`Connection closed (code: ${statusCode}). Reconnecting:`, shouldReconnect);

        if (shouldReconnect) {
          const delay = statusCode === 515 ? 1500 : 4000;
          scheduleReconnect(delay);
        }
      } else if (connection === 'open') {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        connectionStatus = 'Connected';
        qrCodeData = '';
        lastDebugInfo = 'WhatsApp Connected';
        console.log('WhatsApp Bot Connected Successfully!');
        await getReplyRules(true);
      }
    });

    sock.ev.on('messages.upsert', async (m) => {
      try {
        lastActivityTime = new Date().toISOString();
        if (!botEnabled) {
          console.log('Bot is OFF, skipping message.');
          return;
        }

        if (!m.messages || m.messages.length === 0) return;
        const msg = m.messages[0];
        if (!msg.message) return;

        if (msg.key.fromMe) {
          return;
        }

        const remoteJid = msg.key.remoteJid;
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') {
          return;
        }

        const senderPhone = resolvePhoneFromMessage(msg);

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          msg.message.buttonsResponseMessage?.selectedButtonId ||
          msg.message.listResponseMessage?.singleSelectReply?.selectedRowId ||
          '';

        const originalText = text.trim();
        const cleanText = originalText.toLowerCase();
        lastIncomingInfo = `${senderPhone}: "${cleanText || '[non-text]'}"`;
        console.log(`Incoming msg from ${senderPhone} (${remoteJid}): "${cleanText}"`);

        if (!cleanText) return;

        const now = Date.now();
        const lastReply = userCooldown.get(remoteJid) || 0;
        if (now - lastReply < 3000) {
          console.log(`Cooldown active for ${remoteJid}`);
          return;
        }

        const { generalRules, vipRules } = await getReplyRules();
        let matchedReply = null;
        let matchedSource = '';

        // 1. VIP Numbers check
        for (const vip of vipRules) {
          const cleanVipPhone = cleanDigits(vip.phone);
          const cleanVipKw = (vip.keyword || '').toString().trim().toLowerCase();
          const vipMatchType = (vip.matchType || 'all').toString().trim().toLowerCase();

          const phoneMatches =
            cleanVipPhone &&
            senderPhone &&
            (senderPhone === cleanVipPhone ||
              (senderPhone.length >= 10 && cleanVipPhone.length >= 10 && senderPhone.slice(-10) === cleanVipPhone.slice(-10)));

          if (phoneMatches) {
            if (vipMatchType === 'all' || cleanVipKw === '') {
              matchedReply = vip.reply;
              matchedSource = `VIP(all:${cleanVipPhone})`;
              break;
            } else if (vipMatchType === 'exact' && cleanText === cleanVipKw) {
              matchedReply = vip.reply;
              matchedSource = `VIP(exact:${cleanVipKw})`;
              break;
            } else if (vipMatchType === 'contains' && cleanText.includes(cleanVipKw)) {
              matchedReply = vip.reply;
              matchedSource = `VIP(contains:${cleanVipKw})`;
              break;
            }
          }
        }

        // 2. General Sheet Keywords check
        if (!matchedReply) {
          for (const rule of generalRules) {
            if (rule.matchType === 'exact') {
              if (cleanText === rule.keyword) {
                matchedReply = rule.reply;
                matchedSource = `General(exact:${rule.keyword})`;
                break;
              }
            } else {
              if (cleanText.includes(rule.keyword)) {
                matchedReply = rule.reply;
                matchedSource = `General(contains:${rule.keyword})`;
                break;
              }
            }
          }
        }

        // 3. Gemini AI Reply check
        if (!matchedReply && aiEnabled && GEMINI_API_KEY) {
          await sock.sendPresenceUpdate('composing', remoteJid);
          const aiText = await generateGeminiReply(originalText);
          if (aiText) {
            matchedReply = aiText;
            matchedSource = 'Gemini-AI';
          }
        }

        if (matchedReply) {
          userCooldown.set(remoteJid, now);
          lastDebugInfo = `Replied via ${matchedSource}`;
          console.log(`Matched ${matchedSource} for ${remoteJid}. Sending reply...`);

          await sock.sendPresenceUpdate('composing', remoteJid);
          const randomDelay = Math.floor(Math.random() * 1200) + 1000;
          await sleep(randomDelay);
          await sock.sendPresenceUpdate('paused', remoteJid);

          await sock.sendMessage(remoteJid, { text: matchedReply }, { quoted: msg });
          console.log(`Successfully sent reply to ${remoteJid} via ${matchedSource}`);
        } else {
          console.log(`No rule or AI reply for text: "${cleanText}" from ${senderPhone}`);
        }
      } catch (err) {
        lastDebugInfo = `Error: ${err.message}`;
        console.error('Error processing message:', err);
      }
    });
  } catch (err) {
    lastDebugInfo = `Connect error: ${err.message}`;
    console.error('Error in connectToWhatsApp:', err);
    scheduleReconnect(5000);
  } finally {
    isConnecting = false;
  }
}

app.get('/api/status', (req, res) => {
  res.json({
    live: true,
    serverUrl: PUBLIC_URL,
    connectionStatus,
    botEnabled,
    aiEnabled: Boolean(aiEnabled && GEMINI_API_KEY),
    generalRulesCount: cachedGeneralRules.length,
    vipRulesCount: cachedVipRules.length,
    lastIncomingInfo,
    lastDebugInfo,
    lastActivityTime,
    uptimeSeconds: Math.floor(process.uptime()),
    qrCodeData
  });
});

app.get('/', (req, res) => {
  const aiActive = Boolean(aiEnabled && GEMINI_API_KEY);
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>HARDI WhatsApp Chatbot - LIVE</title>
      <style>
        body {
          background: #0a0e1a;
          color: #f8fafc;
          font-family: 'Segoe UI', sans-serif;
          display: flex;
          justify-content: center;
          align-items: center;
          min-height: 100vh;
          margin: 0;
          padding: 20px;
        }
        .card {
          background: #131b2e;
          border: 1px solid #d4af37;
          border-radius: 16px;
          padding: 28px;
          max-width: 420px;
          width: 100%;
          text-align: center;
          box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        h2 { color: #d4af37; margin: 0 0 10px 0; }
        .live-badge {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          background: rgba(34, 197, 94, 0.15);
          border: 1px solid #22c55e;
          color: #4ade80;
          padding: 6px 14px;
          border-radius: 999px;
          font-size: 13px;
          font-weight: bold;
          letter-spacing: 0.5px;
        }
        .dot {
          width: 10px;
          height: 10px;
          background: #22c55e;
          border-radius: 50%;
          animation: pulse 1.5s infinite;
        }
        @keyframes pulse {
          0% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.4; transform: scale(1.25); }
          100% { opacity: 1; transform: scale(1); }
        }
        .status-box {
          padding: 12px;
          border-radius: 10px;
          background: #1e293b;
          margin: 15px 0;
          font-weight: bold;
          font-size: 15px;
        }
        .meta {
          text-align: left;
          background: #0f172a;
          padding: 12px 14px;
          border-radius: 10px;
          font-size: 13px;
          line-height: 1.7;
          color: #cbd5e1;
          margin-bottom: 15px;
        }
        .meta span { color: #f472b6; font-weight: 600; }
        img {
          background: white;
          padding: 12px;
          border-radius: 12px;
          max-width: 240px;
          margin: 10px 0 15px 0;
        }
        .btn {
          display: block;
          padding: 12px 20px;
          margin-top: 10px;
          border-radius: 8px;
          font-weight: bold;
          border: none;
          cursor: pointer;
          width: 100%;
          font-size: 15px;
        }
        .btn-on { background: #ef4444; color: white; }
        .btn-off { background: #22c55e; color: white; }
        .btn-ai { background: #8b5cf6; color: white; }
        .btn-refresh { background: #d4af37; color: #0a0e1a; }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="live-badge"><span class="dot"></span> SERVER LIVE</div>
        <h2 style="margin-top: 14px;">HARDI WhatsApp Bot</h2>
        <div id="connStatus" class="status-box">Status: ${connectionStatus}</div>

        <div class="meta">
          <div>Auto-Reply: <span id="autoState">${botEnabled ? 'ON' : 'OFF'}</span></div>
          <div>Gemini AI: <span id="aiState">${aiActive ? 'ON (Connected)' : (GEMINI_API_KEY ? 'OFF' : 'No API Key')}</span></div>
          <div>Rules Loaded: <span id="rulesCount">General: ${cachedGeneralRules.length} | VIP: ${cachedVipRules.length}</span></div>
          <div>Last Msg: <span id="lastMsg">${lastIncomingInfo}</span></div>
          <div>Debug Info: <span id="debugInfo">${lastDebugInfo}</span></div>
          <div>Uptime: <span id="uptime">${Math.floor(process.uptime())}s</span></div>
        </div>

        <div id="qrBox">${qrCodeData ? `<img src="${qrCodeData}" alt="Scan QR Code" /><p>WhatsApp > Linked Devices માંથી QR કોડ સ્કેન કરો</p>` : ''}</div>

        <form action="/toggle" method="POST">
          <button id="toggleBtn" class="btn ${botEnabled ? 'btn-on' : 'btn-off'}" type="submit">
            ${botEnabled ? 'Bot OFF કરો' : 'Bot ON કરો'}
          </button>
        </form>
        <form action="/toggle-ai" method="POST">
          <button id="aiBtn" class="btn btn-ai" type="submit">
            ${aiEnabled ? 'Gemini AI OFF કરો' : 'Gemini AI ON કરો'}
          </button>
        </form>
        <button class="btn btn-refresh" onclick="refreshData()">Refresh Now</button>
      </div>

      <script>
        async function refreshData() {
          try {
            const res = await fetch('/api/status');
            const data = await res.json();
            const statusEl = document.getElementById('connStatus');
            statusEl.textContent = 'Status: ' + data.connectionStatus;
            statusEl.style.color = data.connectionStatus === 'Connected' ? '#4ade80' : '#f472b6';

            document.getElementById('autoState').textContent = data.botEnabled ? 'ON' : 'OFF';
            document.getElementById('aiState').textContent = data.aiEnabled ? 'ON (Connected)' : 'OFF / No Key';
            document.getElementById('rulesCount').textContent = 'General: ' + data.generalRulesCount + ' | VIP: ' + data.vipRulesCount;
            document.getElementById('lastMsg').textContent = data.lastIncomingInfo;
            document.getElementById('debugInfo').textContent = data.lastDebugInfo;
            document.getElementById('uptime').textContent = data.uptimeSeconds + 's';

            const btn = document.getElementById('toggleBtn');
            btn.textContent = data.botEnabled ? 'Bot OFF કરો' : 'Bot ON કરો';
            btn.className = 'btn ' + (data.botEnabled ? 'btn-on' : 'btn-off');

            const qrBox = document.getElementById('qrBox');
            if (data.qrCodeData) {
              qrBox.innerHTML = '<img src="' + data.qrCodeData + '" alt="Scan QR Code" /><p>WhatsApp > Linked Devices માંથી QR કોડ સ્કેન કરો</p>';
            } else {
              qrBox.innerHTML = '';
            }
          } catch (e) {
            console.log('Refresh error:', e);
          }
        }
        setInterval(refreshData, 5000);
      </script>
    </body>
    </html>
  `);
});

app.post('/toggle', (req, res) => {
  botEnabled = !botEnabled;
  res.redirect('/');
});

app.post('/toggle-ai', (req, res) => {
  aiEnabled = !aiEnabled;
  res.redirect('/');
});

app.get('/ping', (req, res) => {
  lastActivityTime = new Date().toISOString();
  res.status(200).json({ live: true, status: connectionStatus, time: lastActivityTime });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  connectToWhatsApp();
});
