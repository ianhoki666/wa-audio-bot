import pino from 'pino'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const runCmd = promisify(execFile)

const lib = await import('@xbibzlibrary/whatsbibz')
const makeWASocket = lib.default || lib.makeWASocket
const {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  downloadVideoForSoundSticker,
  sendVideoAsSoundSticker
} = lib

const log = pino({ level: process.env.LOG_LEVEL || 'info' })
const STICKER_COMMANDS = new Set(['!sticker', '!stikeraudio', '!va'])
const TARGET_SECONDS = 5
const TARGET_FPS = 24

function readMessageText(msg) {
  const content = msg?.message
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.videoMessage?.caption ||
    content.imageMessage?.caption ||
    ''
  ).trim()
}

function findVideoMessage(msg) {
  const content = msg?.message
  if (!content) return null

  if (content.videoMessage) {
    return {
      key: msg.key,
      message: { videoMessage: content.videoMessage }
    }
  }

  const quotedMsg = content.extendedTextMessage?.contextInfo?.quotedMessage
  if (quotedMsg?.videoMessage) {
    const ctx = content.extendedTextMessage.contextInfo
    return {
      key: {
        remoteJid: msg.key.remoteJid,
        fromMe: false,
        id: ctx.stanzaId,
        participant: ctx.participant
      },
      message: { videoMessage: quotedMsg.videoMessage }
    }
  }

  return null
}

function cleanJid(jid = '') {
  return jid.replace(/:\d+@/, '@').toLowerCase()
}

function isBotOwnChat(sock, msg) {
  const chatJid = cleanJid(msg.key?.remoteJid || '')
  const botJid = sock.user?.id ? cleanJid(sock.user.id) : ''
  const botLid = sock.user?.lid ? cleanJid(sock.user.lid) : ''
  return Boolean(chatJid && (chatJid === botJid || (botLid && chatJid === botLid)))
}

async function checkAudioStream(videoBuffer) {
  const tempFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'audio-check-'))
  const filePath = path.join(tempFolder, 'source.mp4')

  try {
    await fs.writeFile(filePath, videoBuffer)
    const { stdout } = await runCmd('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=codec_type',
      '-of',
      'csv=p=0',
      filePath
    ])

    const hasAudioTrack = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .includes('audio')

    if (!hasAudioTrack) {
      throw new Error('Video wajib memiliki audio')
    }
  } finally {
    await fs.rm(tempFolder, { recursive: true, force: true }).catch(() => {})
  }
}

async function render5sAudioClip(videoBuffer) {
  const tempFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'clip-5s-'))
  const inputFile = path.join(tempFolder, 'input.mp4')
  const outputFile = path.join(tempFolder, 'output.mp4')

  try {
    await fs.writeFile(inputFile, videoBuffer)
    await runCmd('ffmpeg', [
      '-y',
      '-i',
      inputFile,
      '-t',
      String(TARGET_SECONDS),
      '-r',
      String(TARGET_FPS),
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
      outputFile
    ])

    return await fs.readFile(outputFile)
  } finally {
    await fs.rm(tempFolder, { recursive: true, force: true }).catch(() => {})
  }
}

async function fetchVideoBuffer(sock, videoPayload) {
  if (typeof downloadVideoForSoundSticker === 'function') {
    const result = await downloadVideoForSoundSticker(videoPayload, 'buffer', {}, log)
    if (Buffer.isBuffer(result) && result.length >
