const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const fs = require("fs");
const path = require("path");

// --------------------- CONFIG ---------------------
const PREFIX = "!";              // ganti kalau mau prefix lain
const AUTOSAVE_INTERVAL = 30_000;

// --------------------- DATABASE (per grup) ---------------------
// Struktur:
// warnings = { [groupId]: { [userJid]: number } }
// antiLinkGroups = { [groupId]: boolean }
// cooldowns = { [`${userJid}_${groupId}`]: timestamp }
const warnings = {};
const antiLinkGroups = {};
const commandCooldowns = {};

// load JSON helper safe
function safeLoadJSON(file, fallback) {
    try {
        if (fs.existsSync(file)) {
            const raw = fs.readFileSync(file, "utf8");
            const data = JSON.parse(raw);
            return data && typeof data === "object" ? data : fallback;
        }
    } catch (e) {
        logGlobal(`⚠️ Gagal load ${file}: ${e.message}`);
    }
    return fallback;
}

// migrate old flat format -> per grup (backward compatible)
(function bootstrapData() {
    Object.assign(warnings, safeLoadJSON("warnings.json", {}));
    Object.assign(antiLinkGroups, safeLoadJSON("antilink.json", {}));
    // Jika warnings masih flat {user:count}, pindah ke "__GLOBAL__"
    const looksFlat = Object.values(warnings).every(v => typeof v === "number");
    if (looksFlat) {
        const migrated = { "__GLOBAL__": warnings };
        for (const k of Object.keys(warnings)) delete warnings[k];
        Object.assign(warnings, migrated);
        logGlobal("ℹ️ Migrasi warnings lama ke format per-grup.");
    }
})();

// --------------------- LOG FUNCTION ---------------------
if (!fs.existsSync("logs")) fs.mkdirSync("logs");

function logGlobal(text) {
    const timestamp = new Date().toISOString();
    const logText = `[${timestamp}] ${text}\n`;
    fs.appendFileSync("bot.log", logText);
    console.log(logText.trim());
}

function logGroup(groupId, text) {
    const ts = new Date();
    const day = ts.toISOString().split("T")[0];
    const filePath = path.join("logs", `${groupId}_${day}.log`);
    const logText = `[${ts.toISOString()}] ${text}\n`;
    fs.appendFileSync(filePath, logText);
}

// --------------------- SAVE DATA ---------------------
function saveData() {
    try {
        fs.writeFileSync("warnings.json", JSON.stringify(warnings, null, 2));
        fs.writeFileSync("antilink.json", JSON.stringify(antiLinkGroups, null, 2));
    } catch (e) {
        logGlobal(`❌ Gagal simpan data: ${e.message}`);
    }
}

// --------------------- AUTO SAVE PERIODIK ---------------------
setInterval(() => {
    saveData();
    logGlobal("💾 Data warnings & antiLink disimpan otomatis.");
}, AUTOSAVE_INTERVAL);

// --------------------- UTILITY ---------------------
function formatMention(jid) {
    return `@${jid.split("@")[0]}`;
}

function checkCooldown(userId, groupId, sec = 5) {
    const key = `${userId}_${groupId || "pv"}`;
    const now = Date.now();
    if (!commandCooldowns[key]) commandCooldowns[key] = 0;
    if (now - commandCooldowns[key] < sec * 1000) return true;
    commandCooldowns[key] = now;
    return false;
}

function getTextFromMessage(m) {
    // rangkum semua kemungkinan sumber teks
    return (
        m.message?.conversation ||
        m.message?.extendedTextMessage?.text ||
        m.message?.imageMessage?.caption ||
        m.message?.videoMessage?.caption ||
        m.message?.buttonsResponseMessage?.selectedButtonId ||
        m.message?.buttonsResponseMessage?.selectedDisplayText ||
        m.message?.listResponseMessage?.singleSelectReply?.selectedRowId ||
        m.message?.listResponseMessage?.title ||
        ""
    ).trim();
}

async function isUserAdmin(sock, groupId, userJid) {
    try {
        const meta = await sock.groupMetadata(groupId);
        const p = meta.participants.find(x => x.id === userJid);
        // Baileys: p.admin bisa "admin" atau "superadmin" (owner)
        return !!(p && (p.admin === "admin" || p.admin === "superadmin"));
    } catch (e) {
        logGlobal(`⚠️ Gagal cek admin (${groupId}): ${e.message}`);
        return false;
    }
}

async function getGroupParticipants(sock, groupId) {
    try {
        const meta = await sock.groupMetadata(groupId);
        return meta.participants.map(p => p.id);
    } catch (e) {
        logGlobal(`⚠️ Gagal ambil peserta grup: ${e.message}`);
        return [];
    }
}

