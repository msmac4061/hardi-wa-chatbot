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

// તમારી HARDI_WhatsApp_Bot Sheet ની Apps Script Web App URL:
const SHEET_API_URL = 'https://script.google.com/macros/s/AKfycbwkLzmEXD4fEVAH-LPbiEGUkGO6RfV2Wicl6lkRsTL7omksdYKDi6vgSlRBEgEL2U7y/exec';

let sock;
let qrCodeData = '';
let connectionStatus = 'Initializing...';
let botEnabled = true;
let cachedGeneralRules = [];
let cachedVipRules = [];
let lastFetchTime = 0;
const userCooldown = new Map();

// Google Sheet માંથી General અને VIP Number ના નિયમો લાવવાનું ફંક્શન
async function getReplyRules() {
  const now = Date.now();
  if ((cachedGeneralRules.length > 0 || cachedVipRules.length > 0) && now - lastFetchTime < 60000) {
    return { generalRules: cachedGeneralRules, vipRules: cachedVipRules };
  }
  try {
    const response = await axios.get(SHEET_API_URL, { timeout: 10000 });
    if (response.data && response.data.status === 'success') {
      cachedGeneralRules = response.data.generalRules || [];
      cachedVipRules = response.data.vipRules || [];
      lastFetchTime = now;
      console.log(`Loaded ${cachedGeneralRules.length} general rules & ${cachedVipRules.length} VIP rules.`);
    }
  } catch (error) {
    console.error('Error fetching rules from Sheet:', error.message);
  }
  return { generalRules: cachedGeneralRules, vipRules: cachedVipRules };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: ['HARDI Chatbot', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCodeData = await QRCode.toDataURL(qr);
      connectionStatus = 'QR Ready - Scan with WhatsApp';
      console.log('New QR Code generated.');
    }

    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      connectionStatus = 'Disconnected';
      qrCodeData = '';
      console.log('Connection closed. Reconnecting:', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(connectToWhatsApp, 5000);
      } else {
        connectionStatus = 'Logged Out';
      }
    } else if (connection === 'open') {
      connectionStatus = 'Connected';
      qrCodeData = '';
      console.log('WhatsApp Bot Connected Successfully!');
      await getReplyRules();
    }
  });

  sock.ev.on('messages.upsert', async (m) => {
    try {
      if (!botEnabled) return;
      const msg = m.messages[0];
      if (!msg.message || msg.key.fromMe) return;

      const remoteJid = msg.key.remoteJid;

      // ગ્રુપ અને સ્ટેટસ અવગણો (ફક્ત પર્સનલ ચેટમાં જવાબ આપશે)
      if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') {
        return;
      }

      // મોકલનારનો સાચો મોબાઈલ નંબર કાઢો (દા.ત., 919876543210)
      const senderPhone = remoteJid.split('@')[0].replace(/\D/g, '');

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        '';

      const cleanText = text.trim().toLowerCase();
      if (!cleanText) return;

      // ૫ સેકન્ડનો કુલડાઉન (એક જ વ્યક્તિને વારંવાર તરત જવાબ ન જાય તે માટે)
      const now = Date.now();
      const lastReply = userCooldown.get(remoteJid) || 0;
      if (now - lastReply < 5000) return;

      const { generalRules, vipRules } = await getReplyRules();
      let matchedReply = null;

      // ૧. પહેલાં ખાસ નંબર (VIP_Numbers) ચેક કરો
      for (const vip of vipRules) {
        if (senderPhone === vip.phone || senderPhone.endsWith(vip.phone)) {
          if (vip.matchType === 'all' || vip.keyword === '') {
            matchedReply = vip.reply;
            break;
          } else if (vip.matchType === 'exact' && cleanText === vip.keyword) {
            matchedReply = vip.reply;
            break;
          } else if (vip.matchType === 'contains' && cleanText.includes(vip.keyword)) {
            matchedReply = vip.reply;
            break;
          }
        }
      }

      // ૨. જો ખાસ નંબરમાં જવાબ ન મળે, તો સામાન્ય Replies ચેક કરો
      if (!matchedReply) {
        for (const rule of generalRules) {
          if (rule.matchType === 'exact') {
            if (cleanText === rule.keyword) {
              matchedReply = rule.reply;
              break;
            }
          } else {
            if (cleanText.includes(rule.keyword)) {
              matchedReply = rule.reply;
              break;
            }
          }
        }
      }

      if (matchedReply) {
        userCooldown.set(remoteJid, now);

        // ટાઈપિંગ બતાવો અને ૨ થી ૪.૫ સેકન્ડનો વિલંબ રાખો (એન્ટી-બેન સુરક્ષા)
        await sock.sendPresenceUpdate('composing', remoteJid);
        const randomDelay = Math.floor(Math.random() * 2500) + 2000;
        await sleep(randomDelay);
        await sock.sendPresenceUpdate('paused', remoteJid);

        await sock.sendMessage(remoteJid, { text: matchedReply }, { quoted: msg });
        console.log(`Replied to ${senderPhone}`);
      }
    } catch (err) {
      console.error('Error processing message:', err);
    }
  });
}

// ==========================================
// HARDI વેબ ડેશબોર્ડ અને QR કોડ પેજ
// ==========================================
app.get('/', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>HARDI WhatsApp Chatbot</title>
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
          padding: 30px;
          max-width: 400px;
          width: 100%;
          text-align: center;
          box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }
        h2 { color: #d4af37; margin-top: 0; }
        .status {
          padding: 10px;
          border-radius: 8px;
          background: #1e293b;
          margin: 15px 0;
          font-weight: bold;
          color: ${connectionStatus === 'Connected' ? '#4ade80' : '#f472b6'};
        }
        img {
          background: white;
          padding: 12px;
          border-radius: 12px;
          max-width: 240px;
          margin: 15px 0;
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
        .btn-toggle {
          background: ${botEnabled ? '#ef4444' : '#22c55e'};
          color: white;
        }
        .btn-refresh {
          background: #d4af37;
          color: #0a0e1a;
        }
      </style>
    </head>
    <body>
      <div class="card">
        <h2>HARDI WhatsApp Bot</h2>
        <div class="status">Status: ${connectionStatus}</div>
        <div>Auto-Reply: <strong>${botEnabled ? 'ON' : 'OFF'}</strong></div>
        ${qrCodeData ? `<img src="${qrCodeData}" alt="Scan QR Code" /><p>WhatsApp > Linked Devices માંથી QR કોડ સ્કેન કરો</p>` : ''}
        <form action="/toggle" method="POST">
          <button class="btn btn-toggle" type="submit">
            ${botEnabled ? 'Bot OFF કરો' : 'Bot ON કરો'}
          </button>
        </form>
        <button class="btn btn-refresh" onclick="location.reload()">Refresh Status</button>
      </div>
    </body>
    </html>
  `);
});

app.post('/toggle', (req, res) => {
  botEnabled = !botEnabled;
  res.redirect('/');
});

app.get('/ping', (req, res) => {
  res.status(200).send('OK');
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  connectToWhatsApp();
});
