#!/usr/bin/env node

import { createInterface } from 'node:readline';
import { Command } from 'commander';
import { ConversationManager } from './conversation/manager.js';
import { routeCliCommand } from './conversation/commands.js';
import { getAllTemplates } from './complaints/templates/index.js';
import { promptLabel } from './conversation/prompt-label.js';
import { withProgress, progressLabelForMessage } from './utils/progress.js';
import { loadEnv } from './utils/env.js';

const program = new Command();

program
  .name('311-voice')
  .description('NYC 311 Complaints via Natural Language')
  .option('--no-browser', 'Disable browser submission (save locally only)')
  .option('--verbose', 'Enable debug logging')
  .parse();

const options = program.opts<{ browser: boolean; verbose: boolean }>();

if (options.verbose) {
  process.env.LOG_LEVEL = 'debug';
}

function wrap(text: string, width: number): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  return [...lines, line].join('\n');
}

const WELCOME = `
╔══════════════════════════════════════════════════════════╗
║                     311-voice                             ║
║        NYC 311 Complaints via Natural Language           ║
╚══════════════════════════════════════════════════════════╝

Describe your issue in plain English. I'll gather the details, geocode the
location, open the right NYC 311 form in your browser, and hand you the final
click. Paste back the SR number and I'll track its status for you.

${wrap('Types: ' + getAllTemplates().map((t) => t.displayName.toLowerCase()).join(' · '), 76)}

Commands: "history" · "resume [id]" · "edit [id]" · "log <id> <sr>" · "delete <id>" · "track" · "unlink <id>" · "help" · "cancel" · "quit"
`;

const HELP = `
How this works:
1. Tell me what's wrong and where (e.g. "snow on the sidewalk at 123 Main St").
2. I confirm the details, then open the NYC 311 form in your browser with a
   copy-paste description and the exact spot to pin.
3. You do the final map-pin + Submit (NYC has no submission API, so this step
   is yours), then paste the SR number back to me.
4. Run "track" a day or two later to check the live status via NYC Open Data.

Commands:
  history          list your complaints and their status
  resume [id]      reopen a saved draft to finish filing
  edit [id]        review and update a saved draft before filing
  log <id> <sr>    attach an SR number to a saved draft
  delete <id>      remove a saved draft
  track            check filed complaints against NYC Open Data
  unlink <id>      unlink a complaint from its matched NYC Open Data record
  cancel           drop the complaint in progress
  help             show this (works any time)
  quit             exit
`;

async function main() {
  loadEnv();

  // Check for API key
  if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
    console.error('\n❌ GEMINI_API_KEY environment variable not set.');
    console.error('   Copy .env.example to .env and set GEMINI_API_KEY,');
    console.error('   or run: export GEMINI_API_KEY=your_key_here\n');
    process.exit(1);
  }

  console.log(WELCOME);

  if (!options.browser) {
    console.log('(Browser submission disabled - complaints will be saved locally)\n');
  }

  const manager = new ConversationManager(undefined, options.browser);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const prompt = () => {
    rl.question('\n' + promptLabel(manager.getState()), async (input) => {
      const trimmed = input.trim();

      if (!trimmed) {
        prompt();
        return;
      }

      try {
        const result = await routeCliCommand(trimmed, manager, HELP);
        if (result.handled) {
          if (result.output) {
            if (result.exit) {
              console.log(`\n${result.output}\n`);
            } else if (result.output === HELP) {
              console.log(HELP);
            } else {
              console.log('\n' + result.output);
            }
          }
          if (result.exit) {
            rl.close();
            process.exit(0);
          }
          prompt();
          return;
        }

        const progressLabel = progressLabelForMessage(manager.getState(), trimmed);
        const response = progressLabel
          ? await withProgress(progressLabel, () => manager.processMessage(trimmed))
          : await manager.processMessage(trimmed);
        console.log('\n' + response);
      } catch (error) {
        if (error instanceof Error) {
          console.error('\n❌ Error:', error.message);
        } else {
          console.error('\n❌ An unexpected error occurred');
        }
      }

      prompt();
    });
  };

  prompt();
}

main().catch((error) => {
  console.error('\n❌', error instanceof Error ? error.message : 'unexpected error');
  process.exit(1);
});
