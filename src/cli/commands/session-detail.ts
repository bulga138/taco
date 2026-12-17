import type { Command } from 'commander'
import chalk from 'chalk'
import * as readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import { getDbAsync } from '../../data/db.js'
import { loadSessionDetail, loadSessions } from '../../data/queries.js'
import type { SessionDetail, SessionMessage } from '../../data/queries.js'
import { getConfig } from '../../config/index.js'
import { formatTokens, formatCost } from '../../utils/formatting.js'
import { getColors } from '../../theme/index.js'
import { formatDuration } from '../../utils/dates.js'

export function registerSessionDetailCommand(program: Command): void {
  program
    .command('session [id]')
    .description(
      'Show detailed breakdown of an OpenCode session. ' +
        'Omit [id] to pick from an interactive list.'
    )
    .option('--db <path>', 'Override OpenCode database path')
    .option('--tools', 'Show per-message tool call list', false)
    .option('--format <fmt>', 'Output format: visual | json (default: visual)')
    .action(async (id: string | undefined, opts) => {
      const config = getConfig()
      const db = await getDbAsync(opts.db ?? config.db)
      const format = opts.format ?? config.defaultFormat ?? 'visual'

      // Non-interactive (JSON/CSV/format) path — called with explicit ID
      if (id && format !== 'visual') {
        const detail = loadSessionDetail(db, id)
        if (!detail) {
          console.error(`Session not found: ${id}`)
          process.exit(1)
        }
        process.stdout.write(JSON.stringify({ detail }, null, 2) + '\n')
        return
      }

      // If an explicit ID was passed (non-TUI), render detail and exit
      if (id) {
        await renderDetailAndExit(db, id, opts, /*fromTui=*/ false)
        return
      }

      // No ID — TUI picker loop: list → detail → list → detail → …
      await runTuiLoop(db, opts)
    })
}

/** Load and display one session's detail, then exit (static CLI usage). */
async function renderDetailAndExit(
  db: Awaited<ReturnType<typeof getDbAsync>>,
  id: string,
  opts: Record<string, unknown>,
  fromTui: boolean
): Promise<void> {
  const detail = loadSessionDetail(db, id)
  if (!detail) {
    console.error(`Session not found: ${id}`)
    console.error('Run `taco sessions` to list recent sessions.')
    process.exit(1)
  }

  const output = formatSessionDetail(detail, opts.tools as boolean)

  if (!fromTui) {
    // Static mode — write and let commander exit naturally
    process.stdout.write(output)
    return
  }

  // TUI mode — write detail then show a navigation footer
  process.stdout.write('\x1B[2J\x1B[H') // clear
  process.stdout.write(output)
}

/**
 * Main TUI loop: show list → user selects → show detail with back navigation.
 * Keeps the terminal raw while navigating; restores it on exit.
 */
async function runTuiLoop(
  db: Awaited<ReturnType<typeof getDbAsync>>,
  opts: Record<string, unknown>
): Promise<void> {
  if (!process.stdout.isTTY) {
    // Non-interactive — just print the most recent session and exit
    const sessions = loadSessions(db).slice(-1)
    if (sessions[0]) await renderDetailAndExit(db, sessions[0].id, opts, false)
    process.exit(0)
  }

  readline.emitKeypressEvents(process.stdin)
  process.stdin.setRawMode(true)

  const restoreTerminal = () => {
    try {
      process.stdin.setRawMode(false)
      process.stdin.pause()
    } catch {
      /* ignore */
    }
  }

  process.on('exit', restoreTerminal)
  process.on('SIGTERM', () => {
    restoreTerminal()
    process.exit(0)
  })

  while (true) {
    const picked = await pickSessionFromList(db)

    if (!picked) {
      // User quit from the list
      restoreTerminal()
      process.stdout.write('\x1B[2J\x1B[H')
      process.exit(0)
    }

    // Render the detail
    await renderDetailAndExit(db, picked, opts, true)

    // Show footer and wait for keypress
    const footer = chalk.dim('\n  ← b: back to list   o: open in OpenCode   q / Enter: quit\n')
    process.stdout.write(footer)

    const action = await waitForDetailKey()
    if (action === 'back') continue // go back to list
    if (action === 'open') {
      restoreTerminal()
      const directory = loadSessions(db).find(s => s.id === picked)?.directory
      spawnSync('opencode', ['--session', picked], {
        cwd: directory ?? undefined,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      })
      process.stdout.write('\x1B[2J\x1B[H')
      process.exit(0)
    }
    // 'quit' or anything else
    restoreTerminal()
    process.stdout.write('\x1B[2J\x1B[H')
    process.exit(0)
  }
}

