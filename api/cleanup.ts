import type { IncomingMessage, ServerResponse } from 'node:http'
import { cleanCloudSnapshots } from '../server/workbook-cloud.js'

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    res.writeHead(405).end()
    return
  }
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    res.writeHead(401).end()
    return
  }
  try {
    const deleted = await cleanCloudSnapshots()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ deleted }))
  } catch {
    res.writeHead(503).end()
  }
}
