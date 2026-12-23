// Makes the listing's images in assets/ (what orca-plugin.json lists) from the real panel on one
// invented machine (src/testing/showcase.ts), focused differently for each panel, so the images agree.
// Run it after a UI change, before tagging a release:
//
//   npm run shots                       # Orca's window must be minimized (orca plugin shot needs it)
//   npm run shots -- --chrome /path/to/chrome
//   npm run shots -- --stage-only       # restage the last panel shots, e.g. after editing the copy
//   npm run shots -- --site <dir>       # only the site's panels, at Orca's zoom, into <dir> (see below)
//
// 1. `orca plugin shot . --scenario <name> --theme <light|dark>` draws each panel as Orca does, into
//    .orca/shots/listing/ (git ignores .orca/).
// 2. Each image is an HTML page staging those shots on a background with a line or two of copy,
//    rendered by a locally installed Chrome, Chromium or Edge in headless mode. Nothing is downloaded.
//
// Panel shots are at 1x (CSS pixels), so the staged images are 1600×1000 at 1x: upscaling to the
// listing's 2560×1600 would only blur the panels.
//
// --site skips the listing images and writes high-resolution panels for the tools-showcase site, each as
// <name>-light.png and <name>-dark.png. A shot's pixels follow Orca's zoom, so zoom Orca to about 200%
// (Cmd+0, then Cmd and + eight times) and minimize it first. It stops at any shot under 800 px wide,
// so a run without the zoom stops after one.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PANELS = join(ROOT, '.orca', 'shots', 'listing')
const OUT = join(ROOT, 'assets')
const STAGE = { width: 1600, height: 1000 }
/**
 * In CSS pixels. Fixed, since a shot's size otherwise follows Orca's window; tall enough for every panel whole.
 * The image is this times Orca's zoom: 474 px wide at one step in (Cmd+0, then Cmd and + once), as the listing's are.
 * Any narrower and showcase-list's "1 older stack" line is cut.
 */
const PANEL_SIZE = { width: 433, height: 3000 }

const arg = (name) => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1] : undefined
}

/** Each panel the images use: a check scenario in a theme. */
const PANEL_SHOTS = [
  ['showcase-list', 'light'],
  ['showcase-list', 'dark'],
  ['showcase-stack', 'light'],
  ['showcase-stack', 'dark'],
  ['showcase-repos', 'light'],
  ['showcase-bitbucket', 'light'],
  ['showcase-atlassian', 'dark'],
  ['showcase-atlassian-connected', 'dark'],
  ['showcase-claude-working', 'light'],
  ['showcase-claude-finished', 'light']
]

/** Each image: its file, its theme, its copy, and the panels it stages. Alt text and captions live in orca-plugin.json. */
const IMAGES = [
  {
    file: 'cover.png',
    theme: 'dark',
    icon: true,
    title: 'Stacked PRs',
    lede: "Stacked branches in Orca's sidebar, with every PR and build beside them.",
    points: ['Restack, update from develop and push the whole stack', 'PRs and CI from GitHub or Bitbucket', 'Close out a merged stack in one pass'],
    panels: ['showcase-list-dark', 'showcase-stack-dark']
  },
  {
    file: 'screenshot-light.png',
    theme: 'light',
    title: 'Stacked PRs',
    lede: 'Every stack on this machine, yours first.',
    body: 'Each stack shows its branches with their PRs and CI. Restack after a fix, update from develop, push with a lease.',
    panels: ['showcase-list-light', 'showcase-stack-light']
  },
  {
    file: 'screenshot-dark.png',
    theme: 'dark',
    title: 'Stacked PRs',
    lede: 'Every stack on this machine, yours first.',
    body: 'Each stack shows its branches with their PRs and CI. Restack after a fix, update from develop, push with a lease.',
    panels: ['showcase-list-dark', 'showcase-stack-dark']
  },
  {
    file: 'screenshot-repos.png',
    theme: 'light',
    title: 'Across repos and hosts',
    lede: 'A ticket split across repos is one stack, with a tab per repo.',
    body: "Bitbucket connects once with an API token, checked with Bitbucket before it's saved. GitHub goes through gh.",
    panels: ['showcase-repos-light', 'showcase-bitbucket-light']
  },
  {
    file: 'screenshot-atlassian.png',
    theme: 'dark',
    title: 'Connect once',
    lede: 'Bitbucket and your Jira team, on one page with one Save.',
    body: "The token is checked with Bitbucket before it's saved, kept in Orca's encrypted secrets, and never shown again.",
    panels: ['showcase-atlassian-dark', 'showcase-atlassian-connected-dark']
  },
  {
    file: 'screenshot-claude.png',
    theme: 'light',
    title: 'Conflicts, resolved',
    lede: 'When a restack conflicts, Claude Code can redo it and resolve it, one press away.',
    body: "It works in a terminal of that workspace and never pushes or forces anything. Ask each time, start automatically, or never: it's a setting.",
    panels: ['showcase-claude-working-light', 'showcase-claude-finished-light']
  }
]