/** Wait for a single keypress on the detail screen. Returns 'back', 'open' or 'quit'. */
function waitForDetailKey(): Promise<'back' | 'open' | 'quit'> {
  return new Promise(resolve => {
    const onKey = (_: string, key: readline.Key) => {
      if (!key) return
      if (key.name === 'b') {
        process.stdin.off('keypress', onKey)
        resolve('back')
      } else if (key.name === 'o') {
        process.stdin.off('keypress', onKey)
        resolve('open')
      } else if (
        key.name === 'q' ||
        key.name === 'return' ||
        key.name === 'enter' ||
        (key.ctrl && key.name === 'c')
      ) {
        process.stdin.off('keypress', onKey)
        resolve('quit')
      }
    }
    process.stdin.on('keypress', onKey)
  })
}

// ─── Interactive session list picker ─────────────────────────────────────────
// Assumes stdin is already in raw mode (set by runTuiLoop).

async function pickSessionFromList(
  db: Awaited<ReturnType<typeof getDbAsync>>
): Promise<string | null> {
  const sessions = loadSessions(db).slice(-50).reverse()
  if (sessions.length === 0) {
    process.stdout.write('No sessions found in the database.\n')
    return null
  }

  const useColor = process.stdout.isTTY !== false
  const colors = getColors()
  let selected = 0
  const total = sessions.length

  const renderList = () => {
    process.stdout.write('\x1B[2J\x1B[H')
    process.stdout.write(
      (useColor
        ? `${colors.header.bold('TACO')} — Select a session\n`
        : 'TACO — Select a session\n') +
        chalk.dim('  ↑/↓  j/k  navigate    Enter  open    q  quit\n\n')
    )

    const visible = Math.min(total, 22)
    const start = Math.max(0, Math.min(selected - Math.floor(visible / 2), total - visible))

    for (let i = start; i < start + visible; i++) {
      const s = sessions[i]!
      const isSel = i === selected
      const date = new Date(s.timeUpdated).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
      const title = (s.title ?? '(untitled)').slice(0, 48).padEnd(48)
      const dir = (s.directory ?? '').split('/').slice(-2).join('/').slice(0, 24)
      const line = `  ${isSel ? '▶' : ' '} ${title}  ${chalk.dim(date)}  ${chalk.dim(dir)}`
      process.stdout.write((isSel && useColor ? chalk.bold(chalk.cyan(line)) : line) + '\n')
    }

    if (total > visible) {
      process.stdout.write(chalk.dim(`\n  … ${total - visible} more sessions\n`))
    }
  }

  renderList()

  return new Promise(resolve => {
    const onKey = (_: string, key: readline.Key) => {
      if (!key) return
      if (key.name === 'up' || key.name === 'k') {
        selected = Math.max(0, selected - 1)
        renderList()
      } else if (key.name === 'down' || key.name === 'j') {
        selected = Math.min(total - 1, selected + 1)
        renderList()
      } else if (key.name === 'return' || key.name === 'enter') {
        process.stdin.off('keypress', onKey)
        resolve(sessions[selected]?.id ?? null)
      } else if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
        process.stdin.off('keypress', onKey)
        resolve(null)
      }
    }
    process.stdin.on('keypress', onKey)
  })
}

// ─── Visual formatter ─────────────────────────────────────────────────────────

