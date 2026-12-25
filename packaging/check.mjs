import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import './runtime.mjs'
import { isWindows, claudePath, codexCommand, piPath } from './paths.mjs'
import 'sherpa-onnx-node'
import 'node:sqlite'

const codex = codexCommand()
const checks = isWindows
  ? [
      ['git/cmd/git.exe', ['--version']],
      ['node/ffmpeg.exe', ['-version']],
      ['git/usr/bin/bash.exe', ['--noprofile', '--norc', '-c', 'echo "Git Bash $BASH_VERSION" && test -r /dev/null']],
      [process.env.FORGE_CLAUDE, ['--version']],
      [process.execPath, [process.env.FORGE_CODEX, '--version']],
      [process.execPath, [process.env.FORGE_PI, '--version']],
    ]
  : [
      ['git', ['--version']],
      [join('tools', 'ffmpeg'), ['-version']],
      [claudePath(), ['--version']],
      [codex.program, [...codex.args, '--version']],
      [process.execPath, [piPath(), '--version']],
    ]
for (const [file, args] of checks)
  console.log(execFileSync(file, args, { encoding: 'utf8' }).split('\n')[0])
if (isWindows && !existsSync('git/usr/bin/bash.exe')) throw Error('Missing bash')
