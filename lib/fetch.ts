import type { AxiosInstance, AxiosRequestConfig } from 'axios'
import path from 'path'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'util'
import fs from 'fs-extra'
import SFTPClient from 'ssh2-sftp-client'
import FTPClient from 'ftp'
import { resolvePublicAddress } from '@data-fair/lib-node/ssrf.js'

export class FileNotFoundError extends Error {
  constructor (message: string) {
    super(message)
    this.name = 'FileNotFoundError'
  }
}

export const fetchHTTP = async (url: URL, processingConfig: any, tmpFile: string, axios: AxiosInstance) => {
  // external source: follow a few redirects (http -> https, download links) and do not
  // wait forever on a silent server (socket inactivity, not a total download time)
  const opts : AxiosRequestConfig = { responseType: 'stream', maxRedirects: 4, timeout: 120000 }
  if (processingConfig.username && processingConfig.password) {
    opts.auth = {
      username: processingConfig.username,
      password: processingConfig.password
    }
  }
  let res
  try {
    res = await axios.get(url.href, opts)
    await pipeline(res.data, fs.createWriteStream(tmpFile))
  } catch (err: any) {
    if (err.response?.status === 404) throw new FileNotFoundError(`File not found: ${url.href}`)
    throw err
  }
  if (processingConfig.filename) return processingConfig.filename
  if (res.headers['content-disposition'] && res.headers['content-disposition'].includes('filename=')) {
    if (res.headers['content-disposition'].match(/filename=(.*);/)) return res.headers['content-disposition'].match(/filename=(.*);/)[1]
    if (res.headers['content-disposition'].match(/filename="(.*)"/)) return res.headers['content-disposition'].match(/filename="(.*)"/)[1]
    if (res.headers['content-disposition'].match(/filename=(.*)/)) return res.headers['content-disposition'].match(/filename=(.*)/)[1]
  }
  if (res.request && res.request.res && res.request.res.responseUrl) return decodeURIComponent(path.parse(res.request.res.responseUrl).base)
}

// open a single SFTP connection, meant to be reused across many operations
// (listing, downloading, deleting) to avoid paying the SSH handshake cost per file
export const connectSFTP = async (processingConfig: any): Promise<SFTPClient> => {
  const url = new URL(processingConfig.url)
  const sftp = new SFTPClient()
  // the host is chosen by the user: connect to its checked public address (SSRF protection)
  await sftp.connect({ host: await resolvePublicAddress(url.hostname), port: url.port ? Number(url.port) : undefined, username: processingConfig.username, password: processingConfig.password })
  return sftp
}

export const fetchSFTP = async (url: URL, processingConfig: any, tmpFile: string, sftpClient?: SFTPClient) => {
  const sftp = sftpClient ?? await connectSFTP(processingConfig)
  try {
    await sftp.get(url.pathname, tmpFile)
  } catch (err: any) {
    if (err.message?.includes('no such file') || err.code === 'ENOENT') {
      throw new FileNotFoundError(`File not found: ${url.pathname}`)
    }
    throw err
  } finally {
    if (!sftpClient) await sftp.end()
  }
  return processingConfig.filename || decodeURIComponent(path.basename(url.pathname))
}

// in passive mode the server chooses the address of the data connection (PASV response),
// ignore it and always connect to the checked address of the control connection
export const pinPasvAddress = (ftp: any, host: string) => {
  const pasvConnect = ftp._pasvConnect
  ftp._pasvConnect = function (_ip: string, port: number, cb: (err?: Error, sock?: any) => void) {
    return pasvConnect.call(this, host, port, cb)
  }
}

// open a single FTP connection, meant to be reused across many operations
// (downloading, deleting) to avoid reconnecting per file
export const connectFTP = async (processingConfig: any): Promise<any> => {
  const url = new URL(processingConfig.url)
  // the host is chosen by the user: connect to its checked public address (SSRF protection)
  const host = await resolvePublicAddress(url.hostname)
  const ftp = new FTPClient()
  pinPasvAddress(ftp, host)
  ftp.connect({ host, port: url.port ? Number(url.port) : undefined, user: processingConfig.username, password: processingConfig.password })
  await once(ftp, 'ready')
  return ftp
}

