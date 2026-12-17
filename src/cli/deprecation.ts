import type { Command } from 'commander'

/**
 * Commands whose data OpenCode's built-in `opencode stats` already covers.
 * Kept for now so users can compare outputs; removed after a deprecation period.
 */
const DEPRECATED: Record<string, string> = {
  overview: 'opencode stats',
  today: 'opencode stats --days 0',
  models: 'opencode stats --models',
  daily: 'opencode stats --days <n>',
}

const SILENCE_ENV = 'TACO_NO_DEPRECATION_WARNINGS'

export function applyDeprecations(program: Command): void {
  for (const cmd of program.commands) {
    const replacement = DEPRECATED[cmd.name()]
    if (!replacement) continue

    cmd.description(`${cmd.description()} [deprecated]`)
    cmd.hook('preAction', () => {
      const silence = process.env[SILENCE_ENV]
      if (silence && silence !== '0') return
      process.stderr.write(
        `Warning: 'taco ${cmd.name()}' is deprecated and will be removed in a future release. ` +
          `Use '${replacement}' instead (set ${SILENCE_ENV}=1 to hide this).\n`
      )
    })
  }
}
