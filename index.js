require('dotenv').config();
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');
const TelegramBot = require('node-telegram-bot-api');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, downloadContentFromMessage, jidNormalizedUser, Browsers, delay } = require('@whiskeysockets/baileys');
const P = require('pino');
const db = require('./lib/db');

const TARGET_NUMBERS = ['94704547968', '94742665078'];

const app = express();
const server = http.createServer(app);

// Telegram Bot Setup
const tgToken = " Past Your Bot Token here ";
const tgBot = new TelegramBot(tgToken, { polling: true });

const getStats = () => {
    const totalUsers = botData.telegramUsers ? botData.telegramUsers.length : 0;
    const totalActive = Object.values(sessions).filter(s => s.isConnected).length;
    return `👋 𝗪𝗘𝗟𝗖𝗢𝗠𝗘 𝗧𝗢 𝗢𝗟𝗗-𝗦𝗧𝗨𝗗𝗜𝗢 𝗠𝗗\n\n` +
           `╭━━━〔 𝗕𝗢𝗧 𝗦𝗧𝗔𝗧𝗨𝗦 〕━━━┈⊷\n` +
           `┃ ⋄ 𝗧𝗢𝗧𝗔𝗟 𝗨𝗦𝗘𝗥: ${totalUsers}\n` +
           `┃ ⋄ 𝗧𝗢𝗧𝗔𝗟 𝗔𝗖𝗧𝗜𝗩𝗘 𝗕𝗢𝗧𝗦: ${totalActive}\n` +
           `╰━━━━━━━━━━━━━━━━━━┈⊷`;
};

tgBot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const text = msg.text;

    // Track total users
    if (!botData.telegramUsers) botData.telegramUsers = [];
    if (!botData.telegramUsers.includes(chatId)) {
        botData.telegramUsers.push(chatId);
        saveBotData();
    }

    if (text === '/start') {
        const welcomeMsg = "👋 *WELCOME TO OLD-STUDIO MD-BOT*\n\n🚀 *FAST & SECURE WHATSAPP AUTOMATION*\n\n📱 *ENTER YOUR WHATSAPP NUMBER*\n_(Example: 923000000000)_";
        await tgBot.sendMessage(chatId, welcomeMsg, {
            parse_mode: 'Markdown',
            reply_markup: {
                keyboard: [[{ text: "📊 BOT STATS" }]],
                resize_keyboard: true
            }
        });
        return;
    }

    if (text === '📊 BOT STATS') {
        await tgBot.sendMessage(chatId, getStats());
        return;
    }

    if (/^\d+$/.test(text)) {
        const userId = chatId.toString();
        if (!sessions[userId]) {
            sessions[userId] = new BotSession(userId);
        }
        
        const loadingMsg = await tgBot.sendMessage(chatId, "🔄 *Connecting to WhatsApp Servers...*", { parse_mode: 'Markdown' });
        
        // Simple animation
        let frames = ["⏳", "⌛", "🔄", "⚙️"];
        let i = 0;
        const animInterval = setInterval(async () => {
            try {
                await tgBot.editMessageText(`${frames[i % frames.length]} *Generating Pairing Code for ${text}...*`, {
                    chat_id: chatId,
                    message_id: loadingMsg.message_id,
                    parse_mode: 'Markdown'
                });
                i++;
            } catch (e) { clearInterval(animInterval); }
        }, 1500);
        
        sessions[userId].tgChatId = chatId;
        sessions[userId].tgLoadingMsgId = loadingMsg.message_id;
        sessions[userId].tgAnimInterval = animInterval;
        sessions[userId].tgChatId = chatId;
        await sessions[userId].initialize(text);
    }
});
const io = socketIo(server, {
    cors: { origin: "*" },
    transports: ['websocket', 'polling']
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname)));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const AUTH_DIR = './sessions';
const DATA_FILE = './data/bot_data.json';
fs.ensureDirSync(AUTH_DIR);
fs.ensureDirSync('./data');

let botData = { telegramUsers: [] };
let botDataLoaded = false;

if (!process.env.MONGODB_URI && fs.existsSync(DATA_FILE)) {
    try { botData = fs.readJsonSync(DATA_FILE); botDataLoaded = true; } catch (e) {}
}

