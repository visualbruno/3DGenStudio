import process from 'node:process'
import { parseArgs } from 'node:util'
import { commands, describe, validateInput } from './commands.js'
import { Studio, StudioError } from './studio.js'

const maxInputBytes = 1024 * 1024
const usage = [
  'Usage: node cli/index.js [--base-url <origin>] <command> [--json <object|->]',
  '       [--fields <comma-separated-fields>] [--output json|ndjson]',
  '       node cli/index.js schema [dotted-command-name]',
  '       node cli/index.js [<command>] --help',
  '',
  'Commands:',
  ...Object.keys(commands).map(name => '  ' + name.replace('.', ' ')),
  '',
].join('\n')

function invalidArgument() {
  throw new StudioError('INVALID_ARGUMENT', 'cli')
}

function parseCommandLine() {
  let parsed
  try {
    parsed = parseArgs({
      options: {
        'base-url': { type: 'string' },
        json: { type: 'string' },
        fields: { type: 'string' },
        output: { type: 'string' },
        help: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: true,
      tokens: true,
    })
  } catch {
    invalidArgument()
  }
  const seen = new Set()
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) invalidArgument()
    seen.add(token.name)
  }
  return parsed
}

async function inputFrom(argument) {
  if (argument === undefined) return {}
  let text = argument
  if (argument === '-') {
    const chunks = []
    let size = 0
    try {
      for await (const chunk of process.stdin) {
        size += chunk.length
        if (size > maxInputBytes) invalidArgument()
        chunks.push(chunk)
      }
      text = Buffer.concat(chunks).toString('utf8')
    } catch {
      invalidArgument()
    }
  }
  if (Buffer.byteLength(text) > maxInputBytes) invalidArgument()
  try {
    return JSON.parse(text)
  } catch {
    invalidArgument()
  }
}

function writeText(stream, text) {
  return new Promise((resolve, reject) => {
    stream.write(text, error => error ? reject(error) : resolve())
  })
}

function writeJson(stream, value) {
  return writeText(stream, JSON.stringify(value) + '\n')
}

function outputOptions(command, values) {
  const { outputFields, outputFormats } = commands[command]
  const output = values.output ?? 'json'
  if (!outputFormats.includes(output)) invalidArgument()
  const fields = values.fields?.split(',')
  if (fields && (new Set(fields).size !== fields.length ||
      fields.some(field => !outputFields.includes(field)))) invalidArgument()
  return { output, fields }
}

function projectFields(result, fields) {
  if (!fields) return result
  const select = row => Object.fromEntries(fields.map(field => [field, row[field]]))
  return Array.isArray(result) ? result.map(select) : select(result)
}

async function main() {
  const { positionals, values } = parseCommandLine()
  const command = positionals.join('.')
  const hasOutputControls = values.fields !== undefined || values.output !== undefined
  if (positionals[0] === 'schema') {
    if (positionals.length > 2 || values['base-url'] !== undefined ||
        values.json !== undefined || hasOutputControls) invalidArgument()
    if (values.help) {
      if (positionals.length === 2) describe(positionals[1])
      await writeText(process.stdout, usage)
      return
    }
    await writeJson(process.stdout, describe(positionals[1]))
    return
  }
  // Operations use separate words, while schema inspection uses dotted names.
  if (positionals.length && (!Object.hasOwn(commands, command) || positionals.join(' ') !== command.replace('.', ' '))) {
    invalidArgument()
  }
  if (values.help || positionals.length === 0) {
    if (values.json !== undefined || hasOutputControls) invalidArgument()
    await writeText(process.stdout, usage)
    return
  }
  const input = await inputFrom(values.json)
  validateInput(command, input)
  const { output, fields } = outputOptions(command, values)
  const studio = await Studio.connect({ baseUrl: values['base-url'] }).catch(error => {
    if (values['base-url'] !== undefined && error instanceof StudioError && error.code === 'INVALID_ARGUMENT') {
      invalidArgument()
    }
    throw error
  })
  const result = projectFields(await commands[command].run(studio, input), fields)
  if (output === 'ndjson') {
    for (const row of result) await writeJson(process.stdout, row)
  } else {
    await writeJson(process.stdout, result)
  }
}

function errorExitCode(error) {
  if (['INVALID_ARGUMENT', 'ACCESS_DENIED', 'NOT_FOUND', 'ABORTED'].includes(error.code)) return 1
  if (error.code === 'HTTP_ERROR' && error.status !== 408 && error.status !== 429 && error.status < 500) return 1
  return 2
}

// Write callbacks handle failures; retain listeners for the subsequent error events.
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

try {
  await main()
} catch (error) {
  const details = error instanceof StudioError
    ? { code: error.code, operation: error.operation, message: error.message, status: error.status }
    : { code: 'INTERNAL_ERROR', operation: 'cli', message: 'Studio CLI failed' }
  process.exitCode = errorExitCode(details)
  try {
    await writeJson(process.stderr, details)
  } catch {
    process.exitCode = 2
  }
}
