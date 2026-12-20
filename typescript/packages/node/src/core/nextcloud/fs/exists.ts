import { makeExists } from '@struktoai/mirage-core/core/object_store/fs/exists'
import { stat } from './stat.ts'

export const exists = makeExists(stat)