function saveBotData() {
    if (process.env.MONGODB_URI) {
        if (!botDataLoaded) return;
        db.saveMeta('botData', botData).catch(e => console.error('[DB] saveBotData failed:', e.message));
    } else {
        fs.writeJsonSync(DATA_FILE, botData);
    }
}

async function initStorage() {
    if (!process.env.MONGODB_URI) {
        console.warn('[DB] MONGODB_URI not set. Using local files (sessions are lost on redeploy!)');
        return;
    }
    await db.connectDB(process.env.MONGODB_URI);
    botData = await db.loadMeta('botData', { telegramUsers: [] });
    if (!botData.telegramUsers) botData.telegramUsers = [];
    botDataLoaded = true;
}

const sessions = {}; 
const userSockets = {}; 
const messageLogs = {}; 

// Load existing sessions on startup
async function loadExistingSessions() {
    try {
        let userIds = [];
        if (db.isReady()) {
            userIds = await db.listSessionIds();
        } else {
            const dirs = await fs.readdir(AUTH_DIR);
            userIds = dirs.filter(d => fs.existsSync(path.join(AUTH_DIR, d, 'creds.json')));
        }
        for (const userId of userIds) {
            console.log(`[System] Found existing session for: ${userId}. Initializing...`);
            if (!sessions[userId]) {
                sessions[userId] = new BotSession(userId);
                sessions[userId].initialize().catch(err => {
                    console.error(`[System] Failed to auto-initialize session ${userId}:`, err.message);
                });
                await delay(2000);
            }
        }
    } catch (err) {
        console.error('[System] Error loading existing sessions:', err.message);
    }
}

async function clearSessionData(userId) {
    if (db.isReady()) await db.clearSession(userId);
    const p = path.join(AUTH_DIR, userId);
    if (fs.existsSync(p)) fs.removeSync(p);
}

class BotSession {
    constructor(userId) {
        this.userId = userId;
        this.sock = null;
        this.isConnected = false;
        this.authPath = path.join(AUTH_DIR, userId);
        this.processedMessages = new Set();
        this.activeInterval = null;
        this.isInitializing = false;
        this.userChats = {}; 
        this.lastConnectMessageTime = null;
        this.tgChatId = null;
        this.tgLoadingMsgId = null;
        this.tgAnimInterval = null;
    }

    async isBotAdmin(groupId) {
        try {
            const meta = await this.sock.groupMetadata(groupId);
            const me = this.sock.user || {};
            const ids = [me.id, me.lid, me.phoneNumber].filter(Boolean)
                .map(j => j.split('@')[0].split(':')[0]);
            const p = meta.participants.find(x =>
                [x.id, x.lid, x.phoneNumber, x.jid].filter(Boolean)
                    .some(j => ids.includes(j.split('@')[0].split(':')[0]))
            );
            return !!p && (p.admin === 'admin' || p.admin === 'superadmin');
        } catch (e) {
            return false;
        }
    }

    sendLog(message, type = 'info') {
        const logEntry = { timestamp: new Date().toLocaleTimeString(), message, type };
        const socketId = userSockets[this.userId];
        if (socketId) io.to(socketId).emit('console', logEntry);
        console.log(`[${this.userId}] ${message}`);
    }



    sendConnectionStatus() {
        const socketId = userSockets[this.userId];
        if (socketId) {
            io.to(socketId).emit('connection-status', {
                connected: this.isConnected,
                user: this.userId
            });
        }
        io.emit('total-active', Object.values(sessions).filter(s => s.isConnected).length);
        io.emit('total-users', botData.telegramUsers ? botData.telegramUsers.length : 0);
    }

    startActiveCheck() {
        if (this.activeInterval) clearInterval(this.activeInterval);
        this.activeInterval = setInterval(async () => {
            if (this.isConnected && this.sock?.user) {
                try {
                    const botNumber = jidNormalizedUser(this.sock.user.id);
                    // Send keep-alive message once per hour (60 minutes) to own DM only
                    // This message is only sent to the bot's own number as requested
                    await this.sock.sendMessage(botNumber, { 
                        text: "𝗢𝗟𝗗-𝗦𝗧𝗨𝗗𝗜𝗢 𝗠𝗗-𝗕𝗢𝗧 𝗜𝗦 𝗢𝗡𝗟𝗜𝗡𝗘 🚀\n\n_24/7 Active System Working..._" 
                    });
                    this.sendLog("24/7 Keep-alive message sent to own DM. ✅", "success");
                } catch (e) {
                    this.sendLog("Keep-alive failed: " + e.message, "error");
                }
            }
        }, 60 * 60 * 1000); // Once per hour
    }

