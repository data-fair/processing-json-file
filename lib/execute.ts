import fs from 'fs-extra'
import path from 'path'
import { fetchHTTP, fetchSFTP, fetchFTP, listFiles, FileNotFoundError, deleteRemoteFile, moveRemoteFile, connectSFTP, connectFTP } from './fetch.ts'
import { convert } from './convert.ts'
import { detectDelimiter, splitCsvContent, checkCsvConsistency, missingColumns } from './parseCsv.ts'
import { extractZip } from './unzip.ts'
import { stripQuery, sourceBase, sourceDir, sourceExtension } from './sourceUrl.ts'
import { uploadFileDataset, formatBytes, dfRetry } from './upload.ts'
import type { RunFunction } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'

// A file to fetch from the source. An archive counts as a single source file (it
// is the one deleted/moved after the import) but provides several content files
// once extracted.
interface SourceFile { name: string, href: string, pathname: string }

// set by stop(): the run stops downloading and returns before uploading anything,
// a stopped run must never publish a truncated dataset
let stopped = false

export const stop = async () => {
  stopped = true
}

export const run: RunFunction<ProcessingConfig> = async (context) => {
  const { tmpDir, axios, log, patchConfig, secrets } = context
  stopped = false
  // the generated type is a union of the create/update branches, and configs saved
  // before some options existed carry legacy fields (processAndMove, processAndDelete)
  const processingConfig: any = { ...context.processingConfig }
  // the password is moved to the secrets by prepare(); configs saved before that
  // still hold it in clear until their next save
  if (secrets?.password) processingConfig.password = secrets.password
  else if (processingConfig.password === '********') delete processingConfig.password

  await fs.ensureDir(tmpDir)
  await log.step('Initialization')

  // configs saved before the create/update modes existed have no datasetMode:
  // they update an existing editable dataset
  const datasetMode: 'create' | 'update' = processingConfig.datasetMode ?? 'update'

  // in update mode the type of the target dataset decides how the data is loaded:
  // bulk lines for an editable dataset, file replacement for a file dataset.
  // The create mode only produces file datasets.
  let targetDataset: any
  let editable = false
  if (datasetMode === 'update') {
    targetDataset = (await axios.get(`api/v1/datasets/${processingConfig.dataset.id}`)).data
    if (!targetDataset) throw new Error(`Dataset ${processingConfig.dataset.id} not found`)
    editable = !!targetDataset.isRest
    await log.info(`Target dataset "${targetDataset.title}" (${targetDataset.id}), ${editable ? 'editable' : 'file'} dataset`)
  } else {
    await log.info('A file dataset will be created from the imported data')
  }

  // configs saved before the CSV support have no format: they must stay JSON
  const format = processingConfig.format === 'csv' ? 'csv' : 'json'
  const extension = format === 'csv' ? '.csv' : '.json'

  // action on the source files after the import (FTP/SFTP)
  // backward compatibility: old configs used two booleans,
  // processAndMove / processAndDelete, instead of the sourceAction selector
  const sourceAction: 'none' | 'delete' | 'move' = processingConfig.sourceAction ??
    (processingConfig.processAndMove ? 'move' : processingConfig.processAndDelete ? 'delete' : 'none')
  const processAndMove = sourceAction === 'move'
  const processAndDelete = sourceAction === 'delete'

  const protocol = new URL(processingConfig.url).protocol
  // open a single connection reused for listing and every download, instead of
  // reconnecting once per file. The move/delete step reopens its own connection
  // after the import (see below).
  const sftp = protocol === 'sftp:' ? await connectSFTP(processingConfig) : undefined
  const ftp = (protocol === 'ftp:' || protocol === 'ftps:') ? await connectFTP(processingConfig) : undefined

  // JSON: array of objects already mapped through the config
  // CSV: not parsed locally, the CSV text is reassembled and data-fair maps the
  // headers to the column keys
  const data: any[] = []
  let csvPayload = ''
  let csvDelimiter = ','
  // signature (delimiter + header) of the first CSV file processed successfully:
  // the reference used to skip the files whose columns differ
  let csvReference: { file: string, header: string, delimiter: string } | undefined
  // source files of which at least one content file was processed successfully.
  // Only they feed the import and, once the import succeeded, are moved/deleted
  // on the source server.
  const okFiles: { file: string, pathname: string }[] = []
  let sources: SourceFile[] = []
  let multiple = false

  try {
    const rawUrl = processingConfig.url
    const base = sourceBase(rawUrl)
    const dirUrl = sourceDir(rawUrl)
    const urlExtension = sourceExtension(rawUrl)
    const makeSource = (name: string, href: string): SourceFile => ({ name, href, pathname: new URL(href).pathname })

    if (urlExtension === extension || urlExtension === '.zip') {
      // the original URL is kept as is: its query string may carry an access
      // token (an Azure SAS for instance) needed by the download
      sources = [makeSource(base, rawUrl)]
    } else if (stripQuery(rawUrl).endsWith('/')) {
      // only an archive targeted by the URL itself is extracted: also picking the
      // .zip files of a folder would import, on existing processings, data ignored
      // so far, and delete/move on the server archives that were never touched
      const remoteFiles = await listFiles(processingConfig, sftp)
      sources = remoteFiles
        .map(f => f.name)
        // the names come from the remote server, they become local paths: no directory part
        .filter(name => name === path.basename(name) && name.toLowerCase().endsWith(extension))
        .map(name => makeSource(base + '/' + name, dirUrl + '/' + base + '/' + name))
    } else {
      sources = [makeSource(base, rawUrl)]
      await log.warning(`Unexpected source URL: it should end with '/', '${extension}' or '.zip', trying to download it as a single file`)
    }

    multiple = sources.length > 1
    if (sources.length === 0) {
      await log.warning(`No ${extension} file to download`)
    } else if (multiple) {
      await log.info(`${sources.length} files to download`)
    } else {
      await log.info(`1 file to download (${sources[0].name})`)
    }

    if (sources.length > 0) {
      const downloadStep = multiple ? 'Downloading the files' : 'Downloading the file'
      await log.step(downloadStep)
      if (multiple) await log.task(downloadStep)

      let downloaded = 0
      for (const source of sources) {
        if (stopped) break
        if (multiple) await log.info(`Downloading "${source.name}"`)
        const tmpFile = path.join(tmpDir, source.name)
        // creating empty file before streaming seems to fix some weird bugs with NFS
        await fs.ensureFile(tmpFile)

        const url = new URL(source.href)
        try {
          if (url.protocol === 'http:' || url.protocol === 'https:') {
            await fetchHTTP(url, processingConfig, tmpFile, axios)
          } else if (url.protocol === 'sftp:') {
            await fetchSFTP(url, processingConfig, tmpFile, sftp)
          } else if (url.protocol === 'ftp:' || url.protocol === 'ftps:') {
            await fetchFTP(url, processingConfig, tmpFile, ftp)
          } else {
            throw new Error(`Unsupported protocol "${url.protocol}"`)
          }
        } catch (err: any) {
          // single file not found with move/delete: historical behaviour, the run
          // is considered as "nothing to do", not as an error
          if (err instanceof FileNotFoundError && !multiple && (processAndDelete || processAndMove)) {
            await log.warning(`File not found (${source.name}), run skipped`)
            return { deleteOnComplete: true }
          }
          // otherwise the failed file is skipped and the others go on
          await log.warning(`Failed to download "${source.name}" from ${url.host}, file skipped`, { url: url.href, message: err.message, stack: err.stack })
          continue
        }

        // an archive is extracted and provides every file of the chosen format it
        // contains; a plain file only provides itself
        const unzipDir = tmpFile + '-unzip'
        let contentFiles = [tmpFile]
        if (source.name.toLowerCase().endsWith('.zip')) {
          try {
            contentFiles = await extractZip(tmpFile, unzipDir, extension)
          } catch (err: any) {
            await log.warning(`Failed to extract "${source.name}", archive skipped`, { message: err.message })
            continue
          }
          if (contentFiles.length === 0) {
            await log.warning(`No ${extension} file in the archive "${source.name}", archive skipped`)
            continue
          }
          await log.info(`${contentFiles.length} ${extension} file${contentFiles.length > 1 ? 's' : ''} extracted from "${source.name}"`)
        }

        // an archive with a single unreadable inner file is still a valid partial
        // import: the source is dropped only if nothing could be read
        let anyOk = false
        for (const contentFile of contentFiles) {
          const label = contentFile === tmpFile ? source.name : `${source.name}/${path.relative(unzipDir, contentFile)}`

          // Try to prevent weird bug with NFS by forcing syncing file before reading it
          let content = ''
          try {
            const fd = await fs.open(contentFile, 'r')
            await fs.fsync(fd)
            await fs.close(fd)
            content = await fs.readFile(contentFile, 'utf8')
          } catch (err: any) {
            await log.warning(`Failed to read "${label}", file skipped`, { message: err.message })
            continue
          }

          if (format === 'csv') {
            // reassembled CSV text: the header of the first file, then the data
            // lines of every consistent file (same columns, same order). An empty
            // or inconsistent file is skipped, not fatal.
            const { header, body } = splitCsvContent(content)
            if (header.trim() === '') {
              await log.warning(`Empty CSV file (${label}), file skipped`)
              continue
            }
            const delimiter = detectDelimiter(header)
            if (csvReference) {
              const inconsistency = checkCsvConsistency({ file: label, header, delimiter }, csvReference)
              if (inconsistency) {
                await log.warning(`${inconsistency}, "${label}" skipped`)
                continue
              }
            } else {
              csvReference = { file: label, header, delimiter }
              csvDelimiter = delimiter
              csvPayload = header
            }
            if (body !== '') csvPayload += '\n' + body
          } else {
            try {
              // appended in place: concat copied the whole accumulated array for every
              // file, quadratic on a large folder (no spread push, it overflows the stack)
              for (const row of convert(JSON.parse(content), processingConfig)) data.push(row)
            } catch (err: any) {
              await log.warning(`Failed to parse the JSON of "${label}", file skipped`, { message: err.message })
              continue
            }
          }
          anyOk = true
        }

        if (!anyOk) continue

        // source processed successfully: part of the import, then of the move/delete step
        okFiles.push({ file: source.name, pathname: source.pathname })

        downloaded++
        // multiple files: a single progress bar; single file: one explicit line
        if (multiple) await log.progress(downloadStep, downloaded, sources.length)
        else await log.info(`File downloaded (${source.name})`)
      }
    }
  } finally {
    if (sftp) await sftp.end()
    if (ftp) ftp.end()
  }

  if (stopped) {
    await log.warning('Processing interrupted, no data was uploaded and the source files were left untouched')
    return
  }

  // every file was skipped: nothing is imported (an empty payload with drop=true
  // would empty the dataset) and nothing is moved
  if (sources.length > 0 && okFiles.length === 0) {
    const what = sources.length > 1 ? `None of the ${sources.length} source files` : 'The source file'
    throw new Error(`${what} could not be processed: import cancelled so as not to overwrite the existing data`)
  }

  if (editable) {
    await log.step('Loading the lines')

    // data-fair never creates a column when loading lines: a column missing from
    // the schema makes it reject the whole request. Warn with the expected key
    // rather than leaving a bare "400 Colonnes inconnues".
    if (format === 'csv' && csvReference) {
      const missing = missingColumns(csvReference.header, csvDelimiter, targetDataset.schema ?? [])
      if (missing.length > 0) {
        await log.warning(`${missing.length} column${missing.length > 1 ? 's' : ''} of the source file ${missing.length > 1 ? 'are' : 'is'} missing from the schema of the editable dataset, the import will probably be rejected: ${missing.map(c => `"${c.name}" (expected key: ${c.key})`).join(', ')}`)
      }
    }

    // CSV: the raw text is sent (Content-Type text/csv) so that data-fair maps the
    // headers to the column keys by itself (escapeKey).
    // JSON (and the "no file" case, an empty array): the array of objects is sent,
    // which keeps the drop semantics even without a new file.
    const bulkUrl = `api/v1/datasets/${processingConfig.dataset.id}/_bulk_lines?drop=${processingConfig.drop}`
    const resultBulk = (await dfRetry<any>(() =>
      format === 'csv' && csvPayload !== ''
        ? axios({
          method: 'post',
          url: `${bulkUrl}&sep=${encodeURIComponent(csvDelimiter)}`,
          headers: { 'Content-Type': 'text/csv' },
          data: csvPayload
        })
        : axios({
          method: 'post',
          url: bulkUrl,
          data
        }), log)).data

    await log.info(`Lines loaded: ${resultBulk.nbOk.toLocaleString('en-US')} ok, ${resultBulk.nbNotModified.toLocaleString('en-US')} not modified, ${resultBulk.nbErrors.toLocaleString('en-US')} in error`)
    await log.info(processingConfig.drop
      ? 'The existing data was deleted before the import ("Delete the data before import" option)'
      : 'The lines were added to the existing data')

    if (resultBulk.nbErrors) {
      await log.error(`${resultBulk.nbErrors.toLocaleString('en-US')} line${resultBulk.nbErrors > 1 ? 's' : ''} rejected by data-fair`)
      for (const error of resultBulk.errors) {
        await log.error(JSON.stringify(error))
      }
    }
  } else {
    await log.step(datasetMode === 'create' ? 'Creating the dataset' : 'Loading the file')

    // a file dataset is entirely replaced by the uploaded file: uploading an empty
    // file would empty it, so do nothing instead
    if (format === 'csv' ? csvPayload === '' : data.length === 0) {
      await log.warning('No data to load, the dataset is left unchanged')
      return
    }

    // data-fair detects the format from the name of the uploaded file, and titles
    // the created dataset with it when no title is configured
    const uploadName = (path.parse(sourceBase(processingConfig.url)).name || 'data') + extension
    const uploadPath = path.join(tmpDir, 'upload-' + uploadName)
    await fs.writeFile(uploadPath, format === 'csv' ? csvPayload : JSON.stringify(data))

    const { dataset, contentLength } = await uploadFileDataset(axios, log, {
      filePath: uploadPath,
      filename: uploadName,
      datasetId: datasetMode === 'update' ? processingConfig.dataset.id : undefined,
      title: datasetMode === 'create' ? (processingConfig.datasetTitle || undefined) : undefined,
      // the query string of the source URL may carry an access token: never publish it
      origin: stripQuery(processingConfig.url)
    })

    await log.info(`${formatBytes(contentLength)} uploaded to the dataset "${dataset.title}" (${dataset.id})`)
    await log.info('data-fair infers the columns and their types from the file')

    if (datasetMode === 'create') {
      await patchConfig({ datasetMode: 'update', dataset: { id: dataset.id, title: dataset.title } } as any)
      await log.info('The next runs of this processing will update this dataset')
    }
  }

  // move/delete the sources AFTER a successful import, and only the files that were
  // actually processed. A fresh connection is opened here: the previous one was
  // closed after the downloads and could have expired during the import. An
  // HTTP(S) source has nothing to move (no-op).
  if (sourceAction !== 'none' && okFiles.length > 0 &&
      (protocol === 'sftp:' || protocol === 'ftp:' || protocol === 'ftps:')) {
    const archiveStep = processAndMove ? 'Moving the source files' : 'Deleting the source files'
    await log.step(archiveStep)
    const archiveSftp = protocol === 'sftp:' ? await connectSFTP(processingConfig) : undefined
    const archiveFtp = protocol !== 'sftp:' ? await connectFTP(processingConfig) : undefined
    const archiveClient = archiveSftp ?? archiveFtp
    let archived = 0
    try {
      for (const { file, pathname } of okFiles) {
        try {
          if (processAndMove) {
            if (multiple) await log.info(`Moving "${file}" to the archive folder on the server`)
            await moveRemoteFile(processingConfig, pathname, archiveClient)
          } else {
            if (multiple) await log.info(`Deleting "${file}" on the server`)
            await deleteRemoteFile(processingConfig, pathname, archiveClient)
          }
          archived++
        } catch (err: any) {
          // the import already succeeded: a failed cleanup does not fail the run
          await log.warning(`Failed to ${processAndMove ? 'move' : 'delete'} "${file}" on the server, file left in place`, { message: err.message })
        }
      }
    } finally {
      if (archiveSftp) await archiveSftp.end()
      if (archiveFtp) archiveFtp.end()
    }
    if (archived > 0) {
      const action = processAndMove ? 'moved to the archive folder on' : 'deleted from'
      await log.info(archived > 1 ? `${archived} source files ${action} the server` : `Source file ${action} the server`)
    }
  }
}
