// Records the web panel in Chrome on made-up stacks: `npm run web:record`. Chrome hands over each picture it drew and when,
// and ffmpeg makes film.mp4 from them.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPanel, sleep, withChrome } from './chrome.mjs'
import { serve } from './web-server.mjs'

const OUT = process.argv[2] ?? join('.orca', 'web-film')

const { url, stop } = await serve()
const drawn = mkdtempSync(join(tmpdir(), 'stacked-prs-film-'))
mkdirSync(OUT, { recursive: true })

await withChrome(async (tab) => {
  const { send, on, js } = tab
  await send('Page.enable')
  await openPanel(tab, url, 'stack=none&theme=dark&wait=250,1400,1800', { width: 420, height: 480 })
  await sleep(800)

  const pictures = []
  on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    pictures.push({ at: metadata.timestamp, data })
    void send('Page.screencastFrameAck', { sessionId })
  })
  await send('Page.startScreencast', { format: 'jpeg', quality: 92 })
  const refresh = (change) => js(`${change}; document.querySelector('#refresh').click()`)

  await sleep(500)
  // A stack that hasn't been seen: places first, then git, then its PRs.
  await js(`stage.focus('APP-51')`)
  await sleep(3500)
  await js(`document.querySelectorAll('.open')[1].click()`)
  await sleep(1800)
  await js(`document.querySelectorAll('.open')[1].click()`)
  await sleep(700)
  // GitHub can't be reached: what was read stays.
  await refresh(`stage.fail['prs.get'] = 'no network'`)
  await sleep(3800)
  // It's back, the build has passed, and the bottom branch has landed.
  await refresh(`stage.fail = {}; stage.twists.add('ci-passed').add('bottom-landed')`)
  await sleep(4000)
  // Another workspace, and back to one it knows.
  await js(`stage.focus('APP-42')`)
  await sleep(3000)
  await js(`stage.focus('APP-51')`)
  await sleep(2500)
  await send('Page.stopScreencast')

  const end = Date.now() / 1000
  const lines = pictures.map(({ at, data }, i) => {
    const file = `${String(i).padStart(4, '0')}.jpg`
    writeFileSync(join(drawn, file), Buffer.from(data, 'base64'))
    return `file '${file}'\nduration ${((pictures[i + 1]?.at ?? end) - at).toFixed(4)}`
  })
  writeFileSync(join(drawn, 'film.txt'), `${lines.join('\n')}\n`)
})
const film = join(OUT, 'film.mp4')
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-i', join(drawn, 'film.txt'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=60,format=yuv420p', '-movflags', '+faststart', film], { stdio: 'inherit' })
rmSync(drawn, { recursive: true, force: true })
console.log(film)
stop()
