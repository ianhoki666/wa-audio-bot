const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const pino = require('pino');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');

const BOT_NUMBER = '628566225166';

function toOpusBuffer(inputPath) {
    const tempPath = path.join('/tmp', `voice_${Date.now()}.ogg`);
    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .audioCodec('libopus')
            .format('ogg')
            .on('end', () => {
                const buf = fs.readFileSync(tempPath);
                fs.unlinkSync(tempPath);
                resolve(buf);
            })
            .on('error', (err) => {
                if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
                reject(err);
            })
            .save(tempPath);
    });
}

// Membuat klip video pendek ber-audio (tampil kotak media + ikon speaker di WA)
function toVideoClipBuffer(inputPath, durationSec = 5) {
    const tempPath = path.join('/tmp', `clip_${Date.now()}.mp4`);
    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .duration(durationSec)
            .videoCodec('libx264')
            .audioCodec('aac')
            .outputOptions([
                '-pix_fmt yuv420p',
                '-vf scale=480:480:force_original_aspect_ratio=decrease,pad=480:480:(ow-iw)/2:(oh-ih)/2:black',
                '-movflags +faststart'
            ])
            .format('mp4')
            .on('end', () => {
                const buf = fs.readFileSync(tempPath);
                fs.unlinkSync(tempPath);
                resolve(buf);
            })
            .on('error', (err) => {
                if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
                reject(err);
            })
            .save(tempPath);
    });
}

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' })
    });

    sock.ev.on('creds.update', saveCreds);

    let pairingRequested = false;
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (qr && !sock.authState.creds.registered && !pairingRequested) {
            pairingRequested = true;
            try {
                const code = await sock.requestPairingCode(BOT_NUMBER);
                console.log('KODE PAIRING WA (8 DIGIT):', code);
            } catch (e) {
                console.error('Gagal minta pairing code:', e);
            }
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (statusCode !== DisconnectReason.loggedOut) {
                startBot();
            }
        } else if (connection === 'open') {
            console.log('Bot audio WhatsApp sudah terhubung!');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const text = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.videoMessage?.caption ||
            ''
        ).trim();

        const quotedVideo = msg.message.extendedTextMessage?.contextInfo?.quotedMessage?.videoMessage;
        const directVideo = msg.message.videoMessage;
        const targetVideo = directVideo || quotedVideo;

        if (text === '!audio') {
            const audioFile = path.join(__dirname, 'audio', 'sound1.mp3');
            if (!fs.existsSync(audioFile)) {
                await sock.sendMessage(msg.key.remoteJid, { text: 'File audio/sound1.mp3 belum ada di repo.' });
                return;
            }
            const opusBuf = await toOpusBuffer(audioFile);
            await sock.sendMessage(msg.key.remoteJid, {
                audio: opusBuf,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true
            }, { quoted: msg });
        } else if (text === '!stikeraudio' || text === '!va') {
            let sourcePath = null;
            let tempInput = null;

            if (targetVideo) {
                const stream = await downloadContentFromMessage(targetVideo, 'video');
                const vidBuf = await streamToBuffer(stream);
                tempInput = path.join('/tmp', `in_${Date.now()}.mp4`);
                fs.writeFileSync(tempInput, vidBuf);
                sourcePath = tempInput;
            } else {
                const mp4Sample = path.join(__dirname, 'audio', 'sound1.mp4');
                const mp3Sample = path.join(__dirname, 'audio', 'sound1.mp3');
                if (fs.existsSync(mp4Sample)) sourcePath = mp4Sample;
                else if (fs.existsSync(mp3Sample)) sourcePath = mp3Sample;
            }

            if (!sourcePath) {
                await sock.sendMessage(msg.key.remoteJid, {
                    text: 'Kirim/balas video dengan caption !va, atau taruh file audio/sound1.mp3 atau sound1.mp4 di repo.'
                }, { quoted: msg });
                return;
            }

            try {
                const clipBuf = await toVideoClipBuffer(sourcePath, 5);
                await sock.sendMessage(msg.key.remoteJid, {
                    video: clipBuf,
                    mimetype: 'video/mp4'
                }, { quoted: msg });
            } finally {
                if (tempInput && fs.existsSync(tempInput)) fs.unlinkSync(tempInput);
            }
        }
    });
}

startBot();
