import { CLI, CLIHandler, CommandSpec, IOResult, Argument } from '@struktoai/mirage-core'
import * as z from '@struktoai/mirage-core/zod'

const TallyConfig = z.object({ unit: z.string() })

function total(accessor, _paths, texts) {
  const sum = texts.reduce((acc, text) => acc + Number(text), 0)
  const line = `total ${sum} ${accessor.config.unit}\n`
  return [new TextEncoder().encode(line), new IOResult()]
}

export const TALLY = new CLI({
  spec: new CommandSpec({
    name: 'tally',
    description: 'Add numbers in a unit',
    subcommands: [
      new CommandSpec({
        name: 'sum',
        description: 'Sum the operands',
        arguments: [new Argument('values', { nargs: '*', metavar: '' })],
      }),
    ],
  }),
  handlers: { sum: new CLIHandler({ fn: total }) },
  configModel: TallyConfig,
})
