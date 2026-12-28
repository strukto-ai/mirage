import { type util } from 'zod'

import { specOf } from '../../../spec/builtins.ts'
import { FlagView, specFlagNames } from '../../../spec/flag_view.ts'
import { IOResult } from '../../../../io/types.ts'
import { byteView } from '../../../../shell/bytes.ts'
import { StreamHost, hostedStream } from '../../utils/stream_host.ts'
import type { CommandFn } from '../../../config.ts'
import { type GenericCommand } from '../adapter.ts'
import { commandFiles, fileSize, resolveOrEmpty } from '../files.ts'

// A second operand that od may read as where to start, not as a file.
const OFFSET = /^\+?(?:0[xX][0-9a-fA-F]+|[0-7]+[bB]?)$/

const od: CommandFn = async (_client, paths, _texts, ctx) => {
  const files = commandFiles(ctx, paths)
  const resolved = await resolveOrEmpty(files, paths)
  // mirage-rs reads every option in the order typed, each value as typed,
  // and the operands, which an offset or a label may end. Mirrors the
  // Python builder.
  const spec = specOf('od')
  const fl = new FlagView(ctx.flags, spec)
  const placed = resolved.length === 2 && OFFSET.test(resolved[1]?.rawPath ?? '')
  if (!placed && fl.occurrences('N', 'read_bytes', 'j', 'skip_bytes', 'traditional').length === 0)
    files.readOperands(resolved, { stops: true })
  const options = fl
    .occurrences(...specFlagNames(spec))
    .map(([name, value]) => [name, typeof value === 'boolean' ? value : byteView(String(value))])
  const config: Record<string, util.JSONType> = {
    options,
    operands: resolved.map((path) => byteView(path.rawPath)),
  }
  const sized = files.answers('read_range') ? fileSize(files, ctx, true) : undefined
  const host = new StreamHost(resolved, files.read, ctx, true, 'od', undefined, false, sized)
  const io = new IOResult()
  return [hostedStream('od', config, host, io, ctx.signal), io]
}

export const BUILDER: GenericCommand = {
  name: 'od',
  read: true,
  streams: true,
  fn: od,
}
