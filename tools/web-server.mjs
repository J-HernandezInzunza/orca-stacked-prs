// Serves the web panel to a plain browser, with a stand-in for Orca (src/testing/web-stage.ts). Like Orca, it needs no
// build: Node takes the types off each file as it's asked for.
//
//   npm run web      # prints addresses to open, on made-up stacks
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.ts': 'text/javascript' }
/** What Orca allows a plugin's page, so something it would block fails here too. */
const RULES = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'"

function read(path) {
  // Imports leave the ending off.
  const file = resolve(join(SRC, extname(path) ? path : `${path}.ts`))
  if (!file.startsWith(resolve(SRC))) throw new Error('Outside src')
  const text = readFileSync(file, 'utf8')
  const type = TYPES[extname(file)]
  if (type === TYPES['.ts']) return { type, body: stripTypeScriptTypes(text) }
  // Orca puts its own script first in the page; here that's the stand-in.
  return { type, body: text.replace('<script type="module"', '<script type="module" src="../testing/web-stage.ts"></script>\n    $&') }
}

/** Resolves with the page's address and a way to stop. Port 0 is any free one. */
export async function serve(port = 0) {
  const server = createServer(({ url }, response) => {
    try {
      const { type, body } = read(new URL(url, 'http://localhost').pathname)
      response.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': RULES, 'Cache-Control': 'no-store' }).end(body)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise((done) => server.listen(port, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${server.address().port}/web/index.html`, stop: () => server.close() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await serve(4173)
  console.log(`The web panel, on made-up stacks. Make the window narrow, like the sidebar.

  ${url}?stack=APP-51
  ${url}?stack=APP-42&theme=dark
  ${url}?stack=APP-51&twists=long-names,fourteen-branches
  ${url}?stack=none

In the browser's console, \`stage\` changes what happens next. Then press Refresh:

  stage.wait['prs.get'] = 10000            slow PRs
  stage.fail['prs.get'] = 'no network'     PRs that can't be read
  stage.fail = {}                          all well again
  stage.twists.add('bottom-landed')        the bottom branch has merged
  stage.setTheme('dark')`)
}
