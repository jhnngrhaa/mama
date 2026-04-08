const { Telegraf, Markup } = require('telegraf');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// --- KONFIGURASI ---
const BOT_TOKEN = '8285731614:AAEPqwSipOaEKLVbWuAZl5wm3m7TYHyYkZ0'; 
const BASE_URL_V1 = 'https://api.jasaotp.id/v1'; 
const BASE_URL_V2 = 'https://api.jasaotp.id/v2'; 
const BASE_URL = BASE_URL_V2; // Default

const bot = new Telegraf(BOT_TOKEN);
const DB_FILE = 'users.json';
const TEMP_CODES_DIR = 'temp_codes';
const SISA_DIR = 'sisa';
const LOG_FILE = 'bot.log';

// --- LOGGING UTILITY ---
const RESET = '\x1b[0m';
const DIM   = '\x1b[2m';
const CYAN  = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW= '\x1b[33m';
const RED   = '\x1b[31m';
const MAGENTA='\x1b[35m';

function writeLog(message, level = 'INFO') {
    const now = new Date();
    const time = now.toLocaleTimeString('id-ID', { hour12: false, timeZone: 'Asia/Jakarta' });
    const date = now.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' });
    
    // File log (plain text)
    const logEntry = `[${date} ${time}] [${level}] ${message}\n`;
    fs.appendFileSync(LOG_FILE, logEntry);
    
    // Console log (colored)
    const icons = { INFO: '📋', OK: '✅', FAIL: '❌', ERR: '🔴', WARN: '⚠️ ', REQ: '📡', FILTER: '🔽', OTP: '🔑', ORDER: '📦', STOCK: '📊', USER: '👤' };
    const colors = { INFO: CYAN, OK: GREEN, FAIL: RED, ERR: RED, WARN: YELLOW, REQ: MAGENTA, FILTER: CYAN, OTP: YELLOW, ORDER: GREEN, STOCK: CYAN, USER: CYAN };
    const icon  = icons[level]  || '📋';
    const color = colors[level] || CYAN;
    console.log(`${DIM}[${time}]${RESET} ${icon} ${color}${message}${RESET}`);
}

// --- DATABASE: SETTINGS & CODES ---
let users = {};
let codes = [];
let botSettings = { validGroupId: null };
let dispenseTracking = new Map(); // Store codes temporarily for "Batal" button
let otpTracking = new Map(); // Store OTP for "Copy" button
let filterSessions = new Map(); // Store /filter sessions waiting for file
let setSessions = new Map();    // Store /set sessions waiting for file (admin assign)

if (!fs.existsSync(TEMP_CODES_DIR)) fs.mkdirSync(TEMP_CODES_DIR);
if (!fs.existsSync(SISA_DIR)) fs.mkdirSync(SISA_DIR);

function loadDatabase() {
    if (fs.existsSync(DB_FILE)) {
        try { 
            const data = JSON.parse(fs.readFileSync(DB_FILE));
            users = data.users || {};
            botSettings = data.settings || { validGroupId: null };
            for (let id in users) {
                if (typeof users[id] === 'string') users[id] = { apiKey: users[id] };
            }
        } catch (e) { users = {}; }
    }
    
    // Load codes from folder
    codes = [];
    const files = fs.readdirSync(TEMP_CODES_DIR).filter(f => f.endsWith('.json')).sort();
    for (const file of files) {
        try {
            const batch = JSON.parse(fs.readFileSync(path.join(TEMP_CODES_DIR, file)));
            batch._filename = file;
            codes.push(batch);
        } catch (e) {}
    }
}

function saveDatabase() {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users, settings: botSettings }, null, 2));
}

function saveBatch(batchData) {
    const filename = `batch_${Date.now()}_${Math.floor(Math.random() * 1000)}.json`;
    fs.writeFileSync(path.join(TEMP_CODES_DIR, filename), JSON.stringify(batchData, null, 2));
    batchData._filename = filename;
    codes.push(batchData);
}

function updateBatch(batchData) {
    const filePath = path.join(TEMP_CODES_DIR, batchData._filename);
    if (batchData.codes.length === 0) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        codes = codes.filter(b => b._filename !== batchData._filename);
    } else {
        fs.writeFileSync(filePath, JSON.stringify(batchData, null, 2));
    }
}