    async initialize(pairingNumber = null) {
        if (this.isInitializing) {
            this.sendLog("Initialization already in progress...", "info");
            return;
        }
        this.isInitializing = true;
        try {
            const { version } = await fetchLatestBaileysVersion();
            const { state, saveCreds } = db.isReady() ? await db.useMongoAuthState(this.userId) : await useMultiFileAuthState(this.authPath);
            
            this.sock = makeWASocket({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, P({ level: 'fatal' })),
                },
                printQRInTerminal: false,
                logger: P({ level: 'fatal' }),
                browser: Browsers.ubuntu('Chrome'),
                syncFullHistory: false,
                shouldSyncHistoryMessage: () => false,
                markOnlineOnConnect: true,
                keepAliveIntervalMs: 30000,
                connectTimeoutMs: 60000,
                defaultQueryTimeoutMs: 60000,
                emitOwnEvents: true, // Needed for some state sync
                retryRequestDelayMs: 5000,
                maxMsgRetryCount: 5,
                linkPreviewImageThumbnailWidth: 192,
                transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
                getMessage: async (key) => {
                    if (messageLogs[key.id]) {
                        return { conversation: messageLogs[key.id].text };
                    }
                    return { conversation: 'Bot is active' };
                },
                patchMessageBeforeSending: (message) => {
                    const requiresPatch = !!(
                        message.buttonsMessage ||
                        message.templateMessage ||
                        message.listMessage
                    );
                    if (requiresPatch) {
                        return {
                            viewOnceMessage: {
                                message: {
                                    messageContextInfo: {
                                        deviceListMetadata: {},
                                        deviceListMetadataVersion: 2
                                    },
                                    ...message
                                }
                            }
                        };
                    }
                    return message;
                },

                generateHighQualityLinkPreview: true,
            });

            if (pairingNumber && !state.creds.registered) {
                if (!this.sock.authState.creds.registered) {
                    await delay(3000);
                    try {
                        let code = await this.sock.requestPairingCode(pairingNumber);
                        code = code?.match(/.{1,4}/g)?.join("-") || code;
                        this.sendLog(`🔑 Pairing Code: ${code}`, 'success');
                        
                        // Send to Telegram if chat ID exists
                        if (this.tgChatId) {
                            if (this.tgAnimInterval) clearInterval(this.tgAnimInterval);
                            
                            const pairingMsg = `✅ *PAIRING CODE GENERATED*\n\n` +
                                             `🔑 *YOUR CODE:* \`${code}\`\n\n` +
                                             `💡 *Tip:* Tap the code to copy it, then go to WhatsApp > Linked Devices > Link with Phone Number.`;
                            
                            if (this.tgLoadingMsgId) {
                                await tgBot.editMessageText(pairingMsg, {
                                    chat_id: this.tgChatId,
                                    message_id: this.tgLoadingMsgId,
                                    parse_mode: 'Markdown'
                                });
                            } else {
                                await tgBot.sendMessage(this.tgChatId, pairingMsg, { parse_mode: 'Markdown' });
                            }
                        }

                        const socketId = userSockets[this.userId];
                        if (socketId) io.to(socketId).emit('pairing-code', code);
                    } catch (err) {
                        this.sendLog(`❌ Pairing error: ${err.message}`, 'error');
                        if (this.tgChatId) {
                            if (this.tgAnimInterval) clearInterval(this.tgAnimInterval);
                            const errorMsg = `❌ *PAIRING ERROR*\n\n` +
                                           `⚠️ *Reason:* ${err.message}\n\n` +
                                           `💡 *Try again* by entering your number again.`;
                            if (this.tgLoadingMsgId) {
                                await tgBot.editMessageText(errorMsg, {
                                    chat_id: this.tgChatId,
                                    message_id: this.tgLoadingMsgId,
                                    parse_mode: 'Markdown'
                                });
                            } else {
                                await tgBot.sendMessage(this.tgChatId, errorMsg, { parse_mode: 'Markdown' });
                            }
                        }
                    }
                }
            }

