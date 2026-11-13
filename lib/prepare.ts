import type { PrepareFunction } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'

/**
 * The password of the source server must not stay readable in the config: when the
 * config is saved, it is moved to the secrets store and replaced by '********'.
 * An emptied field removes the stored secret.
 */
const prepare: PrepareFunction<ProcessingConfig> = async ({ processingConfig, secrets }) => {
  const password = processingConfig.password
  if (password && password !== '********') {
    secrets.password = password
    processingConfig.password = '********'
  } else if (secrets.password && password === '') {
    delete secrets.password
    delete processingConfig.password
  }
  return { processingConfig, secrets }
}

export default prepare