function deleteBatch(batchData) {
    const filePath = path.join(TEMP_CODES_DIR, batchData._filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    codes = codes.filter(b => b._filename !== batchData._filename);
}

loadDatabase();

// Helper to take N codes from a user's assigned type pool (shorthand for /kode)
function takeCodes(count, type) {
    return takeCodesFiltered(count, type || 'a');
}

// Helper to count global stock by type
function countStockByType() {
    let stockA = 0, stockB = 0;
    for (const batch of codes) {
        const t = batch.type || 'a';
        if (t === 'a') stockA += batch.codes.length;
        else if (t === 'b') stockB += batch.codes.length;
    }
    return { stockA, stockB, total: stockA + stockB };
}

// Helper to take N codes from global pool filtered by type (a/b)
function takeCodesFiltered(count, type) {
    let result = [];

    for (const batch of codes) {
        if (result.length >= count) break;
        const batchType = batch.type || 'a'; // legacy default
        if (batchType !== type) continue;

        const remaining = count - result.length;
        const selected = [];
        const kept = [];

        for (const code of batch.codes) {
            if (selected.length < remaining) {
                selected.push(code);
            } else {
                kept.push(code);
            }
        }

        if (selected.length > 0) {
            result.push(...selected);
            batch.codes = kept;
            if (batch.messageId && botSettings.validGroupId) {
                bot.telegram.deleteMessage(botSettings.validGroupId, batch.messageId).catch(() => {});
                batch.messageId = null;
            }
            updateBatch(batch);
        }
    }

    return result;
}

async function sendCodesAndRelay(ctx, targetChatId, takenCodes, originOrderInfo = "") {
    if (takenCodes.length === 0) return;

    const count = takenCodes.length;
    const dispenseId = Date.now().toString();
    dispenseTracking.set(dispenseId, takenCodes);

    const content = `<b>🎫 KODE (${count})</b>\n<pre>${takenCodes.join('\n')}</pre>`;

    const msg = await ctx.telegram.sendMessage(targetChatId, content, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('↩️ Kembalikan', `return_${dispenseId}`)]])
    });

    // Auto-delete setelah 10 menit
    setTimeout(() => {
        ctx.telegram.deleteMessage(targetChatId, msg.message_id).catch(() => {});
        dispenseTracking.delete(dispenseId);
    }, 10 * 60 * 1000);

    writeLog(`Kode terkirim → ${ctx.from.first_name} (${ctx.from.id}) | ${count} kode`, 'OK');
    if (botSettings.validGroupId) {
        ctx.telegram.sendMessage(botSettings.validGroupId, `📤 <b>Kode Terkirim</b>\n👤 ${ctx.from.first_name} | 🎫 ${count} kode`, { parse_mode: 'HTML' }).catch(() => {});
    }
}

function saveUser(userId, data) {
    users[userId] = { ...(users[userId] || {}), ...data };
    saveDatabase();
}

function getUser(userId) {
    return users[userId] || {};
}

// --- UTILS: LOGGER ---
function logServer(userId, msg) {
    const time = new Date().toLocaleTimeString('id-ID', { hour12: false });
    console.log(`[${time}] [User: ${userId}] ${msg}`);
}

// --- API WRAPPER ---
async function apiRequest(endpoint, params = {}, baseUrl = BASE_URL_V2) {
    const logParams = { ...params };
    if (logParams.api_key) logParams.api_key = '***';
    
    writeLog(`${endpoint} | ${JSON.stringify(logParams)}`, 'REQ');

    try {
        const response = await axios.get(`${baseUrl}${endpoint}`, { 
            params,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
        });
        
        if (typeof response.data === 'string' && response.data.includes('<html')) {
            writeLog(`HTML response from ${endpoint}`, 'ERR');
            return { success: false, message: 'Server Error (HTML)' };
        }

        if (!response.data.success) {
            writeLog(`${endpoint} → ${JSON.stringify(response.data)}`, 'FAIL');
        } else {
            writeLog(`${endpoint} → success`, 'OK');
        }

        return response.data;
    } catch (error) {
        writeLog(`${endpoint} → ${error.message}`, 'ERR');
        return { success: false, message: 'Connection Error' };
    }
}

// --- FUNGSI AUTO-CHECK OTP + AUTO DISPENSE CODES ---
async function startAutoCheck(ctx, orderId, number, apiKey, orderMessageId, originChatId, userId, baseUrl = BASE_URL_V2) {
    let attempts = 0;
    const maxAttempts = 1028; 
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

    writeLog(`Auto-Check dimulai → OrderID: ${orderId}`, 'ORDER');

    while (attempts < maxAttempts) {
        await delay(7000); 
        const res = await apiRequest('/sms.php', { api_key: apiKey, id: orderId }, baseUrl);

        if (res.success && res.data?.otp) {
            const rawOtp = res.data.otp.toString().toLowerCase();

            if (rawOtp.includes('menunggu') || rawOtp.includes('waiting') || rawOtp.includes('proses')) {
                // Keep waiting
            } else {
                const maskedNumber = number.length > 7 ? number.substring(0, 4) + 'xxxx' + number.slice(-4) : number;
                
                // --- OTP RECEIVED ---
                const otpId = Date.now().toString();
                otpTracking.set(otpId, res.data.otp);

                writeLog(`OTP diterima → ${orderId} | ${maskedNumber}`, 'OTP');
                const otpMsg = await ctx.telegram.sendMessage(originChatId,
                    `🔑 *OTP DITERIMA*\n` +
                    `━━━━━━━━━━━━━━━━━━━━\n` +
                    `• Nomor : \`${maskedNumber}\`\n` +
                    `• OTP   : \`${res.data.otp}\``, { 
                    parse_mode: 'Markdown',
                    ...Markup.inlineKeyboard([[Markup.button.callback('📋 Salin OTP', `copyotp_${otpId}`)]])
                });
                
                setTimeout(() => {
                    ctx.telegram.deleteMessage(originChatId, otpMsg.message_id).catch(() => {});
                    otpTracking.delete(otpId);
                }, 10 * 60 * 1000);

                if (orderMessageId) ctx.telegram.deleteMessage(userId, orderMessageId).catch(() => {});
                return; 
            }
        } 
        
        const msg = (res.message || "").toLowerCase();
        if (msg.includes('cancel') || msg.includes('tidak ditemukan') || msg.includes('tidak ada') || res.code === 404) {
            writeLog(`Auto-Check berhenti → ${orderId}: ${res.message || 'Not Found'}`, 'WARN');
            if (orderMessageId) ctx.telegram.deleteMessage(userId, orderMessageId).catch(() => {});
            return;
        }
        attempts++;
    }

    writeLog(`Auto-Cancel → ${orderId}`, 'WARN');
    await apiRequest('/cancel.php', { api_key: apiKey, id: orderId }, baseUrl);
    if (orderMessageId) ctx.telegram.deleteMessage(userId, orderMessageId).catch(() => {});
    await ctx.telegram.sendMessage(originChatId,
        `⏱ *ORDER EXPIRED*\n\n• Order ID: \`${orderId}\`\n• Status: _Auto-cancelled by system_`,
        { parse_mode: 'Markdown' });
}