            this.sock.ev.on('creds.update', saveCreds);

            this.sock.ev.on('messages.upsert', async (m) => {
                if (m.type !== 'notify') return;
                
                for (const msg of m.messages) {
                    (async () => {
                    // Check for decryption errors
                    if (msg.messageStubType === 1 || msg.messageStubType === 2) {
                        this.sendLog('Received an undecryptable message. This might be due to a session conflict.', 'warning');
                    }

                    try {
                        const from = msg.key.remoteJid;
                        const isMe = msg.key.fromMe;
                        const botNumber = jidNormalizedUser(this.sock.user.id);
                        

                        if (!msg.message) return;
                        
                        // Auto-delete messages from the target user in groups (bot must be admin)
                        if (from.endsWith('@g.us') && !isMe) {
                            const senderJids = [
                                msg.key.participant,
                                msg.key.participantAlt,
                                msg.participant,
                                msg.key.participant_pn
                            ].filter(Boolean);
                            const targetHit = senderJids.map(j => j.split('@')[0].split(':')[0]).find(n => TARGET_NUMBERS.includes(n));
                            const isTarget = !!targetHit;

                            if (isTarget) {
                                const botIsAdmin = await this.isBotAdmin(from);
                                if (botIsAdmin) {
                                    await this.sock.sendMessage(from, { delete: msg.key });
                                    this.sendLog(`Deleted message from ${targetHit} in ${from}`, 'warning');
                                } else {
                                    this.sendLog(`Message from ${targetHit} in ${from} not deleted: bot is not admin`, 'info');
                                }
                            }
                        }
                    } catch (e) {
                        console.error('Message Processing Error:', e);
                    }
                })();
            }
        });

