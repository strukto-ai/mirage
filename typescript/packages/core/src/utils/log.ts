// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

/** How much a line matters, least first: Lambda's DEBUG, INFO, WARN and ERROR. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** What a sink gets besides the message: who logged it and, for a failure, the error. */
export interface LogAttributes {
  readonly logger: string
  readonly error?: unknown
}

/**
 * Where lines go. `console` fits, and so do Powertools' Logger, winston and
 * the AWS SDK's Logger, which all take `(message, attributes)`; pino takes
 * its fields first and needs a wrapper. A sink must not throw.
 */
export interface LogSink {
  debug(message: string, attributes: LogAttributes): void
  info(message: string, attributes: LogAttributes): void
  warn(message: string, attributes: LogAttributes): void
  error(message: string, attributes: LogAttributes): void
}

/** Logs one line, with the error that caused it when there is one. */
export type LogFn = (message: string, error?: unknown) => void

/**
 * A module's logger. A level that is off reads as `undefined`, so a call
 * site writes `logger.debug?.(...)` and builds no message nobody reads.
 */
export interface Logger {
  readonly name: string
  readonly debug: LogFn | undefined
  readonly info: LogFn | undefined
  readonly warn: LogFn | undefined
  readonly error: LogFn | undefined
}

/**
 * How Mirage logs. `level` is the floor for every logger, `levels` sets it
 * for a dotted name and everything under it (`mirage.workspace`), and
 * `sink` is where the lines go.
 */
export interface LoggingOptions {
  readonly level?: LogLevel
  readonly levels?: Readonly<Record<string, LogLevel>>
  readonly sink?: LogSink
}

const LEVELS: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 }

const CONSOLE_SINK: LogSink = {
  debug: (message, { error }) => {
    if (error === undefined) console.debug(message)
    else console.debug(message, error)
  },
  info: (message, { error }) => {
    if (error === undefined) console.info(message)
    else console.info(message, error)
  },
  warn: (message, { error }) => {
    if (error === undefined) console.warn(message)
    else console.warn(message, error)
  },
  error: (message, { error }) => {
    if (error === undefined) console.error(message)
    else console.error(message, error)
  },
}

class NamedLogger implements Logger {
  private static settings: Required<LoggingOptions> = {
    level: 'warn',
    levels: {},
    sink: CONSOLE_SINK,
  }
  private static readonly loggers = new Map<string, NamedLogger>()

  static readonly get = (name: string): Logger => {
    let logger = NamedLogger.loggers.get(name)
    if (logger === undefined) {
      logger = new NamedLogger(name)
      NamedLogger.loggers.set(name, logger)
    }
    return logger
  }

  static readonly configure = (options: LoggingOptions): Required<LoggingOptions> => {
    const previous = NamedLogger.settings
    NamedLogger.settings = {
      level: options.level ?? previous.level,
      levels: options.levels ?? previous.levels,
      sink: options.sink ?? previous.sink,
    }
    for (const logger of NamedLogger.loggers.values()) logger.refresh()
    return previous
  }

  private floor = LEVELS.warn
  private readonly emit: Readonly<Record<LogLevel, LogFn>>

  private constructor(readonly name: string) {
    this.refresh()
    const send =
      (level: LogLevel): LogFn =>
      (message, error) => {
        NamedLogger.settings.sink[level](
          message,
          error === undefined ? { logger: name } : { logger: name, error },
        )
      }
    this.emit = {
      debug: send('debug'),
      info: send('info'),
      warn: send('warn'),
      error: send('error'),
    }
  }

  get debug(): LogFn | undefined {
    return this.at('debug')
  }

  get info(): LogFn | undefined {
    return this.at('info')
  }

  get warn(): LogFn | undefined {
    return this.at('warn')
  }

  get error(): LogFn | undefined {
    return this.at('error')
  }

  private refresh(): void {
    const { levels, level } = NamedLogger.settings
    let match = ''
    for (const prefix of Object.keys(levels)) {
      if (
        (this.name === prefix || this.name.startsWith(`${prefix}.`)) &&
        prefix.length > match.length
      )
        match = prefix
    }
    this.floor = LEVELS[match === '' ? level : (levels[match] ?? level)]
  }

  private at(level: LogLevel): LogFn | undefined {
    return LEVELS[level] < this.floor ? undefined : this.emit[level]
  }
}

/** The logger named `name`, one per name, like Python's `logging.getLogger`. */
export const getLogger = NamedLogger.get

/**
 * Set how Mirage logs, and hand back the settings it replaced. Fields left
 * out keep their value. Until a host calls it, debug and info are off and
 * warnings and errors go to `console`, as Python's `logging` does with no
 * handler set.
 */
export const configureLogging = NamedLogger.configure
