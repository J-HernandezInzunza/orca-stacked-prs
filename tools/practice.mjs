// Makes a practice repo to try Restack, Push and Update on: `npm run practice`. Its origin is a folder beside it, so a push
// goes nowhere else. Running it again starts it over.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOME = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'stacked-prs-practice'))
/** Says the folder is ours to start over. */
const MARK = join(HOME, '.made-by-npm-run-practice')
const ORIGIN = join(HOME, 'origin.git')
const REPO = join(HOME, 'practice')

if (existsSync(HOME) && !existsSync(MARK)) {
  console.error(`${HOME} is already there and isn't a practice repo. Name another folder: npm run practice -- <folder>`)
  process.exit(1)
}
rmSync(HOME, { recursive: true, force: true })
mkdirSync(HOME, { recursive: true })
writeFileSync(MARK, '')

const git = (...args) => execFileSync('git', args, { cwd: existsSync(REPO) ? REPO : HOME, stdio: ['ignore', 'pipe', 'pipe'] })
const commit = (file, text, message) => {
  writeFileSync(join(REPO, file), text)
  git('add', file)
  git('commit', '-q', '-m', message)
}
/** A stack of three, each branch on the one below and pushed. */
function stack(key) {
  git('switch', '-q', 'develop')
  for (const n of [1, 2, 3]) {
    git('switch', '-q', '-c', `${key}_${n}`)
    commit(`${key}-${n}.txt`, `${key} step ${n}\n`, `Step ${n}`)
    git('push', '-q', '-u', 'origin', `${key}_${n}`)
  }
}
/** One more commit on a branch, which leaves the one above it behind. */
function moveOn(branch, file, text) {
  git('switch', '-q', branch)
  commit(file, text, 'One more change')
  git('push', '-q')
}

git('init', '-q', '--bare', '-b', 'develop', ORIGIN)
git('clone', '-q', ORIGIN, REPO)
git('config', 'user.name', 'Practice')
git('config', 'user.email', 'practice@example.com')
git('config', 'commit.gpgsign', 'false')
git('switch', '-q', '-c', 'develop')
commit('README.md', '# Practice\n', 'Start')
git('push', '-q', '-u', 'origin', 'develop')

stack('TOP-1')
moveOn('TOP-1_2', 'more.txt', 'more\n')

stack('MIDDLE-1')
moveOn('MIDDLE-1_1', 'more.txt', 'more\n')

stack('CONFLICT-1')
moveOn('CONFLICT-1_2', 'CONFLICT-1-3.txt', 'The same line, changed on both branches\n')

git('switch', '-q', 'develop')
commit('news.txt', 'news\n', 'Something new on develop')
git('push', '-q')
git('switch', '-q', 'TOP-1_3')

console.log(`A practice repo is ready. Add this folder to Orca as a project:

  ${REPO}

It opens on a stack whose top branch is behind. To see the others, switch branch in its terminal:

  git switch MIDDLE-1_3      the middle branch is behind
  git switch CONFLICT-1_3    Restack stops on a conflict
  git switch TOP-1_3         back to the first

There are no PRs, since its origin is only a folder. Run npm run practice again to start over.`)