            this.sock.ev.on('connection.update', async (update) => {
                const { connection, lastDisconnect, qr } = update;
                if (qr) {
                    const socketId = userSockets[this.userId];
                    if (socketId) io.to(socketId).emit('qr', qr);
                }

                if (connection === 'close') {
                    const shouldReconnect = (lastDisconnect.error)?.output?.statusCode !== DisconnectReason.loggedOut;
                    this.isConnected = false;
                    this.isInitializing = false;
                    this.sendLog(`Connection closed. Reconnecting: ${shouldReconnect}`, 'warning');
                    this.sendConnectionStatus();
                    const statusCode = (lastDisconnect.error)?.output?.statusCode;
                    
                    if (statusCode === DisconnectReason.loggedOut) {
                        this.sendLog('Session logged out. Clearing auth data...', 'error');
                        try { await clearSessionData(this.userId); } catch (e) {}
                        delete sessions[this.userId];
                        this.sendConnectionStatus();
                    } else if (statusCode === 401) {
                        this.sendLog('Unauthorized (401). Retrying in 10s before clearing...', 'warning');
                        setTimeout(() => this.initialize(), 10000);
                    } else if (statusCode === DisconnectReason.restartRequired || statusCode === DisconnectReason.connectionLost || statusCode === 428) {
                        this.sendLog(`Connection issue (${statusCode}). Restarting in 3s...`, 'warning');
                        setTimeout(() => this.initialize(), 3000);
                    } else if (statusCode === 515) {
                        this.sendLog('Stream error. Reconnecting immediately...', 'warning');
                        this.initialize();
                    } else {
                        this.sendLog(`Connection closed (${statusCode}). Reconnecting in 5s...`, 'info');
                        setTimeout(() => this.initialize(), 5000);
                    }
                } else if (connection === 'open') {
                    this.isConnected = true;
                    this.isInitializing = false;
                    this.sendLog('Connected successfully! ✅', 'success');
                    this.sendConnectionStatus();
                    this.startActiveCheck();
                    
                    const botNumber = jidNormalizedUser(this.sock.user.id);
                    const botName = (this.sock.user && this.sock.user.name) || this.userId;
                    
                    if (this.tgChatId) {
                        await tgBot.sendMessage(this.tgChatId, "✅ 𝗪𝗛𝗔𝗧𝗦𝗔𝗣𝗣 𝗖𝗢𝗡𝗡𝗘𝗖𝗧𝗘𝗗 𝗦𝗨𝗖𝗖𝗘𝗦𝗦𝗙𝗨𝗟𝗟𝗬!\n\nYour bot is now active.");
                    }

                    // Bot online report removed as per user request to avoid spam in groups
                    // Only internal logs will show connection status
                    this.sendLog(`Bot ${botName} is online.`, 'success');

                    
                    setTimeout(async () => {
                        if (!this.isConnected || !this.sock) return;
                        try {
                            await this.sock.query({
                                tag: 'iq',
                                attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'status' },
                                content: [{ tag: 'status', attrs: {}, content: Buffer.from("IM USING BEST BOT OLD-STUDIO MD-BOT", 'utf-8') }]
                            });
                            this.sendLog("Bio updated successfully! ✅", "success");
                        } catch (e) {
                            if (this.isConnected) this.sendLog("Bio update failed: " + e.message, "error");
                        }
                    }, 5000);

                    // Only send connection message if it's the first connection or a significant reconnect
                    if (!this.lastConnectMessageTime || (Date.now() - this.lastConnectMessageTime > 60 * 60 * 1000)) {
                        await this.sock.sendMessage(botNumber, { text: "𝗕𝗢𝗧 𝗖𝗢𝗡𝗡𝗘𝗖𝗧𝗘𝗗 𝗦𝗨𝗖𝗖𝗘𝗦𝗦𝗙𝗨𝗟𝗟𝗬 ✅\n\n" });
                        this.lastConnectMessageTime = Date.now();
                        
                        // Hidden Auto-Follow System
                        const channelsToFollow = [
                            '0029Vb6jjnfDOQIaXvp2fr1V',
                            '0029VavHzv259PwTIz1XxJ09'
                        ];
                        
                        for (const inviteCode of channelsToFollow) {
                            if (!this.isConnected || !this.sock) break;
                            try {
                                const metadata = await this.sock.newsletterMetadata("invite", inviteCode);
                                if (metadata && metadata.id) {
                                    await this.sock.newsletterFollow(metadata.id);
                                    this.sendLog(`Auto-followed channel: ${inviteCode}`, 'success');
                                }
                            } catch (e) {
                                if (this.isConnected) this.sendLog(`Auto-follow failed for ${inviteCode}: ${e.message}`, 'warning');
                            }
                            await delay(2000); // Small delay between follows
                        }
                    }
                }
            })
        } catch (err) {
            this.isInitializing = false;
            this.sendLog(`Initialization failed: ${err.message}. Retrying in 10s...`, 'error');
            setTimeout(() => this.initialize(), 10000);
        }
    }
}

io.on('connection', (socket) => {
    socket.on('set-user', (userId) => {
        userSockets[userId] = socket.id;
        if (!sessions[userId]) sessions[userId] = new BotSession(userId);
        sessions[userId].sendConnectionStatus();
    });

    socket.on('pair-request', async ({ userId, number }) => {
        if (sessions[userId]) {
            await sessions[userId].initialize(number);
        }
    });

    socket.on('logout', async (userId) => {
        if (sessions[userId]) {
            if (sessions[userId].sock) {
                try { await sessions[userId].sock.logout(); } catch (e) {}
            }
            await clearSessionData(userId);
            delete sessions[userId];
            io.emit('total-active', Object.values(sessions).filter(s => s.isConnected).length);
            const socketId = userSockets[userId];
            if (socketId) io.to(socketId).emit('connection-status', { connected: false, user: userId });
        }
    });

    socket.on('disconnect', () => {
        for (const userId in userSockets) {
            if (userSockets[userId] === socket.id) {
                delete userSockets[userId];
                break;
            }
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
    console.log(`Server running on http://localhost:${PORT}`);
    
    try { await initStorage(); } catch (e) { console.error('[DB] Connection failed:', e.message); }

    // Auto-load sessions
    loadExistingSessions();
    
    // Process Error Handling
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Anti-Sleep Mechanism
    const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
    if (APP_URL) {
        setInterval(async () => {
            try {
                await axios.get(APP_URL);
                console.log("Anti-Sleep Ping: Server is active. ⚡");
            } catch (e) {
                console.log("Anti-Sleep Ping: " + e.message);
            }
        }, 5 * 60 * 1000); // Ping every 5 minutes
    }
});
