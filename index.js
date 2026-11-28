import pino from 'pino'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

const whatsbibz = await import('@xbibzlibrary/whatsbibz')
const createSocket = whatsbibz.default || whatsbibz.makeWASocket
const {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  downloadVideoForSoundSticker,
  sendVideoAsSoundSticker
} = whatsbibz

const logger = pino({ level: process.env.LOG_LEVEL || 'info' })

const CONFIG = {
  authDir: 'auth',
  commands: new Set(['!sticker', '!stikeraudio', '!va']),
  durationSec: 5,
  fps: 24,
  reconnectDelayMs: 3000
}

function getIncomingText(message) {
  const payload = message?.message
  if (!payload) return ''
  return (
    payload.conversation ||
    payload.extendedTextMessage?.text ||
    payload.videoMessage?.caption ||
    payload.imageMessage?.caption ||
    ''
  ).trim()
}

function resolveVideoSource(message) {
  const payload = message?.message
  if (!payload) return null

  if (payload.videoMessage) {
    return {
      key: message.key,
      message: { videoMessage: payload.videoMessage }
    }
  }

  const context = payload.extendedTextMessage?.contextInfo
  if (context?.quotedMessage?.videoMessage) {
    return {
      key: {
        remoteJid: message.key.remoteJid,
        fromMe: false,
        id: context.stanzaId,
        participant: context.participant
      },
      message: { videoMessage: context.quotedMessage.videoMessage }
    }
  }

  return null
}

function stripDeviceSuffix(jid = '') {
  return jid.replace(/:\d+@/, '@').toLowerCase()
}

function isDesignatedSelfChat(sock, message) {
  const chatJid = stripDeviceSuffix(message.key?.remoteJid || '')
  const selfJid = sock.user?.id ? stripDeviceSuffix(sock.user.id) : ''
  const selfLid = sock.user?.lid ? stripDeviceSuffix(sock.user.lid) : ''
  return Boolean(chatJid && (chatJid === selfJid || (selfLid && chatJid === selfLid)))
}

async function createTempWorkspace(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function cleanupWorkspace(folderPath) {
  await fs.rm(folderPath, { recursive: true, force: true }).catch(() => {})
}

async function verifyAudioTrack(videoBuffer) {
  const workspace = await createTempWorkspace('wa-probe-')
  const tempVideo = path.join(workspace, 'probe.mp4')

  try {
    await fs.writeFile(tempVideo, videoBuffer)
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=codec_type',
      '-of',
      'csv=p=0',
      tempVideo
    ])

    const hasAudio = stdout
      .split(/\r?\n/)
      .map((item) => item.trim())
      .includes('audio')

    if (!hasAudio) {
      throw new Error('Video tidak memiliki track audio. Kirim video yang bersuara.')
    }
  } finally {
    await cleanupWorkspace(workspace)
  }
}

async function transcodeSoundClip(videoBuffer) {
  const workspace = await createTempWorkspace('wa-encode-')
  const inputPath = path.join(workspace, 'raw.mp4')
  const outputPath = path.join(workspace, 'sound-5s.mp4')

  try {
    await fs.writeFile(inputPath, videoBuffer)
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      inputPath,
      '-t',
      String(CONFIG.durationSec),
      '-r',
      String(CONFIG.fps),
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
      outputPath
    ])

    return await fs.readFile(outputPath)
  } finally {
    await cleanupWorkspace(workspace)
  }
}

async function downloadVideoBuffer(sock, videoSource) {
  if (typeof downloadVideoForSoundSticker === 'function') {
    const bufferFromHelper = await downloadVideoForSoundSticker(videoSource, 'buffer', {}, logger)
    if (Buffer.isBuffer(bufferFromHelper) && bufferFromHelper.length > 0) {
      return bufferFromHelper
    }
  }

  const bufferFromDefault = await downloadMediaMessage(
    videoSource,
    'buffer',
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  )

  if (!Buffer.isBuffer(bufferFromDefault) || bufferFromDefault.length === 0) {
    throw new Error('Gagal mengunduh media video dari WhatsApp')
  }

  return bufferFromDefault
}

async function handleSoundStickerCommand(sock, chatJid, msg) {
  const videoSource = resolveVideoSource(msg)
  if (!videoSource) {
    await sock.sendMessage(
      chatJid,
      { text: 'Balas video atau kirim video dengan caption !sticker, !stikeraudio, atau !va.' },
      { quoted: msg }
    )
    return
  }

  await sock.sendMessage(chatJid, { text: 'Sedang membuat sticker…' }, { quoted: msg })

  try {
    const rawVideo = await downloadVideoBuffer(sock, videoSource)
    await verifyAudioTrack(rawVideo)
    const processedClip = await transcodeSoundClip(rawVideo)

    if (typeof sendVideoAsSoundSticker !== 'function') {
      throw new Error('Fungsi sendVideoAsSoundSticker tidak ditemukan pada library')
    }

    await sendVideoAsSoundSticker(sock, chatJid, processedClip, {
      quoted: msg,
      duration: CONFIG.durationSec,
      maxDuration: CONFIG.durationSec,
      fps: CONFIG.fps,
      withAudio: true
    })
  } catch (error) {
    logger.error({ error }, 'Gagal memproses sound sticker')
    await sock.sendMessage(
      chatJid,
      { text: `Gagal membuat sticker: ${error?.message || 'terjadi kesalahan saat memproses media'}` },
      { quoted: msg }
    )
  }
}

async function startSoundStickerBot() {
  const { state, saveCreds } = await useMultiFileAuthState(CONFIG.authDir)

  const sock = createSocket({
    auth: state,
    logger,
    autoFollowChannel: false,
    printQRInTerminal: false
  })

  let pairingCodeSent = false

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    const cleanPhone = (process.env.BOT_NUMBER || '').replace(/\D/g, '')

    if (qr && !sock.authState?.creds?.registered && !pairingCodeSent) {
      if (!cleanPhone) {
        logger.warn('Variabel BOT_NUMBER belum diisi di environment variables')
      } else {
        pairingCodeSent = true
        const rawCode = await sock.requestPairingCode(cleanPhone)
        const formattedCode = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode
        process.stdout.write(
          `\n====================================\nKODE PAIRING WA: ${formattedCode}\n====================================\n`
        )
      }
    }

    if (connection === 'close') {
      pairingCodeSent = false
      const statusCode = lastDisconnect?.error?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut
      logger.warn({ statusCode, shouldReconnect }, 'Koneksi WhatsApp terputus')
      if (shouldReconnect) {
        setTimeout(() => startSoundStickerBot(), CONFIG.reconnectDelayMs)
      }
    } else if (connection === 'open') {
      pairingCodeSent = false
      logger.info('Bot sound sticker siap digunakan')
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      if (!msg?.message) continue
      const chatJid = msg.key?.remoteJid
      if (!chatJid || chatJid === 'status@broadcast') continue

      if (msg.key.fromMe && !isDesignatedSelfChat(sock, msg)) continue

      const command = getIncomingText(msg).toLowerCase()

      if (command === '!ping') {
        await sock.sendMessage(chatJid, { text: 'pong' }, { quoted: msg })
        continue
      }

      if (CONFIG.commands.has(command)) {
        await handleSoundStickerCommand(sock, chatJid, msg)
      }
    }
  })
}

startSoundStickerBot()
