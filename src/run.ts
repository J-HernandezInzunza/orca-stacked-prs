// Running the CLIs the worker shells out to: atlassian-toolkit's .mjs scripts, and executables like `gh` and `orca`.
import { execFile } from 'node:child_process'

export type Runner = (file: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

const run = (file: string, args: string[]): ReturnType<Runner> =>
  new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })

/** Runs a .mjs with the Node that runs this worker. */
export const runNode: Runner = (file, args) => run(process.execPath, [file, ...args])

/** Runs an executable directly. */
export const runFile: Runner = run
