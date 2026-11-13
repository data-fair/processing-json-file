import type { AxiosInstance } from 'axios'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'
import fs from 'fs-extra'
import FormData from 'form-data'

export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} o`
  const units = ['ko', 'Mo', 'Go', 'To']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

/**
 * The worker's axios retries GET/PUT/DELETE on 429/5xx but never POST/PATCH: data-fair
 * answers 429 when it is overloaded, and a write refused that way was not applied, so
 * it is safe to send again. The request is rebuilt by `fn` on each attempt (a form
 * body is a stream that can only be read once).
 */
export const dfRetry = async <T>(fn: () => Promise<T>, log: LogFunctions, retries = 3, delayMs = 10000): Promise<T> => {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status
      if (status !== 429 || attempt >= retries) throw err
      attempt++
      await log.warning(`Data Fair answered 429 (too many requests), retrying in ${delayMs / 1000} s (attempt ${attempt}/${retries})`)
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

const getContentLength = (formData: FormData): Promise<number> => {
  return new Promise((resolve, reject) => {
    formData.getLength((err, length) => {
      if (err) reject(err)
      else resolve(length)
    })
  })
}

export interface UploadOptions {
  // absolute path of the file to send
  filePath: string
  // name the file is sent under. data-fair derives the format from its extension,
  // and the dataset title from it when no title is given.
  filename: string
  // id of the dataset to update, or undefined to create a new one
  datasetId?: string
  title?: string
  origin?: string
}

// Load a file dataset: a multipart upload to data-fair, which then detects the
// columns and their types by itself. Creates the dataset when no id is given.
export const uploadFileDataset = async (axios: AxiosInstance, log: LogFunctions, options: UploadOptions) => {
  let contentLength = 0
  const dataset = (await dfRetry(async () => {
    // rebuilt on each attempt: the file stream of a form can only be read once
    const formData = new FormData()
    if (options.title) formData.append('title', options.title)
    if (options.origin) formData.append('origin', options.origin)
    formData.append('file', fs.createReadStream(options.filePath), { filename: options.filename })
    contentLength = await getContentLength(formData)
    return axios({
      method: 'post',
      url: options.datasetId ? `api/v1/datasets/${options.datasetId}` : 'api/v1/datasets',
      data: formData,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
      headers: { ...formData.getHeaders(), 'content-length': contentLength }
    })
  }, log)).data

  return { dataset, contentLength }
}
