#!/usr/bin/env node
import { Command } from 'commander';
import { Orchestrator } from './orchestrator/orchestrator.js';
import { loadConfig } from './utils/config.js';
import chalk from 'chalk';
import { fileURLToPath } from 'url';
import { dirname, resolve, sep } from 'path';
import { ClaudeExecutor } from './agents/agent-executor.js';
import { rateLimitHold } from './utils/rate-limit-hold.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const BRAND = '#FF8C00';
const VERSION = '1.0.0';

function printBanner(target: string): void {
  const orange = chalk.hex(BRAND);
  const dim = chalk.gray;
  const INNER = 52;

  const pad = (s: string): string => {
    const max = INNER - 2;
    const visible = s.length > max ? '…' + s.slice(-(max - 1)) : s;
    return ' ' + visible + ' '.repeat(max - visible.length) + ' ';
  };

  const border = (ch: string) => orange(ch);
  const top = border('╭' + '─'.repeat(INNER) + '╮');
  const bot = border('╰' + '─'.repeat(INNER) + '╯');
  const blank = border('│') + ' '.repeat(INNER) + border('│');
  const row = (text: string, color: (s: string) => string = (s) => s) =>
    border('│') + color(pad(text)) + border('│');

  const wordmark = [
    '  ███████╗ █████╗ ███╗   ██╗██████╗ ██╗   ██╗ █████╗  █████╗ ',
    '  ██╔════╝██╔══██╗████╗  ██║██╔══██╗╚██╗ ██╔╝██╔══██╗██╔══██╗',
    '  ███████╗███████║██╔██╗ ██║██║  ██║ ╚████╔╝ ███████║███████║',
    '  ╚════██║██╔══██║██║╚██╗██║██║  ██║  ╚██╔╝  ██╔══██║██╔══██║',
    '  ███████║██║  ██║██║ ╚████║██████╔╝   ██║   ██║  ██║██║  ██║',
    '  ╚══════╝╚═╝  ╚═╝╚═╝  ╚═══╝╚═════╝    ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝',
  ];

  console.log();
  for (const line of wordmark) console.log(orange(line));
  console.log();
  console.log(top);
  console.log(row('✵ Welcome to Sandyaa', orange));
  console.log(blank);
  console.log(row('  Autonomous security bug hunter', (s) => s));
  console.log(row('  no API key  ·  powered by Claude Code', dim));
  console.log(blank);
  console.log(row('  target: ' + target, dim));
  console.log(row('  v' + VERSION, dim));
  console.log(bot);
  console.log();
}

const program = new Command();

program
  .name('sandyaa')
  .description('Autonomous security bug hunter - real exploits, no hallucination')
  .version('1.0.0')
  .argument('<target>', 'Path to target codebase or git URL')
  .option('-c, --config <path>', 'Path to config file', '.sandyaa/config.yaml')
  .option('--fresh', 'Start fresh analysis, ignore existing checkpoint')
  .option('--api-wait', 'On rate-limit, pause and poll the API instead of failing (Ctrl-C to stop)')
  .option('--api-wait-interval <seconds>', 'Polling interval for --api-wait (default 300)', (v) => parseInt(v, 10))
  .action(async (target: string, options) => {
    try {
      printBanner(target);

      // Validate target is provided
      if (!target || target.trim() === '') {
        console.error(chalk.red('Error: Target path or git URL is required'));
        console.log(chalk.yellow('\nUsage: sandyaa <target>'));
        console.log(chalk.gray('Examples:'));
        console.log(chalk.gray('  sandyaa /path/to/project'));
        console.log(chalk.gray('  sandyaa https://github.com/user/repo.git'));
        process.exit(1);
      }

      const config = await loadConfig(options.config);
      config.target.path = target;

      // ----- Rate-limit hold (--api-wait) configuration -----
      // CLI flag overrides config; otherwise use whatever loadConfig produced.
      const apiWaitCfg = config.provider?.api_wait || { enabled: false };
      const holdEnabled = !!(options.apiWait || apiWaitCfg.enabled);
      const holdInterval =
        (typeof options.apiWaitInterval === 'number' && options.apiWaitInterval > 0)
          ? options.apiWaitInterval
          : (apiWaitCfg.poll_interval_seconds ?? 300);
      rateLimitHold.configure({
        enabled: holdEnabled,
        pollIntervalSeconds: holdInterval,
        maxWaitMinutes: apiWaitCfg.max_wait_minutes ?? 'unlimited',
      });
      // Persist back into config so executors/orchestrator see the merged values.
      if (!config.provider) {
        config.provider = { primary: 'auto', fallback: 'gemini', autoSwitch: true };
      }
      config.provider.api_wait = {
        enabled: holdEnabled,
        poll_interval_seconds: holdInterval,
        max_wait_minutes: apiWaitCfg.max_wait_minutes ?? 'unlimited',
      };
      if (holdEnabled) {
        console.log(
          chalk.yellow(
            `\n[API-WAIT] Enabled — on rate-limit, will pause ${holdInterval}s between resume attempts. Ctrl-C to stop.\n`,
          ),
        );
      }

      // Manual stop: SIGINT requests a graceful shutdown of any active hold.
      let sigintCount = 0;
      process.on('SIGINT', () => {
        sigintCount++;
        if (sigintCount === 1) {
          console.log(chalk.yellow('\n[STOP] Manual stop requested — finishing current step and saving checkpoint...'));
          rateLimitHold.requestStop();
          // Force exit if a second Ctrl-C arrives or if not in a hold.
          setTimeout(() => process.exit(130), 30_000).unref();
        } else {
          console.log(chalk.red('\n[STOP] Force exit.'));
          process.exit(130);
        }
      });

      // Prevent scanning Sandyaa's own directory
      const sandyaaDir = resolve(__dirname, '..');
      const targetResolved = resolve(target);

      if (targetResolved === sandyaaDir || targetResolved.startsWith(sandyaaDir + sep)) {
        console.error(chalk.red('Error: Cannot analyze Sandyaa\'s own directory'));
        console.log(chalk.yellow('Please specify a different target project to analyze.'));
        process.exit(1);
      }

      // Set target path globally BEFORE any executors are created
      // This ensures ALL Claude CLI calls run in the target directory
      ClaudeExecutor.setGlobalTargetPath(targetResolved);

      const orchestrator = new Orchestrator(config);
      await orchestrator.run(options.fresh);

    } catch (error) {
      console.error(chalk.red('Error:'), error);
      process.exit(1);
    }
  });

program.parse();