// --- MENU ---
bot.telegram.deleteMyCommands().then(() => {
    bot.telegram.setMyCommands([
        { command: 'start', description: 'Start Bot' },
        { command: 'setkey', description: 'Setup API Key' },
        { command: 'kode', description: 'Ambil kode sesuai pool kamu (e.g., /kode 5)' },
        { command: 'filter', description: 'Upload kode ke pool (e.g., /filter 300 a)' },
        { command: 'saldo', description: 'Wallet Balance' },
        { command: 'stock', description: 'Monitor Stock' },
        { command: 'order', description: 'Order Number (v2) — e.g. /order 3' },
        { command: 'orderv1', description: 'Order Number (v1) — e.g. /orderv1 3' },
        { command: 'set', description: 'Assign user ke pool (e.g., /set a 123456)' },
        { command: 'id', description: 'Cek Telegram ID kamu' },
        { command: 'setgroup', description: 'Group Configuration' },
        { command: 'logs', description: 'System Logs' }
    ]);
});

// --- REUSABLE EXTRACTION LOGIC ---
async function extractAndSaveCodes(ctx, text, isManual = false) {
    // Regex smarter extraction: DA followed by 8 alphanumeric chars (total 10 digits as requested)
    const regex = /DA[A-Z0-9]{8}/gi;
    const matches = text.match(regex);
    
    if (!matches) {
        if (isManual) return ctx.reply('» Status: No valid DA codes found.');
        return;
    }

    const allExistingCodes = codes.reduce((acc, batch) => acc.concat(batch.codes), []);
    const uniqueCodes = [...new Set(matches.map(c => c.toUpperCase()))].filter(c => !allExistingCodes.includes(c));
    
    if (uniqueCodes.length === 0) {
        if (isManual) return ctx.reply('» Status: All codes are already in stock.');
        return;
    }
    for (let i = 0; i < uniqueCodes.length; i += 10) {
        const currentBatch = uniqueCodes.slice(i, i + 10);
        let msgId = null;
        
        // If it's manual /atur, we might still want to send it to the group for visibility/backup,
        // but if it's already FROM the group, sending it back would be redundant.
        // However, the user flow seems to be: Codes posted in group -> Bot captures -> Bot deletes from group.
        if (botSettings.validGroupId && isManual) {
            try {
                const batchMsg = await ctx.telegram.sendMessage(botSettings.validGroupId, currentBatch.join('\n'));
                msgId = batchMsg.message_id;
            } catch (err) {}
        }
        
        saveBatch({ codes: currentBatch, messageId: msgId });
    }
    
    const stokTotal = codes.reduce((acc, b) => acc + b.codes.length, 0);
    writeLog(`Ekstrak kode → ${uniqueCodes.length} baru | total: ${stokTotal}`, 'OK');
    const replyTxt =
        `✅ *KODE TERSIMPAN*\n` +
        `• Baru   : \`${uniqueCodes.length}\`\n` +
        `• Total  : \`${stokTotal}\``;
    
    if (isManual) {
        ctx.reply(replyTxt, { parse_mode: 'Markdown' });
    } else {
        ctx.reply(replyTxt, { parse_mode: 'Markdown' }).then(m => setTimeout(() => ctx.deleteMessage(m.message_id).catch(() => {}), 5000));
        ctx.deleteMessage().catch(() => {});
    }
}

