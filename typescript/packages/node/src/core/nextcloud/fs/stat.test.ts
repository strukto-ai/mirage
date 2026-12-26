import { FileType, PathSpec } from '@struktoai/mirage-core/types'
import { describe, expect, it } from 'vitest'
import { NextcloudClient } from '../client.ts'
import {
  FakeNextcloudOperator,
  installFakeOperator,
} from '../../../../tests/core/nextcloud/mock.ts'
import { stat } from './stat.ts'

describe('nextcloud stat', () => {
  it('asks the server once for a directory and once for a missing path', async () => {
    const fake = new FakeNextcloudOperator({ 'data/file.txt': 'x' })
    const asked: string[] = []
    const realStat = fake.stat.bind(fake)
    fake.stat = (key) => {
      asked.push(key)
      return realStat(key)
    }
    const client = new NextcloudClient({
      url: 'https://cloud.example/remote.php/dav/files/user/',
    })
    installFakeOperator(client, fake)
    const directory = await stat(client, PathSpec.fromStrPath('/data'))
    expect(directory.type).toBe(FileType.DIRECTORY)
    await expect(stat(client, PathSpec.fromStrPath('/missing.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(asked).toEqual(['data', 'missing.txt'])
  })
})
