export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface LogSink {
  readonly name: string;
  write(formattedLine: string, record: LogRecord): void;
}

const LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_KEY_PATTERN = /(api_?key|token|secret|password|authorization)/i;

function formatValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  const str = typeof value === "string" ? value : JSON.stringify(value);
  if (/^[A-Za-z0-9._:/@-]+$/.test(str) && str.length > 0) {
    return str;
  }
  return JSON.stringify(str);
}

export function formatLogLine(record: LogRecord): string {
  const parts: string[] = [
    `ts=${record.timestamp}`,
    `level=${record.level}`,
    `event=${formatValue(record.event)}`,
  ];

  for (const [key, rawValue] of Object.entries(record.fields)) {
    if (rawValue === undefined) continue;
    const safeValue = SECRET_KEY_PATTERN.test(key) ? "[REDACTED]" : rawValue;
    parts.push(`${key}=${formatValue(safeValue)}`);
  }

  return parts.join(" ");
}

export function createStderrSink(): LogSink {
  return {
    name: "stderr",
    write(line: string): void {
      process.stderr.write(`${line}\n`);
    },
  };
}

export interface LoggerOptions {
  readonly minLevel?: LogLevel;
  readonly sinks?: readonly LogSink[];
  readonly baseFields?: Readonly<Record<string, unknown>>;
}

/**
 * Structured key=value logger with fault-tolerant sink dispatch (SPEC Section 13.1-13.2).
 */
export class Logger {
  private readonly minLevel: LogLevel;
  private readonly sinks: readonly LogSink[];
  private readonly baseFields: Readonly<Record<string, unknown>>;

  constructor(options: LoggerOptions = {}) {
    this.minLevel = options.minLevel ?? "info";
    this.sinks = options.sinks ?? [createStderrSink()];
    this.baseFields = options.baseFields ?? {};
  }

  public child(fields: Readonly<Record<string, unknown>>): Logger {
    return new Logger({
      minLevel: this.minLevel,
      sinks: this.sinks,
      baseFields: { ...this.baseFields, ...fields },
    });
  }

  public debug(event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    this.log("debug", event, fields);
  }

  public info(event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    this.log("info", event, fields);
  }

  public warn(event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    this.log("warn", event, fields);
  }

  public error(event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    this.log("error", event, fields);
  }

  public log(level: LogLevel, event: string, fields: Readonly<Record<string, unknown>> = {}): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.minLevel]) {
      return;
    }

    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      event,
      fields: { ...this.baseFields, ...fields },
    };
    const formatted = formatLogLine(record);

    const failedSinks: Array<{ name: string; message: string }> = [];
    const healthySinks: LogSink[] = [];

    for (const sink of this.sinks) {
      try {
        sink.write(formatted, record);
        healthySinks.push(sink);
      } catch (caught: unknown) {
        const message = caught instanceof Error ? caught.message : String(caught);
        failedSinks.push({ name: sink.name, message });
      }
    }

    // Emit operator-visible warning through any remaining healthy sink (SPEC Section 13.2).
    if (failedSinks.length > 0 && healthySinks.length > 0) {
      for (const failure of failedSinks) {
        const warnRecord: LogRecord = {
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "log_sink_failed",
          fields: { sink: failure.name, error: failure.message },
        };
        const warnLine = formatLogLine(warnRecord);
        for (const sink of healthySinks) {
          try {
            sink.write(warnLine, warnRecord);
          } catch {
            // Avoid infinite recursion if a fallback sink fails mid-warning.
          }
        }
      }
    }
  }
}
