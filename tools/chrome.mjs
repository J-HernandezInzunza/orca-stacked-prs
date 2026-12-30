// An installed Chrome without a window, driven over its DevTools protocol with Node's own WebSocket. What the web panel's
// checks and recording share. Nothing is downloaded.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHROMES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
]

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** The first truthy answer, asking for up to 15 s, or as long as it's given. */
export async function until(ask, what, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const answer = await Promise.resolve().then(ask).catch(() => null)
    if (answer) return answer
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/**
 * Runs `use(tab)` in a Chrome with a profile of its own, and closes it after. The tab has:
 *   send(method, params)   a DevTools command, resolving with its result
 *   on(event, listener)    calls it with each such event
 *   js(code)               the code's value in the page
 */
export async function withChrome(use) {
  const chrome = CHROMES.find((path) => path && existsSync(path))
  if (!chrome) throw new Error('No Chrome found. Set CHROME_PATH to one.')
  const profile = mkdtempSync(join(tmpdir(), 'stacked-prs-chrome-'))
  const running = spawn(chrome, ['--headless=new', '--no-first-run', '--hide-scrollbars', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' })
  const exited = new Promise((done) => running.once('exit', done))
  try {
    // Chrome picks a free port and writes it down. On a cold machine its first start takes a while.
    const port = await until(() => readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 'Chrome to start', 60_000)
    const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((target) => target.type === 'page'), "Chrome's tab")
    return await use(await connect(page.webSocketDebuggerUrl))
  } finally {
    running.kill()
    await exited
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function connect(address) {
  const socket = new WebSocket(address)
  await new Promise((done, fail) => Object.assign(socket, { onopen: done, onerror: fail }))
  const waiting = new Map()
  const listeners = new Map()
  let last = 0
  socket.onmessage = ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data)
    if (method) return listeners.get(method)?.(params)
    const { done, fail } = waiting.get(id)
    waiting.delete(id)
    if (error) fail(new Error(error.message))
    else done(result)
  }
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      waiting.set(++last, { done, fail })
      socket.send(JSON.stringify({ id: last, method, params }))
    })
  return {
    send,
    on: (event, listener) => listeners.set(event, listener),
    async js(code) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: code, returnByValue: true, awaitPromise: true })
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    }
  }
}

/** Opens the panel at a size, as if for the first time unless `isReopened`. */
export async function openPanel({ send, js }, url, query, { width, height = 640, isReopened = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false })
  if (!isReopened) await send('Storage.clearDataForOrigin', { origin: new URL(url).origin, storageTypes: 'local_storage' })
  await send('Page.navigate', { url: 'about:blank' })
  await send('Page.navigate', { url: `${url}?${query}` })
  await until(() => js('!!window.stage && document.querySelector("#stack").children.length + !document.querySelector("#notice").hidden > 0'), 'the panel')
}