// --- MIDDLEWARE: GROUP MEMBERSHIP CHECK ---
bot.use(async (ctx, next) => {
    if (!botSettings.validGroupId) return next();
    if (ctx.chat.type !== 'private') return next(); // Allow in groups for extraction
    
    // Only check commands/actions in private
    if (ctx.message && ctx.message.text && ctx.message.text.startsWith('/') || ctx.callbackQuery) {
        try {
            const member = await ctx.telegram.getChatMember(botSettings.validGroupId, ctx.from.id);
            const isMember = ['creator', 'administrator', 'member'].includes(member.status);
            
            if (!isMember) {
                return ctx.reply('🔒 *AKSES DITOLAK*\n_Bot ini hanya untuk anggota grup resmi._', { parse_mode: 'Markdown' });
            }
        } catch (err) {
            writeLog(`Membership check error: ${err.message}`, 'ERR');
            return ctx.reply('🔒 *AKSES DITOLAK*\n_Bergabunglah ke grup resmi untuk menggunakan bot ini._', { parse_mode: 'Markdown' });
        }
    }
    return next();
});

// --- HANDLERS ---
bot.start((ctx) => {
    const userId = ctx.from.id;
    const { codeType } = getUser(userId);
    const assignedType = codeType || '-';
    const { stockA, stockB, total } = countStockByType();
    const text =
        `🤖 *GARAPAN BOT*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `📦 *STOK KODE (GLOBAL)*\n` +
        `  • Pool A  : \`${stockA}\`\n` +
        `  • Pool B  : \`${stockB}\`\n` +
        `  • Total   : \`${total}\`\n\n` +
        `🔑 *TYPE KAMU* : \`${assignedType.toUpperCase()}\`\n\n` +
        `⚡ *PERINTAH*\n` +
        `  • /kode\n` +
        `  • /filter\n` +
        `  • /set\n` +
        `  • /id\n` +
        `  • /order\n` +
        `  • /orderv1\n` +
        `  • /saldo\n` +
        `  • /stock\n` +
        `  • /logs`;
    ctx.reply(text, { parse_mode: 'Markdown' });
    writeLog(`/start → ${ctx.from.first_name} (${userId})`, 'USER');
});

bot.command('setkey', async (ctx) => {
    const userId = ctx.from.id;
    const msg = ctx.message.text.split(' ');
    if (msg.length < 2) return ctx.reply('❌ *Usage:* `/setkey YOUR_API_KEY`', { parse_mode: 'Markdown' });

    users[userId] = { ...users[userId], apiKey: msg[1] };
    saveDatabase();
    writeLog(`setkey → ${ctx.from.first_name} (${userId})`, 'USER');
    ctx.reply('✅ *API Key berhasil disimpan.*', { parse_mode: 'Markdown' });
});

bot.command('setgroup', (ctx) => {
    if (ctx.chat.type === 'private') return ctx.reply('❌ Jalankan perintah ini di dalam *GROUP*.', { parse_mode: 'Markdown' });
    botSettings.validGroupId = ctx.chat.id;
    saveDatabase();
    writeLog(`setgroup → ${ctx.chat.id}`, 'OK');
    ctx.reply(`✅ *Group berhasil dikonfigurasi.*\n🆔 ID: \`${ctx.chat.id}\``, { parse_mode: 'Markdown' });
});

bot.command('id', (ctx) => {
    const target = ctx.message.reply_to_message;
    if (target) {
        const u = target.from;
        ctx.reply(
            `🔑 *TELEGRAM ID*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `• Nama    : ${u.first_name}${u.last_name ? ' ' + u.last_name : ''}\n` +
            `• Username: ${u.username ? '@' + u.username : '-'}\n` +
            `• ID      : \`${u.id}\``,
            { parse_mode: 'Markdown' }
        );
    } else {
        const u = ctx.from;
        ctx.reply(
            `🔑 *ID KAMU*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `• Nama    : ${u.first_name}${u.last_name ? ' ' + u.last_name : ''}\n` +
            `• Username: ${u.username ? '@' + u.username : '-'}\n` +
            `• ID      : \`${u.id}\``,
            { parse_mode: 'Markdown' }
        );
    }
    writeLog(`/id → ${ctx.from.first_name} (${ctx.from.id})`, 'USER');
});

// (Manual /atur removed as requested)

// (Moved to bottom to prevent command blocking)

bot.command('kode', async (ctx) => {
    const userId = ctx.from.id;
    const args = ctx.message.text.split(' ');
    let count = parseInt(args[1]) || 10;

    const { codeType } = getUser(userId);
    if (!codeType) return ctx.reply(`❌ *Kamu belum di-assign ke pool manapun.*\n_Hubungi admin untuk di-set via /set a/b [userId]_`, { parse_mode: 'Markdown' });

    const { stockA, stockB } = countStockByType();
    const available = codeType === 'a' ? stockA : stockB;
    if (available === 0) return ctx.reply(`📭 *Stok Pool ${codeType.toUpperCase()} kosong.*`, { parse_mode: 'Markdown' });

    const taken = takeCodesFiltered(count, codeType);
    if (taken.length === 0) return ctx.reply(`📭 *Stok Pool ${codeType.toUpperCase()} kosong.*`, { parse_mode: 'Markdown' });

    writeLog(`/kode ${count} [${codeType.toUpperCase()}] → ${ctx.from.first_name} (${userId})`, 'USER');
    await sendCodesAndRelay(ctx, ctx.chat.id, taken);
});



