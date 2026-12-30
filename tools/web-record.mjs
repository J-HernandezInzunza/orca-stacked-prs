// Records the web panel in Chrome on made-up stacks: `npm run web:record`. Chrome hands over each picture it drew and when,
// and ffmpeg makes film.mp4 from them.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openPanel, sleep, withChrome } from './chrome.mjs'
import { serve } from './web-server.mjs'

const OUT = process.argv[2] ?? join('.orca', 'web-film')
const FPS = 60

const { url, stop } = await serve()
mkdirSync(OUT, { recursive: true })

const pictures = []
let end
await withChrome(async (tab) => {
  const { send, on, js } = tab
  await send('Page.enable')
  await openPanel(tab, url, 'stack=none&theme=dark&wait=250,1400,1800', { width: 420, height: 480 })
  await sleep(800)

  on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    pictures.push({ at: metadata.timestamp, data: Buffer.from(data, 'base64') })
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

  end = Date.now() / 1000
})
stop()

/** Each frame of the film is the last picture drawn before it. */
const frames = []
for (let at = pictures[0].at, i = 0; at < end; at += 1 / FPS) {
  while (pictures[i + 1]?.at <= at) i++
  frames.push(pictures[i].data)
}
const film = join(OUT, 'film.mp4')
const pictureStream = ['-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(FPS), '-i', '-']
execFileSync('ffmpeg', ['-v', 'error', '-y', ...pictureStream, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-movflags', '+faststart', film], { input: Buffer.concat(frames), stdio: ['pipe', 'inherit', 'inherit'] })
console.log(`${film}: ${Math.round(frames.length / FPS)} s from ${pictures.length} pictures`)