export const fetchFTP = async (url: URL, processingConfig: any, tmpFile: string, ftpClient?: any) => {
  const ftp = ftpClient ?? await connectFTP(processingConfig)
  try {
    // promisify into a local to avoid mutating (and double-wrapping) a reused client
    const get = promisify(ftp.get.bind(ftp))
    const stream = await get(url.pathname)
    await pipeline(stream, fs.createWriteStream(tmpFile))
  } catch (err: any) {
    if (err.message?.includes('no such file') || err.message?.includes('Not found')) {
      throw new FileNotFoundError(`File not found: ${url.pathname}`)
    }
    throw err
  } finally {
    if (!ftpClient) ftp.end()
  }
  return processingConfig.filename || decodeURIComponent(path.basename(url.pathname))
}

export const listFiles = async (processingConfig: any, sftpClient?: SFTPClient) => {
  const url = new URL(processingConfig.url)
  // if (url.protocol === 'http:' || url.protocol === 'https:') {
  //   await fetchHTTP(url, processingConfig, tmpFile, axios)
  // } else
  if (url.protocol === 'sftp:') {
    const sftp = sftpClient ?? await connectSFTP(processingConfig)
    try {
      return await sftp.list(url.pathname)
    } finally {
      if (!sftpClient) await sftp.end()
    }
    // } else if (url.protocol === 'ftp:' || url.protocol === 'ftps:') {
    //   await fetchFTP(url, processingConfig, tmpFile)
  } else {
    throw new Error(`Listing a whole folder is not supported with the "${url.protocol}" protocol, only with sftp:`)
  }
}

export const deleteRemoteFile = async (processingConfig: any, remotePath: string, client?: any) => {
  const url = new URL(processingConfig.url)

  if (url.protocol === 'sftp:') {
    const sftp: SFTPClient = client ?? await connectSFTP(processingConfig)
    try {
      await sftp.delete(remotePath)
    } finally {
      if (!client) await sftp.end()
    }
  } else if (url.protocol === 'ftp:' || url.protocol === 'ftps:') {
    const ftp = client ?? await connectFTP(processingConfig)
    try {
      // promisify into a local to avoid mutating (and double-wrapping) a reused client
      const del = promisify(ftp.delete.bind(ftp))
      await del(remotePath)
    } finally {
      if (!client) ftp.end()
    }
  }
}

// Where a moved source file lands. With a configured backup directory, every
// file goes into that single absolute folder. Without one (default / legacy
// configs), a single downloaded file gets a "backup" folder next to it and every
// file of an imported folder shares one "backup" folder inside that same folder.
export const computeBackupPath = (remotePath: string, backupDir?: string): string => {
  const base = path.posix.basename(remotePath)
  if (backupDir && backupDir.trim()) {
    let dir = backupDir.trim()
    // tolerate a full URL (sftp://host/path) as well as a plain server path
    if (dir.includes('://')) dir = decodeURIComponent(new URL(dir).pathname)
    return path.posix.join(dir, base)
  }
  const sourceDir = path.posix.dirname(remotePath)
  return path.posix.join(sourceDir, 'backup', base)
}

export const moveRemoteFile = async (processingConfig: any, remotePath: string, client?: any) => {
  const url = new URL(processingConfig.url)
  const backupPath = computeBackupPath(remotePath, processingConfig.backupDir)
  const backupDir = path.posix.dirname(backupPath)

  if (url.protocol === 'sftp:') {
    const sftp: SFTPClient = client ?? await connectSFTP(processingConfig)
    try {
      await sftp.mkdir(backupDir, true)
      // rename fails if the destination exists, so drop any same-named backup first
      await sftp.delete(backupPath).catch(() => {})
      await sftp.rename(remotePath, backupPath)
    } finally {
      if (!client) await sftp.end()
    }
  } else if (url.protocol === 'ftp:' || url.protocol === 'ftps:') {
    const ftp = client ?? await connectFTP(processingConfig)
    try {
      const mkdir = promisify(ftp.mkdir.bind(ftp)) as (path: string, recursive: boolean) => Promise<void>
      const rename = promisify(ftp.rename.bind(ftp)) as (from: string, to: string) => Promise<void>
      const del = promisify(ftp.delete.bind(ftp)) as (path: string) => Promise<void>
      await mkdir(backupDir, true)
      // overwrite any same-named backup so the move never fails on a collision
      await del(backupPath).catch(() => {})
      await rename(remotePath, backupPath)
    } finally {
      if (!client) ftp.end()
    }
  }
}