bot.command('saldo', async (ctx) => {
    const userId = ctx.from.id;
    const { apiKey } = getUser(userId);
    if (!apiKey) return ctx.reply('❌ Gunakan `/setkey` terlebih dahulu.', { parse_mode: 'Markdown' });

    const res = await apiRequest('/balance.php', { api_key: apiKey });
    if (res.success) {
        ctx.reply(
            `💰 *SALDO*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `• Saldo : \`IDR ${res.data.saldo.toLocaleString('id-ID')}\`\n` +
            `• Status : 🟢 Aktif`,
            { parse_mode: 'Markdown' }
        );
    } else {
        ctx.reply(`❌ *Gagal cek saldo:* ${res.message || 'System error'}`, { parse_mode: 'Markdown' });
    }
});

bot.command('stock', async (ctx) => {
    const userId = ctx.from.id;
    const { apiKey } = getUser(userId);
    if (!apiKey) return ctx.reply('❌ Gunakan `/setkey` terlebih dahulu.', { parse_mode: 'Markdown' });

    const processingStock = await ctx.reply(`⏳ _Mengecek stok v1 & v2..._`, { parse_mode: 'Markdown' });

    try {
        const [resV1, resV2] = await Promise.all([
            apiRequest('/layanan.php', { negara: '6' }, BASE_URL_V1),
            apiRequest('/layanan.php', { negara: '6' }, BASE_URL_V2)
        ]);

        let output = `📊 *STOK NOMOR WA — INDONESIA*\n` +
                     `━━━━━━━━━━━━━━━━━━━━\n\n`;

        if (resV2['6'] && resV2['6']['wa']) {
            const wa2 = resV2['6']['wa'];
            output += `📡 *Version 2* (Axis/XL)\n`;
            output += `  • Harga : \`IDR ${wa2.harga}\`\n`;
            output += `  • Stok  : \`${wa2.stok} lines\`\n\n`;
        } else {
            output += `📡 *Version 2*: ❌ Gagal fetch.\n\n`;
        }

        if (resV1['6'] && resV1['6']['wa']) {
            const wa1 = resV1['6']['wa'];
            output += `📡 *Version 1* (Axis Heritage)\n`;
            output += `  • Harga : \`IDR ${wa1.harga}\`\n`;
            output += `  • Stok  : \`${wa1.stok} lines\``;
        } else {
            output += `📡 *Version 1*: ❌ Gagal fetch.`;
        }

        await ctx.telegram.editMessageText(ctx.chat.id, processingStock.message_id, null, output, { parse_mode: 'Markdown' }).catch(() => {
            ctx.reply(output, { parse_mode: 'Markdown' });
        });
    } catch (e) {
        await ctx.telegram.editMessageText(ctx.chat.id, processingStock.message_id, null, `❌ *Gagal mengambil data stok.*`, { parse_mode: 'Markdown' }).catch(() => {});
    }
});

// --- DATA ORDER (FIXED: INDO, WHATSAPP, AXIS) ---
const FIXED_COUNTRY = '6'; 
const FIXED_SERVICE = 'wa';
const FIXED_OPERATOR = 'any'; // Random/any operator

