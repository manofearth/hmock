import { parseArgs } from 'node:util'

export function readPort(args: string[], envPort?: string): number {
  const { values } = parseArgs({ args, options: { port: { type: 'string' } } })
  const value = values.port ?? (envPort || '0')
  const port = Number(value)
  if (!/^\d+$/.test(value) || port > 65535) {
    throw new Error(`Invalid port ${JSON.stringify(value)}. Expected an integer from 0 to 65535.`)
  }
  return port
}
