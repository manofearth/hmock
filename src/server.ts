import { createServer } from 'node:http'
import { readPort } from './cli.ts'
import { createHandler } from './handler.ts'

let port: number
try {
  port = readPort(process.argv.slice(2), process.env.PORT)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
const handle = createHandler()
const server = createServer(async (request, response) => {
  try {
    const reply = await handle(request)
    response.writeHead(reply.status, reply.headers)
    response.end(reply.body)
  } catch (error) {
    if (request.destroyed || response.destroyed) return
    console.error(error)
    response.writeHead(500)
    response.end()
  } finally {
    request.resume()
  }
})

server.listen(port, '127.0.0.1', () => {
  const address = server.address()
  if (address && typeof address !== 'string') console.log(`hmock listening at http://127.0.0.1:${address.port}`)
})