bot.command('order', async (ctx) => {
    const userId = ctx.from.id;
    const { apiKey } = getUser(userId);
    if (!apiKey) return ctx.reply('❌ Gunakan `/setkey` terlebih dahulu.', { parse_mode: 'Markdown' });

    const args = ctx.message.text.split(' ');
    const count = Math.min(Math.max(parseInt(args[1]) || 1, 1), 10); // min 1, max 10

    const processingMsg = await ctx.reply(`⏳ _Memproses ${count} order v2..._`, { parse_mode: 'Markdown' });
    writeLog(`/order ${count} → ${ctx.from.first_name} (${userId})`, 'ORDER');

    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < count; i++) {
        const res = await apiRequest('/order.php', { 
            api_key: apiKey, 
            negara: '6', 
            layanan: 'wa', 
            operator: 'any' 
        }, BASE_URL_V2);

        if (res.success || res.data?.number) {
            const { order_id, number } = res.data;
            const subMsg = await ctx.telegram.sendMessage(userId,
                `📦 *ORDER BERHASIL — v2* (${i + 1}/${count})\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `• Nomor    : \`${number}\`\n` +
                `• Order ID : \`${order_id}\`\n` +
                `• Provider : Axis/XL\n\n` +
                `⏳ _Menunggu OTP..._`, {
                parse_mode: 'Markdown',
                ...Markup.inlineKeyboard([[Markup.button.callback('❌ Batalkan Order', `cancel_${order_id}`)]])
            });
            writeLog(`Order v2 berhasil (${i + 1}/${count}) → ${order_id} | ${number}`, 'ORDER');
            successCount++;
            startAutoCheck(ctx, order_id, number, apiKey, subMsg.message_id, ctx.chat.id, userId, BASE_URL_V2);
        } else {
            writeLog(`Order v2 gagal (${i + 1}/${count}) → ${res.message}`, 'FAIL');
            failCount++;
            await ctx.telegram.sendMessage(userId,
                `❌ *ORDER GAGAL — v2* (${i + 1}/${count})\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `• Alasan : ${res.message || 'Unknown'}\n` +
                `• Layanan: WhatsApp`,
                { parse_mode: 'Markdown' }
            );
        }
    }

    const summaryText = count === 1
        ? (successCount ? `✅ _Order terkirim ke pesan pribadi._` : `❌ _Order gagal. Coba /orderv1 sebagai alternatif._`)
        : `📊 _Selesai: ${successCount} berhasil, ${failCount} gagal dari ${count} order._`;

    await ctx.telegram.editMessageText(ctx.chat.id, processingMsg.message_id, null, summaryText, { parse_mode: 'Markdown' }).catch(() => {
        ctx.reply(summaryText, { parse_mode: 'Markdown' });
    });
});

bot.command('orderv1', async (ctx) => {
    const userId = ctx.from.id;
    const { apiKey } = getUser(userId);
    if (!apiKey) return ctx.reply('❌ Gunakan `/setkey` terlebih dahulu.', { parse_mode: 'Markdown' });

    const args = ctx.message.text.split(' ');
    const count = Math.min(Math.max(parseInt(args[1]) || 1, 1), 10); // min 1, max 10

    const processingMsg = await ctx.reply(`⏳ _Memproses ${count} order v1..._`, { parse_mode: 'Markdown' });
    writeLog(`/orderv1 ${count} → ${ctx.from.first_name} (${userId})`, 'ORDER');

    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < count; i++) {
        const res = await apiRequest('/order.php', { 
            api_key: apiKey, 
            negara: '6', 
            layanan: 'wa', 
            operator: 'any' 
        }, BASE_URL_V1);

        if (res.success || res.data?.number) {
            const { order_id, number } = res.data;
            const subMsg = await ctx.telegram.sendMessage(userId,
                `📦 *ORDER BERHASIL — v1* (${i + 1}/${count})\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `• Nomor    : \`${number}\`\n` +
                `• Order ID : \`${order_id}\`\n` +
                `• Provider : Axis Heritage\n\n` +
                `⏳ _Menunggu OTP..._`, {
                parse_mode: 'Markdown',
                ...Markup.inlineKeyboard([[Markup.button.callback('❌ Batalkan Order', `cancelv1_${order_id}`)]])
            });
            writeLog(`Order v1 berhasil (${i + 1}/${count}) → ${order_id} | ${number}`, 'ORDER');
            successCount++;
            startAutoCheck(ctx, order_id, number, apiKey, subMsg.message_id, ctx.chat.id, userId, BASE_URL_V1);
        } else {
            writeLog(`Order v1 gagal (${i + 1}/${count}) → ${res.message}`, 'FAIL');
            failCount++;
            await ctx.telegram.sendMessage(userId,
                `❌ *ORDER GAGAL — v1* (${i + 1}/${count})\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `• Alasan : ${res.message || 'Unknown'}\n` +
                `• Layanan: WhatsApp`,
                { parse_mode: 'Markdown' }
            );
        }
    }

    const summaryText = count === 1
        ? (successCount ? `✅ _Order terkirim ke pesan pribadi._` : `❌ _Order gagal._`)
        : `📊 _Selesai: ${successCount} berhasil, ${failCount} gagal dari ${count} order._`;

    await ctx.telegram.editMessageText(ctx.chat.id, processingMsg.message_id, null, summaryText, { parse_mode: 'Markdown' }).catch(() => {
        ctx.reply(summaryText, { parse_mode: 'Markdown' });
    });
});

bot.action(/cancelv1_(\d+)/, async (ctx) => {
    const orderId = ctx.match[1];
    const { apiKey } = getUser(ctx.from.id);
    const res = await apiRequest('/cancel.php', { api_key: apiKey, id: orderId }, BASE_URL_V1);
    if (res.success) {
        writeLog(`Order v1 dibatalkan → ${orderId}`, 'WARN');
        ctx.deleteMessage().catch(() => {});
        ctx.answerCbQuery(`✅ Order dibatalkan`);
    } else ctx.answerCbQuery(`❌ Gagal membatalkan`);
});


bot.command('logs', async (ctx) => {
    try {
        if (!fs.existsSync(LOG_FILE)) return ctx.reply('📋 *Belum ada log.*', { parse_mode: 'Markdown' });
        
        const logs = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
        const lastLogs = logs.slice(-20).join('\n');
        
        ctx.reply(`📋 *SYSTEM LOGS*\n\`\`\`\n${lastLogs}\n\`\`\``, { parse_mode: 'Markdown' });
    } catch (e) {
        ctx.reply('❌ *Gagal membaca log.*', { parse_mode: 'Markdown' });
    }
});