// pastikan struktur warnings grup ada
function ensureGroupWarnings(groupId) {
    if (!warnings[groupId]) warnings[groupId] = {};
    return warnings[groupId];
}

// --------------------- BOT START ---------------------
async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState("session");
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false
    });

    // --------------------- CONNECTION ---------------------
    sock.ev.on("connection.update", (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) console.log("📌 Scan QR ini di WhatsApp lu:\n", qr);

        if (connection === "close") {
            const shouldReconnect = new Boom(lastDisconnect?.error).output.statusCode !== DisconnectReason.loggedOut;
            logGlobal(`Connection closed, reconnecting: ${shouldReconnect}`);
            if (shouldReconnect) startBot();
        } else if (connection === "open") {
            logGlobal("✅ Bot berhasil konek ke WhatsApp!");
        }
    });

    sock.ev.on("creds.update", saveCreds);

    // --------------------- MESSAGE HANDLER ---------------------
    sock.ev.on("messages.upsert", async ({ messages }) => {
        const m = messages?.[0];
        if (!m || !m.message) return;

        const from = m.key.remoteJid;
        const sender = m.key.participant || m.key.remoteJid;
        const isGroup = from.endsWith("@g.us");
        const body = getTextFromMessage(m);
        const lowerBody = body.toLowerCase();

        // siapkan struktur data per grup
        if (isGroup) ensureGroupWarnings(from);
        if (isGroup && typeof antiLinkGroups[from] !== "boolean") {
            // default off jika belum ada
            antiLinkGroups[from] = false;
        }

        // Cek admin aman
        const adminFlag = isGroup ? await isUserAdmin(sock, from, sender) : false;

        // --------------------- ANTI LINK ---------------------
        if (isGroup && antiLinkGroups[from] && body) {
            // blok semua URL (http/https) — bisa disesuaikan whitelist
            const linkRegex = /(https?:\/\/[^\s]+)/gi;
            if (linkRegex.test(body)) {
                if (!adminFlag) {
                    const gw = ensureGroupWarnings(from);
                    gw[sender] = (gw[sender] || 0) + 1;

                    await sock.sendMessage(from, {
                        text: `🚫 Maaf ${formatMention(sender)}, membagikan link tidak diperbolehkan di grup ini.\n⚠️ *Warning*: ${gw[sender]} dari 3`,
                        mentions: [sender]
                    });
                    saveData();
                    logGlobal(`⚠️ Warning user ${sender} (${gw[sender]}/3) di ${from}`);
                    logGroup(from, `⚠️ Warning user ${sender} (${gw[sender]}/3)`);

                    if (gw[sender] >= 3) {
                        await sock.sendMessage(from, {
                            text: `❌ ${formatMention(sender)} telah menerima 3 warning.\nAnda akan dikeluarkan dari grup demi menjaga ketertiban.`,
                            mentions: [sender]
                        });
                        try {
                            await sock.groupParticipantsUpdate(from, [sender], "remove");
                        } catch (e) {
                            await sock.sendMessage(from, { text: "⚠️ Gagal mengeluarkan anggota. Pastikan bot adalah admin." });
                            logGlobal(`❌ Gagal kick ${sender}: ${e.message}`);
                        }
                        logGlobal(`🚨 User ${sender} di-kick karena 3x warning`);
                        logGroup(from, `🚨 User ${sender} di-kick karena 3x warning`);
                        gw[sender] = 0;
                        saveData();
                    }
                } else {
                    // biarkan admin bebas share link
                }
            }
        }

        // --------------------- COMMANDS ---------------------
        const isCmd = lowerBody.startsWith(PREFIX);

        // Jika ini command di grup dan pengirim bukan admin -> cuekin aja (tidak membalas)
        if (isGroup && isCmd && !adminFlag) {
            // do nothing (silently ignore) to avoid bot being flagged/banned
            return;
        }

        // Minimal anti-spam (hanya cek kalau command dan admin)
        if (isCmd && checkCooldown(sender, from)) return;

        // handle command parsing
        if (isCmd) {
            const args = body.trim().split(/\s+/);
            const command = args[0].toLowerCase();

            // --- MENU (admin only in group; in pv anyone can use)
            if (command === `${PREFIX}menu`) {
                // If group and non-admin, would've been returned above already.
                const menuText = `
📌 *Menu Bot WhatsApp*
────────────────────
⚙️ System
> !ping → Test respon bot
> !menu → Lihat daftar command (admin-only di grup)

👮 Admin / Moderasi (hanya admin)
> !warn @user → Tambah warning
> !resetwarn @user → Hapus warning user
> !historywarn → Lihat warning grup
> !antilink on / !antilink off → Aktif/matikan anti-link
> !tagall → Tag semua anggota
> !dashboard → Statistik grup
> !kick @user → Kick member
> !add 62xxxxxxxx → Tambah nomor ke grup

📂 Lainnya
> Auto logging chat grup
> Auto save media (jika diimplementasi)
                `;
                await sock.sendMessage(from, { text: menuText }, { quoted: m });
                return;
            }

            // --- PING (bisa dipakai siapa aja di pv; di grup admin-only per setting above)
            if (command === `${PREFIX}ping`) {
                await sock.sendMessage(from, { text: "🏓 *Pong!* Bot online siap jalan." });
                logGlobal(`Command ${PREFIX}ping dari ${sender}`);
                if (isGroup) logGroup(from, `Command ${PREFIX}ping dari ${sender}`);
                return;
            }

            // --- ANTILINK ON/OFF
            if (command === `${PREFIX}antilink` && args[1]) {
                // only admin reaches here in groups due to earlier ignore
                const sub = args[1].toLowerCase();
                if (sub === "on") {
                    antiLinkGroups[from] = true;
                    saveData();
                    await sock.sendMessage(from, { text: "✅ Fitur *AntiLink* diaktifkan. Non-admin yang kirim link akan di-warning." });
                    logGlobal(`Admin ${sender} mengaktifkan AntiLink di ${from}`);
                    logGroup(from, `Admin ${sender} mengaktifkan AntiLink`);
                } else if (sub === "off") {
                    antiLinkGroups[from] = false;
                    saveData();
                    await sock.sendMessage(from, { text: "⚠️ Fitur *AntiLink* dimatikan." });
                    logGlobal(`Admin ${sender} mematikan AntiLink di ${from}`);
                    logGroup(from, `Admin ${sender} mematikan AntiLink`);
                } else {
                    await sock.sendMessage(from, { text: "⚙️ Gunakan: !antilink on / !antilink off" });
                }
                return;
            }

            // --- TAGALL
            if (command === `${PREFIX}tagall`) {
                const participants = await getGroupParticipants(sock, from);
                if (participants.length === 0) return;
                await sock.sendMessage(from, {
                    text: "📢 *Panggilan untuk semua anggota grup:*\n" + participants.map(p => formatMention(p)).join(" "),
                    mentions: participants
                });
                logGlobal(`Admin ${sender} menggunakan ${PREFIX}tagall di ${from}`);
                logGroup(from, `Admin ${sender} menggunakan ${PREFIX}tagall`);
                return;
            }

            // --- DASHBOARD
            if (command === `${PREFIX}dashboard`) {
                const participants = await getGroupParticipants(sock, from);
                const gw = ensureGroupWarnings(from);
                const totalWarnings = Object.values(gw).reduce((a, b) => a + (b || 0), 0);
                const antiLinkStatus = antiLinkGroups[from] ? "✅ Aktif" : "❌ Nonaktif";
                await sock.sendMessage(from, {
                    text: `📊 *Dashboard Grup:*\n\n👥 Jumlah anggota: ${participants.length}\n⚠️ Total warning (grup ini): ${totalWarnings}\n🔗 AntiLink: ${antiLinkStatus}`
                });
                logGlobal(`Admin ${sender} melihat dashboard di ${from}`);
                logGroup(from, `Admin ${sender} melihat dashboard`);
                return;
            }

            // --- WARN MANUAL
            if (command === `${PREFIX}warn`) {
                const ctx = m.message.extendedTextMessage?.contextInfo || {};
                const mentioned = ctx.mentionedJid || [];
                let target = mentioned[0];
                if (!target && ctx.participant) target = ctx.participant; // reply fallback
                if (!target) return void sock.sendMessage(from, { text: "⚠️ Harap tag atau reply member yang ingin diberi warning." });

                if (target === sender) return void sock.sendMessage(from, { text: "😅 Ngapain nge-warning diri sendiri bro." });

                const gw = ensureGroupWarnings(from);
                gw[target] = (gw[target] || 0) + 1;
                saveData();

                await sock.sendMessage(from, {
                    text: `⚠️ ${formatMention(target)}, Anda telah menerima ${gw[target]} dari 3 *warning*.\nMohon patuhi aturan grup.`,
                    mentions: [target]
                });
                logGlobal(`⚠️ Admin ${sender} memberi warning ke ${target} (${gw[target]}/3)`);
                logGroup(from, `⚠️ Admin ${sender} memberi warning ke ${target} (${gw[target]}/3)`);

                if (gw[target] >= 3) {
                    await sock.sendMessage(from, {
                        text: `❌ ${formatMention(target)} telah menerima 3 warning.\nAnda akan dikeluarkan dari grup demi menjaga ketertiban.`,
                        mentions: [target]
                    });
                    try {
                        await sock.groupParticipantsUpdate(from, [target], "remove");
                    } catch (e) {
                        await sock.sendMessage(from, { text: "⚠️ Gagal mengeluarkan anggota. Pastikan bot adalah admin." });
                        logGlobal(`❌ Gagal kick ${target}: ${e.message}`);
                    }
                    logGlobal(`🚨 User ${target} di-kick karena 3x warning`);
                    logGroup(from, `🚨 User ${target} di-kick karena 3x warning`);
                    gw[target] = 0;
                    saveData();
                }
                return;
            }

            // --- RESET WARN
            if (command === `${PREFIX}resetwarn`) {
                const ctx = m.message.extendedTextMessage?.contextInfo || {};
                const mentioned = ctx.mentionedJid || [];
                let target = mentioned[0];
                if (!target && ctx.participant) target = ctx.participant;
                if (!target) return void sock.sendMessage(from, { text: "⚠️ Harap tag atau reply member yang ingin di-reset warning-nya." });

                const gw = ensureGroupWarnings(from);
                gw[target] = 0;
                saveData();

                await sock.sendMessage(from, {
                    text: `✅ Warning ${formatMention(target)} telah di-reset.`,
                    mentions: [target]
                });
                logGlobal(`ℹ️ Admin ${sender} mereset warning ${target}`);
                logGroup(from, `ℹ️ Admin ${sender} mereset warning ${target}`);
                return;
            }

            // --- HISTORY WARN
            if (command === `${PREFIX}historywarn`) {
                const participants = await getGroupParticipants(sock, from);
                const gw = ensureGroupWarnings(from);

                let msg = "📋 *Daftar Warning anggota (grup ini):*\n";
                for (const uid of participants) {
                    const count = gw[uid] || 0;
                    msg += `- ${formatMention(uid)} : ${count} warning\n`;
                }
                await sock.sendMessage(from, { text: msg, mentions: participants });
                logGlobal(`ℹ️ Admin ${sender} melihat history warning di ${from}`);
                logGroup(from, `ℹ️ Admin ${sender} melihat history warning`);
                return;
            }

            // --- KICK (support multi-mention)
            if (command === `${PREFIX}kick`) {
                const ctx = m.message.extendedTextMessage?.contextInfo || {};
                const mentioned = ctx.mentionedJid || [];
                if (!mentioned.length) return void sock.sendMessage(from, { text: "❌ Tag member yang mau dikick." });

                try {
                    await sock.groupParticipantsUpdate(from, mentioned, "remove");
                    await sock.sendMessage(from, {
                        text: `🚪 Berhasil kick ${mentioned.map(j => formatMention(j)).join(", ")}`,
                        mentions: mentioned
                    });
                    logGlobal(`Admin ${sender} kick ${mentioned.join(", ")} di ${from}`);
                    logGroup(from, `Admin ${sender} kick ${mentioned.join(", ")}`);
                } catch (e) {
                    await sock.sendMessage(from, { text: "❌ Gagal kick. Pastikan bot admin dan target bukan owner." });
                    logGlobal(`❌ Gagal kick ${mentioned.join(", ")}: ${e.message}`);
                }
                return;
            }

            // --- ADD (invite by number) : !add 628123...
            if (command === `${PREFIX}add`) {
                if (!args[1]) {
                    await sock.sendMessage(from, { text: "❌ Format salah.\nGunakan: !add 628xxxxxxxx" }, { quoted: m });
                    return;
                }

                let nomor = args[1].replace(/[^0-9]/g, ""); // filter angka aja
                // jika user kirim tanpa kode negara, boleh ditambah aturan; di sini kita terima kalau mulai 62 atau 0
                if (nomor.startsWith("0")) nomor = "62" + nomor.slice(1);
                if (!nomor.startsWith("62")) {
                    await sock.sendMessage(from, { text: "⚠️ Nomor harus pakai kode negara 62 (Indonesia)." }, { quoted: m });
                    return;
                }

                const userJid = nomor + "@s.whatsapp.net";
                try {
                    await sock.groupParticipantsUpdate(from, [userJid], "add");
                    await sock.sendMessage(from, { text: `✅ Berhasil menambahkan @${nomor}`, mentions: [userJid] });
                    logGlobal(`Admin ${sender} menambahkan ${userJid} ke ${from}`);
                    logGroup(from, `Admin ${sender} menambahkan ${userJid}`);
                } catch (e) {
                    await sock.sendMessage(from, { text: `❌ Gagal menambahkan @${nomor}. Mungkin privasi invite tertutup.`, mentions: [userJid] });
                    logGlobal(`❌ Gagal add ${userJid}: ${e.message}`);
                }
                return;
            }

            // jika command tidak dikenali, do nothing (atau bisa kirim help jika admin)
            return;
        }
        // end commands handling
    }); // end messages.upsert
} // end startBot

startBot();