/** The icon: three stacked branches, the top one slipped out of line. icon.png and the cover are drawn from it. */
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <!-- A stack of three branches. The top one has slipped out of line and is no longer joined to its parent. -->
  <defs>
    <linearGradient id="case" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#454a60"/><stop offset="1" stop-color="#232631"/></linearGradient>
    <linearGradient id="top" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#a79bff"/><stop offset="1" stop-color="#7f6ff0"/></linearGradient>
    <linearGradient id="middle" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#6ba6ff"/><stop offset="1" stop-color="#3f7ff0"/></linearGradient>
    <linearGradient id="bottom" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#5fd39a"/><stop offset="1" stop-color="#33ab6d"/></linearGradient>
  </defs>
  <rect width="1024" height="1024" rx="224" fill="url(#case)"/>
  <rect x="7" y="7" width="1010" height="1010" rx="217" fill="none" stroke="#fff" stroke-opacity=".16" stroke-width="14"/>
  <rect x="272" y="570" width="32" height="76" fill="#737b94"/>
  <rect x="320" y="192" width="512" height="160" rx="54" fill="url(#top)"/>
  <circle cx="416" cy="272" r="32" fill="#1b1e28"/>
  <rect x="192" y="416" width="512" height="160" rx="54" fill="url(#middle)"/>
  <circle cx="288" cy="496" r="32" fill="#1b1e28"/>
  <rect x="192" y="640" width="512" height="160" rx="54" fill="url(#bottom)"/>
  <circle cx="288" cy="720" r="32" fill="#1b1e28"/>
</svg>`

const THEMES = {
  light: { ink: '#16181d', soft: '#4d525e', background: '#ebebee', frame: '0 18px 50px rgb(20 22 30 / 0.16), 0 0 0 1px rgb(20 22 30 / 0.08)' },
  dark: {
    ink: '#ececf1',
    soft: '#a6a9b3',
    background:
      'radial-gradient(900px 600px at 78% 40%, rgb(76 141 255 / 0.16), transparent 70%), radial-gradient(700px 500px at 10% 90%, rgb(63 185 119 / 0.08), transparent 70%), #0b0b0d',
    frame: '0 18px 60px rgb(0 0 0 / 0.65), 0 0 0 1px #2f3038'
  }
}

const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')

function stagePage(image) {
  const theme = THEMES[image.theme]
  const icon = image.icon ? `<img class="icon" src="data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString('base64')}" alt="">` : ''
  const points = (image.points ?? []).map((p) => `<li>${escape(p)}</li>`).join('')
  const panels = image.panels.map((name) => `<img class="panel" src="${pathToFileURL(join(PANELS, `${name}.png`))}" alt="">`).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; }
    body { width: ${STAGE.width}px; height: ${STAGE.height}px; overflow: hidden; display: grid; grid-template-columns: 1fr auto;
      align-items: center; gap: 48px; padding: 0 72px; box-sizing: border-box; background: ${theme.background}; color: ${theme.ink};
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; }
    .icon { display: block; width: 112px; height: 112px; margin-bottom: 32px; }
    h1 { margin: 0 0 20px; font-size: 52px; font-weight: 680; letter-spacing: -0.02em; }
    p { margin: 0 0 18px; font-size: 22px; line-height: 1.45; color: ${theme.soft}; }
    p.lede { color: ${theme.ink}; }
    ul { margin: 12px 0 0; padding: 0 0 0 22px; display: grid; gap: 12px; font-size: 20px; color: ${theme.soft}; }
    .panels { display: flex; gap: 28px; align-items: flex-start; }
    /* At the shot's own size: 1x pixels, never scaled. */
    .panel { display: block; border-radius: 14px; box-shadow: ${theme.frame}; }
  </style></head><body>
    <div>${icon}<h1>${escape(image.title)}</h1><p class="lede">${escape(image.lede)}</p>${image.body ? `<p>${escape(image.body)}</p>` : ''}${points ? `<ul>${points}</ul>` : ''}</div>
    <div class="panels">${panels}</div>
  </body></html>`
}

const iconPage = () =>
  `<!doctype html><html><head><style>html,body{margin:0;background:transparent}img{display:block;width:512px;height:512px}</style></head><body><img src="data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString('base64')}" alt=""></body></html>`

function findChrome() {
  const given = arg('--chrome')
  if (given) return given
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ]
  const found = candidates.find((c) => existsSync(c))
  if (!found) throw new Error('No Chrome, Chromium or Edge found; pass --chrome /path/to/it.')
  return found
}