// --- HELPER: PROCESS FILTER FILE ---
// targetUserId: optional, override ctx.from.id (used by /set command)
async function processFilterFile(ctx, fileId, batchCount, type, targetUserId = null) {
    try {
        const userId = targetUserId ? targetUserId.toString() : ctx.from.id.toString();

        // Download file
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const response = await axios.get(fileLink.href, { responseType: 'text' });
        const fileText = response.data;

        // Extract kode dari file
        const regex = /DA[A-Z0-9]{8}/gi;
        const matches = fileText.match(regex);

        if (!matches || matches.length === 0) {
            return ctx.reply('» Tidak ada kode DA yang valid ditemukan di file.');
        }

        // Unique codes dari file (exclude yang sudah ada di stok user ini)
        const allExisting = codes
            .filter(b => b.userId === userId && b.type === type)
            .reduce((acc, b) => acc.concat(b.codes), []);
        const uniqueCodes = [...new Set(matches.map(c => c.toUpperCase()))].filter(c => !allExisting.includes(c));

        if (uniqueCodes.length === 0) {
            return ctx.reply('» Status: Semua kode sudah ada di stok kamu.');
        }

        if (uniqueCodes.length < batchCount) {
            return ctx.reply(`» Kode valid di file hanya ${uniqueCodes.length}, tidak cukup untuk diambil ${batchCount}.`);
        }

        // Shuffle acak (Fisher-Yates)
        const shuffled = [...uniqueCodes];
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }

        // Ambil N kode untuk batch
        const batchCodes = shuffled.slice(0, batchCount);
        const remainingCodes = shuffled.slice(batchCount);

        // Simpan batch ke stok milik user, tipe sesuai arg
        for (let i = 0; i < batchCodes.length; i += 10) {
            const chunk = batchCodes.slice(i, i + 10);
            saveBatch({ codes: chunk, messageId: null, userId, type });
        }

        const { stockA, stockB } = countStockByType(userId);
        const typeLabel = type === 'a' ? 'A' : 'B';
        const userStock = type === 'a' ? stockA : stockB;

        writeLog(`Filter selesai → ${ctx.from.first_name} | Kode ${typeLabel}: +${batchCodes.length} | Total stok ${typeLabel}: ${userStock}`, 'OK');

        // Simpan sisa ke folder sisa/ & kirim ke chat sebagai file
        if (remainingCodes.length > 0) {
            const sisaFileName = `sisa_${type}_${Date.now()}.txt`;
            const sisaFilePath = path.join(SISA_DIR, sisaFileName);
            fs.writeFileSync(sisaFilePath, remainingCodes.join('\n'));
            writeLog(`Sisa kode disimpan → ${sisaFilePath} (${remainingCodes.length} kode)`, 'OK');

            // Kirim file sisa ke chat
            await ctx.replyWithDocument(
                { source: sisaFilePath, filename: sisaFileName },
                { caption: `✅ *Filter selesai.* Sisa: \`${remainingCodes.length}\` kode.`, parse_mode: 'Markdown' }
            );
        } else {
            ctx.reply(`✅ *Filter selesai.*`, { parse_mode: 'Markdown' });
        }



    } catch (err) {
        writeLog(`Filter error: ${err.message}`);
        ctx.reply(`» Error saat memproses file: ${err.message}`);
    }
}

// --- COMMAND: /filter ---
bot.command('filter', async (ctx) => {
    const args = ctx.message.text.split(' ');
    const batchCount = parseInt(args[1]);
    const type = (args[2] || '').toLowerCase();

    if (!batchCount || batchCount <= 0 || !['a', 'b'].includes(type)) {
        return ctx.reply(
            `❌ *Usage:* \`/filter 300 a\` atau \`/filter 300 b\`\n` +
            `• \`a\` = masuk ke Stok A kamu\n` +
            `• \`b\` = masuk ke Stok B kamu\n` +
            `Lalu kirim file dalam 60 detik, atau kirim file dengan caption \`/filter 300 a\``,
            { parse_mode: 'Markdown' }
        );
    }

    // Jika ada dokumen yang dilampirkan bersamaan
    if (ctx.message.document) {
        return processFilterFile(ctx, ctx.message.document.file_id, batchCount, type);
    }

    // Tidak ada file, tunggu file dari user
    const userId = ctx.from.id;
    const existing = filterSessions.get(userId);
    if (existing) clearTimeout(existing.timeout);

    const timeout = setTimeout(() => {
        filterSessions.delete(userId);
    }, 60 * 1000);

    filterSessions.set(userId, { batchCount, type, timeout });

    const typeLabel = type === 'a' ? 'A' : 'B';
    const waitMsg = await ctx.reply(
        `» Siap! Sekarang kirimkan file kode dalam *60 detik*.\n• Akan diambil *${batchCount} kode* secara acak ke *Stok ${typeLabel}* kamu.`,
        { parse_mode: 'Markdown' }
    );

    setTimeout(() => ctx.telegram.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {}), 60 * 1000);
});

// --- LISTENER: Dokumen untuk /filter & /set ---
bot.on('document', async (ctx) => {
    const userId = ctx.from.id;
    const caption = ctx.message.caption || '';

    // Mode 1: Caption berisi /filter N [a|b]
    const captionMatch = caption.match(/^\/filter\s+(\d+)\s+(a|b)/i);
    if (captionMatch) {
        const batchCount = parseInt(captionMatch[1]);
        const type = captionMatch[2].toLowerCase();
        return processFilterFile(ctx, ctx.message.document.file_id, batchCount, type);
    }

    // Mode 2: Ada sesi aktif /filter
    if (filterSessions.has(userId)) {
        const { batchCount, type, timeout } = filterSessions.get(userId);
        clearTimeout(timeout);
        filterSessions.delete(userId);
        return processFilterFile(ctx, ctx.message.document.file_id, batchCount, type);
    }

    // Mode 3: Ada sesi aktif /set (assign ke user lain)
    if (setSessions.has(userId)) {
        const { batchCount, type, targetUserId, timeout } = setSessions.get(userId);
        clearTimeout(timeout);
        setSessions.delete(userId);
        return processFilterFile(ctx, ctx.message.document.file_id, batchCount, type, targetUserId);
    }
});