function formatSessionDetail(detail: SessionDetail, showTools: boolean): string {
  const useColor = process.stdout.isTTY !== false
  const colors = getColors()
  const dim = (s: string) => (useColor ? chalk.dim(s) : s)
  const bold = (s: string) => (useColor ? chalk.bold(s) : s)
  const divider = (len = 60) => (useColor ? colors.muted('─'.repeat(len)) : '─'.repeat(len))
  const kv = (label: string, value: string) => `  ${label.padEnd(22)} ${value}`

  const lines: string[] = []

  // ── Header ──
  const title = detail.title ?? '(untitled session)'
  lines.push(
    useColor
      ? `\n${colors.header.bold('TACO')} — Session · ${title}\n`
      : `\nTACO — Session · ${title}\n`
  )

  // ── Session metadata ──
  const created = new Date(detail.timeCreated).toLocaleString()
  const updated = new Date(detail.timeUpdated).toLocaleString()
  const durationMs = detail.timeUpdated - detail.timeCreated
  const dir = detail.directory ?? '—'

  lines.push(kv('Session ID:', detail.sessionId))
  lines.push(kv('Directory:', dir.length > 55 ? '…' + dir.slice(-54) : dir))
  lines.push(kv('Started:', created))
  lines.push(kv('Last active:', updated))
  lines.push(kv('Duration:', formatDuration(durationMs)))
  if (detail.summaryFiles && detail.summaryFiles > 0) {
    const adds = detail.summaryAdditions ?? 0
    const dels = detail.summaryDeletions ?? 0
    lines.push(
      kv(
        'Files changed:',
        `${detail.summaryFiles}  ${useColor ? chalk.green(`+${adds}`) : `+${adds}`} ${useColor ? chalk.red(`-${dels}`) : `-${dels}`}`
      )
    )
  }

  lines.push('')
  lines.push('  ' + divider(56))
  lines.push('')

  // ── Aggregate token + cost summary (from opencode.db) ──
  const assistantMsgs = detail.messages.filter(m => m.role === 'assistant')
  const userMsgs = detail.messages.filter(m => m.role === 'user')

  let totalIn = 0,
    totalOut = 0,
    totalCacheR = 0,
    totalCacheW = 0,
    totalReason = 0
  let totalCost = 0,
    totalTok = 0
  const toolCounts: Record<string, number> = {}
  const modelCounts: Record<string, number> = {}
  const agentCounts: Record<string, number> = {}
  const finishCounts: Record<string, number> = {}

  for (const m of assistantMsgs) {
    totalIn += m.tokens.input
    totalOut += m.tokens.output
    totalCacheR += m.tokens.cacheRead
    totalCacheW += m.tokens.cacheWrite
    totalReason += m.tokens.reasoning
    totalTok += m.tokens.total
    totalCost += m.cost
    if (m.modelId) modelCounts[m.modelId] = (modelCounts[m.modelId] ?? 0) + 1
    if (m.agent) agentCounts[m.agent] = (agentCounts[m.agent] ?? 0) + 1
    if (m.finish) finishCounts[m.finish] = (finishCounts[m.finish] ?? 0) + 1
    for (const t of m.tools) toolCounts[t.tool] = (toolCounts[t.tool] ?? 0) + 1
  }

  const totalTools = Object.values(toolCounts).reduce((s, n) => s + n, 0)
  const cacheReadPct = totalTok > 0 ? ((totalCacheR / totalTok) * 100).toFixed(1) : '0.0'

  lines.push(bold('  Token usage'))
  lines.push('')
  lines.push(kv('  Total tokens:', formatTokens(totalTok)))
  lines.push(kv('  Input:', formatTokens(totalIn)))
  lines.push(kv('  Output:', formatTokens(totalOut)))
  if (totalCacheR > 0)
    lines.push(
      kv('  Cache read:', `${formatTokens(totalCacheR)}  ${dim(`(${cacheReadPct}% of total)`)}`)
    )
  if (totalCacheW > 0) lines.push(kv('  Cache write:', formatTokens(totalCacheW)))
  if (totalReason > 0) lines.push(kv('  Reasoning:', formatTokens(totalReason)))
  lines.push('')
  lines.push(kv('  Cost:', formatCost(totalCost)))
  lines.push(kv('  Messages:', `${assistantMsgs.length} assistant  ${userMsgs.length} user`))
  lines.push(kv('  Tool calls:', String(totalTools)))

  // ── Models ──
  if (Object.keys(modelCounts).length > 0) {
    lines.push('')
    lines.push(bold('  Models'))
    lines.push('')
    for (const [model, count] of Object.entries(modelCounts).sort((a, b) => b[1] - a[1])) {
      lines.push(`    ${model.padEnd(45)} ${String(count).padStart(4)} msgs`)
    }
  }

  // ── Agents ──
  if (Object.keys(agentCounts).length > 1) {
    lines.push('')
    lines.push(bold('  Agents'))
    lines.push('')
    for (const [agent, count] of Object.entries(agentCounts).sort((a, b) => b[1] - a[1])) {
      lines.push(`    ${agent.padEnd(20)} ${String(count).padStart(4)} msgs`)
    }
  }

  // ── Tool call breakdown ──
  if (Object.keys(toolCounts).length > 0) {
    lines.push('')
    lines.push(bold('  Tool calls'))
    lines.push('')
    const sorted = Object.entries(toolCounts).sort((a, b) => b[1] - a[1])
    const maxCount = sorted[0]?.[1] ?? 1
    for (const [tool, count] of sorted) {
      const bar = '█'.repeat(Math.max(1, Math.round((count / maxCount) * 20)))
      lines.push(
        `    ${tool.padEnd(40)} ${String(count).padStart(4)}  ${useColor ? chalk.cyan(bar) : bar}`
      )
    }
  }

  // ── Finish reasons ──
  if (Object.keys(finishCounts).length > 0) {
    const hasInteresting = Object.keys(finishCounts).some(k => k !== 'stop')
    if (hasInteresting) {
      lines.push('')
      lines.push(bold('  Finish reasons'))
      lines.push('')
      for (const [reason, count] of Object.entries(finishCounts).sort((a, b) => b[1] - a[1])) {
        const colorFn = reason === 'stop' ? dim : reason === 'error' ? chalk.red : chalk.yellow
        const label = useColor ? colorFn(reason) : reason
        lines.push(`    ${label.padEnd(useColor ? 35 : 20)} ${count}`)
      }
    }
  }

  // ── Per-message timeline (--tools flag) ──
  if (showTools) {
    lines.push('')
    lines.push('  ' + divider(56))
    lines.push('')
    lines.push(bold('  Message timeline'))
    lines.push('')

    for (const msg of detail.messages) {
      lines.push(...formatMessageRow(msg, useColor, dim, colors))
    }
  }

  lines.push('')
  return lines.join('\n')
}