/** Renders `html` to `out` at `size` with headless Chrome, in a throwaway profile. */
function render(chrome, html, out, size, transparent = false) {
  const dir = mkdtempSync(join(tmpdir(), 'stacked-prs-shots-'))
  try {
    const page = join(dir, 'page.html')
    writeFileSync(page, html)
    execFileSync(
      chrome,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        '--allow-file-access-from-files',
        `--user-data-dir=${join(dir, 'profile')}`,
        `--window-size=${size.width},${size.height}`,
        ...(transparent ? ['--default-background-color=00000000'] : []),
        `--screenshot=${out}`,
        pathToFileURL(page).href
      ],
      { stdio: 'ignore' }
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** PNG width and height, from its IHDR chunk. */
function pngSize(path) {
  const bytes = readFileSync(path)
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

function shootPanels() {
  mkdirSync(PANELS, { recursive: true })
  for (const [scenario, theme] of PANEL_SHOTS) {
    shoot(scenario, theme, join(PANELS, `${scenario}-${theme}.png`), ['--width', String(PANEL_SIZE.width), '--height', String(PANEL_SIZE.height)])
    console.log(`panel  ${scenario} (${theme})`)
  }
}

/** One `orca plugin shot` of a scenario. --width and --height are CSS pixels; the image is that times Orca's zoom. */
function shoot(scenario, theme, out, size = []) {
  try {
    execFileSync('orca', ['plugin', 'shot', '.', '--scenario', scenario, '--theme', theme, ...size, '--out', out], {
      cwd: ROOT,
      stdio: ['ignore', 'ignore', 'pipe']
    })
  } catch (error) {
    throw new Error(`orca plugin shot failed on ${scenario} (${theme}). Is Orca's window minimized?\n${error.stderr ?? error.message}`)
  }
}

/** The site's panels: its file name and the scenario drawn, each in both themes. */
const SITE_PANELS = [
  ['list', 'showcase-list'],
  ['stack', 'showcase-stack'],
  ['repos', 'showcase-repos'],
  ['conflict', 'showcase-claude-working'],
  ['resolved', 'showcase-claude-finished']
]
/** In CSS pixels: wide enough that no line in showcase-list is cut, tall enough for every panel whole. */
const SITE_SIZE = { width: 480, height: 3000 }
const SITE_MIN_WIDTH = 800

function shootSite(dir) {
  mkdirSync(dir, { recursive: true })
  for (const [name, scenario] of SITE_PANELS) {
    for (const theme of ['light', 'dark']) {
      const out = join(dir, `${name}-${theme}.png`)
      shoot(scenario, theme, out, ['--width', String(SITE_SIZE.width), '--height', String(SITE_SIZE.height)])
      const { width, height } = pngSize(out)
      if (width < SITE_MIN_WIDTH) {
        throw new Error(
          `${name}-${theme}.png came out ${width} px wide, under ${SITE_MIN_WIDTH}. Zoom Orca in to about 200% (Cmd+0, then Cmd and + eight times), minimize it, and run this again.`
        )
      }
      console.log(`panel  ${name}-${theme}.png ${width}×${height}`)
    }
  }
}

/** The listing's limits (orca-plugin.v2 schema), checked on what was written. */
const LIMITS = {
  'icon.png': { kb: 256, min: [128, 128] },
  'cover.png': { kb: 1024, min: [800, 500] },
  screenshot: { kb: 1536, min: [1280, 800] }
}

function check(file) {
  const path = join(OUT, file)
  const { width, height } = pngSize(path)
  const kb = Math.round(statSync(path).size / 1024)
  const limit = LIMITS[file] ?? LIMITS.screenshot
  const problems = [
    ...(kb > limit.kb ? [`${kb} KB is over ${limit.kb} KB`] : []),
    ...(width < limit.min[0] || height < limit.min[1] ? [`${width}×${height} is under ${limit.min.join('×')}`] : [])
  ]
  console.log(`${problems.length ? 'TOO BIG' : 'image '}  ${file} ${width}×${height}, ${kb} KB${problems.length ? `: ${problems.join('; ')}` : ''}`)
  return problems.length === 0
}

try {
  if (process.argv.includes('--site')) {
    const site = arg('--site')
    if (!site || site.startsWith('--')) throw new Error('--site needs a directory: npm run shots -- --site <dir>')
    shootSite(resolve(site))
    process.exit(0)
  }
  const chrome = findChrome()
  if (!process.argv.includes('--stage-only')) shootPanels()
  mkdirSync(OUT, { recursive: true })
  render(chrome, iconPage(), join(OUT, 'icon.png'), { width: 512, height: 512 }, true)
  for (const image of IMAGES) render(chrome, stagePage(image), join(OUT, image.file), STAGE)
  const ok = ['icon.png', ...IMAGES.map((i) => i.file)].map(check).every(Boolean)
  if (!ok) process.exit(1)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