// --- COMMAND: /set ---
bot.command('set', async (ctx) => {
    const ADMIN_ID = 6726423168;
    if (ctx.from.id !== ADMIN_ID) return ctx.reply('🔒 *Akses ditolak.*', { parse_mode: 'Markdown' });
    const args = ctx.message.text.split(' ');
    const type = (args[1] || '').toLowerCase();
    const targetUserId = args[2];

    if (!['a', 'b'].includes(type) || !targetUserId || !/^\d+$/.test(targetUserId)) {
        return ctx.reply(
            `❌ *Usage:* \`/set a [userId]\` atau \`/set b [userId]\`\n\n` +
            `Contoh: \`/set a 123456789\`\n` +
            `• \`a\` = assign user ke *Pool A*\n` +
            `• \`b\` = assign user ke *Pool B\``,
            { parse_mode: 'Markdown' }
        );
    }

    saveUser(targetUserId, { codeType: type });
    const typeLabel = type === 'a' ? 'A' : 'B';
    writeLog(`/set → user ${targetUserId} di-assign ke Pool ${typeLabel} oleh ${ctx.from.first_name} (${ctx.from.id})`, 'USER');
    ctx.reply(
        `✅ *User \`${targetUserId}\` berhasil di-set ke Pool ${typeLabel}*\n` +
        `Sekarang /kode mereka akan mengambil dari *Pool ${typeLabel}*.`,
        { parse_mode: 'Markdown' }
    );
});

bot.action(/return_(\d+)/, async (ctx) => {
    const dispenseId = ctx.match[1];
    const takenCodes = dispenseTracking.get(dispenseId);
    
    if (!takenCodes) return ctx.answerCbQuery('⏰ Sesi kadaluarsa atau sudah dikembalikan.', { show_alert: true });

    saveBatch({ codes: takenCodes, messageId: null });
    dispenseTracking.delete(dispenseId);

    try {
        await ctx.deleteMessage();
        writeLog(`Kode dikembalikan → ${ctx.from.first_name} | ${takenCodes.length} kode`, 'OK');
        ctx.answerCbQuery(`✅ ${takenCodes.length} kode dikembalikan ke stok.`);
        
        if (botSettings.validGroupId) {
            ctx.telegram.sendMessage(
                botSettings.validGroupId,
                `↩️ <b>Kode Dikembalikan</b>\n👤 ${ctx.from.first_name} | 🎫 ${takenCodes.length} kode`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }
    } catch (e) {}
});

bot.action(/cancel_(\d+)/, async (ctx) => {
    const orderId = ctx.match[1];
    const { apiKey } = getUser(ctx.from.id);
    const res = await apiRequest('/cancel.php', { api_key: apiKey, id: orderId });
    if (res.success) {
        writeLog(`Order dibatalkan → ${orderId}`, 'WARN');
        ctx.deleteMessage().catch(() => {});
        ctx.answerCbQuery(`✅ Order berhasil dibatalkan`);
    } else ctx.answerCbQuery(`❌ Gagal membatalkan order`);
});

// Auto-Listener for Group (Move here to avoid swallowing commands)
bot.on('text', async (ctx) => {
    if (ctx.message.text.startsWith('/')) return; // Ignore commands
    if (ctx.chat.id === botSettings.validGroupId) {
        await extractAndSaveCodes(ctx, ctx.message.text, false);
    }
});

bot.action(/copyotp_(.+)/, async (ctx) => {
    const otpId = ctx.match[1];
    const otp = otpTracking.get(otpId);
    
    if (!otp) return ctx.answerCbQuery('⚠️ Log expired', { show_alert: true });

    await ctx.reply(`\`${otp}\``, { parse_mode: 'Markdown' });
    ctx.answerCbQuery('Copied to chat');
});

bot.launch();
console.log(`\x1b[32m\x1b[1m`);
console.log(`  ██╗  ██╗ █████╗ ███╗   ██╗███████╗`);
console.log(`  ██║  ██║██╔══██╗████╗  ██║╚══███╔╝`);
console.log(`  ███████║███████║██╔██╗ ██║  ███╔╝ `);
console.log(`  ██╔══██║██╔══██║██║╚██╗██║ ███╔╝  `);
console.log(`  ██║  ██║██║  ██║██║ ╚████║███████╗`);
console.log(`  ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚══════╝`);
console.log(`\x1b[0m`);
console.log(`\x1b[36m  🤖 Hanz\x1b[0m \x1b[2m— Auto Group Extractor Active\x1b[0m`);
console.log(`\x1b[2m  ────────────────────────────────\x1b[0m`);