function formatMessageRow(
  msg: SessionMessage,
  useColor: boolean,
  dim: (s: string) => string,
  colors: ReturnType<typeof getColors>
): string[] {
  const lines: string[] = []
  const time = new Date(msg.timeCreated).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })

  if (msg.role === 'user') {
    lines.push(dim(`  [${time}] user`))
    return lines
  }

  const model = msg.modelId ?? 'unknown'
  const agent = msg.agent ?? ''
  const cost = formatCost(msg.cost)
  const tok = formatTokens(msg.tokens.total)
  const durationMs = msg.timeCompleted ? msg.timeCompleted - msg.timeCreated : null
  const dur = durationMs ? `  ${(durationMs / 1000).toFixed(1)}s` : ''
  const toolLen = msg.tools.length

  const header = useColor
    ? `  [${time}] ${colors.value(model)} ${colors.muted(`(${agent})`)}  ${colors.highlight(tok)}  ${colors.warning(cost)}${dur}  ${toolLen > 0 ? chalk.cyan(`${toolLen} tools`) : ''}`
    : `  [${time}] ${model} (${agent})  ${tok}  ${cost}${dur}  ${toolLen > 0 ? `${toolLen} tools` : ''}`

  lines.push(header)

  // Token breakdown
  if (msg.tokens.cacheRead > 0 || msg.tokens.reasoning > 0) {
    const parts = [`in:${formatTokens(msg.tokens.input)}`, `out:${formatTokens(msg.tokens.output)}`]
    if (msg.tokens.cacheRead > 0) parts.push(`cacheR:${formatTokens(msg.tokens.cacheRead)}`)
    if (msg.tokens.cacheWrite > 0) parts.push(`cacheW:${formatTokens(msg.tokens.cacheWrite)}`)
    if (msg.tokens.reasoning > 0) parts.push(`reason:${formatTokens(msg.tokens.reasoning)}`)
    lines.push(dim(`             ${parts.join('  ')}`))
  }

  // Tool calls
  for (const t of msg.tools) {
    const statusColor =
      t.status === 'completed' ? chalk.green : t.status === 'error' ? chalk.red : chalk.yellow
    const status = useColor ? statusColor('●') : t.status === 'completed' ? '✓' : '✗'
    const trunc = t.outputTruncated ? dim(' [truncated]') : ''
    const summary = t.inputSummary ? dim(`  ${t.inputSummary}`) : ''

    lines.push(`    ${status} ${t.tool}${summary}${trunc}`)
  }

  return lines
}
