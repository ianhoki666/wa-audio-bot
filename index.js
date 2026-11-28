import pino from 'pino'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

const whatsbibzMod = await import('@xbibzlibrary/whatsbibz')
const makeWASocket = whatsbibzMod.default || whatsbibzMod.makeWASocket
const {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  downloadVideoForSoundSticker,
  sendVideoAsSoundSticker
} = whatsbibzMod

const logger = pino({ level: process.env.LOG_LEVEL || 'info' })

function extractText(msg) {
  const m = msg?.message
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.videoMessage?.caption ||
    m.imageMessage?.caption ||
    ''
  ).trim()
}

function getQuotedOrDirectVideo(msg) {
  const m = msg?.message
  if (!m) return null

  if (m.videoMessage) {
    return {
      key: msg.key,
      message: { videoMessage: m.videoMessage }
    }
  }

  const quoted = m.extendedTextMessage?.contextInfo?.quotedMessage
  if (quoted?.videoMessage) {
    const ctx = m.extendedTextMessage.contextInfo
    return {
      key: {
        remoteJid: msg.key.remoteJid,
        fromMe: false,
        id: ctx.stanzaId,
        participant: ctx.participant
      },
      message: { videoMessage: quoted.videoMessage }
    }
  }

  return null
}

function normalizeJid(jid = '') {
  return jid.replace(/:\d+@/, '@').toLowerCase()
}

function isSelfChat(sock, msg) {
  const remoteJid = normalizeJid(msg.key?.remoteJid || '')
  const ownJid = sock.user?.id ? normalizeJid(sock.user.id) : ''
  const ownLid = sock.user?.lid ? normalizeJid(sock.user.lid) : ''
  return Boolean(remoteJid && (remoteJid === ownJid || (ownLid && remoteJid === ownLid)))
}

async function ensureVideoHasAudio(inputBuffer) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-snd-'))
  const inputPath = path.join(tmpDir, 'input.mp4')

  try {
    await fs.writeFile(inputPath, inputBuffer)

    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=codec_type',
      '-of',
      'csv=p=0',
      inputPath
    ])

    const hasAudio = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .some((s) => s === 'audio')

    if (!hasAudio) {
      throw new Error('Video tidak memiliki audio (wajib ada audio)')
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function trimVideoTo5sWithAudio(inputBuffer) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-trim-'))
  const inPath = path.join(tmpDir, 'in.mp4')
  const outPath = path.join(tmpDir, 'out.mp4')

  try {
    await fs.writeFile(inPath, inputBuffer)

    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      inPath,
      '-t',
      '5',
      '-r',
      '24',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      outPath
    ])

    return await fs.readFile(outPath)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth')

  const sock = makeWASocket({
    auth: state,
    logger,
    autoFollowChannel: false,
    printQRInTerminal: false
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    const phoneNumber = (process.env.BOT_NUMBER || '').replace(/\D/g, '')

    if (qr && !sock.authState?.creds?.registered) {
      if (!phoneNumber) {
        logger.warn('BOT_NUMBER belum diatur di environment variables untuk pairing code')
      } else {
        const code = await sock.requestPairingCode(phoneNumber)
        console.log(`\n=== KODE PAIRING WA: ${code} ===\n`)
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut
      logger.warn({ statusCode, shouldReconnect }, 'Koneksi WhatsApp tertutup')
      if (shouldReconnect) {
        setTimeout(() => startBot(), 3000)
      }
    } else if (connection === 'open') {
      logger.info('Bot WhatsApp terhubung')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      if (!msg?.message) continue
      const jid = msg.key?.remoteJid
      if (!jid || jid === 'status@broadcast') continue

      if (msg.key.fromMe && !isSelfChat(sock, msg)) continue

      const text = extractText(msg)
      const lower = text.toLowerCase()

      if (lower === '!ping') {
        await sock.sendMessage(jid, { text: 'pong' }, { quoted: msg })
        continue
      }

      if (lower === '!sticker' || lower === '!stikeraudio' || lower === '!va') {
        const targetVideo = getQuotedOrDirectVideo(msg)
        if (!targetVideo) {
          await sock.sendMessage(
            jid,
            { text: 'Kirim video dengan caption perintah atau reply video yang ingin dijadikan sticker.' },
            { quoted: msg }
          )
          continue
        }

        await sock.sendMessage(jid, { text: 'Sedang membuat sticker…' }, { quoted: msg })

        try {
          let rawBuffer = null

          if (typeof downloadVideoForSoundSticker === 'function') {
            rawBuffer = await downloadVideoForSoundSticker(targetVideo, 'buffer', {}, logger)
          }

          if (!rawBuffer) {
            rawBuffer = await downloadMediaMessage(
              targetVideo,
              'buffer',
              {},
              { logger, reuploadRequest: sock.updateMediaMessage }
            )
          }

          if (!rawBuffer || !Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
            throw new Error('Gagal mengunduh media video')
          }

          await ensureVideoHasAudio(rawBuffer)
          const clip5sBuffer = await trimVideoTo5sWithAudio(rawBuffer)

          if (typeof sendVideoAsSoundSticker !== 'function') {
            throw new Error('Fungsi sendVideoAsSoundSticker tidak ditemukan di @xbibzlibrary/whatsbibz')
          }

          await sendVideoAsSoundSticker(sock, jid, clip5sBuffer, {
            quoted: msg,
            duration: 5,
            maxDuration: 5,
            fps: 24,
            withAudio: true
          })
        } catch (err) {
          logger.error({ err }, 'Gagal membuat sound sticker')
          await sock.sendMessage(
            jid,
            { text: `Gagal membuat sticker: ${err?.message || 'terjadi kesalahan saat memproses video/audio'}` },
            { quoted: msg }
          )
        }
      }
    }
  })
}

startBot()
