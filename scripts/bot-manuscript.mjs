import { readFileSync } from 'node:fs';
import { createBotHost } from '../src/bot/host.mjs';
import { loadSettings } from '../src/bot/settings.mjs';
import { privateManuscript } from '../src/bot/owner-manuscript.mjs';
import { verifyAdminPassword } from '../src/security/admin-auth.mjs';

let host;
try {
  process.umask(0o077);
  const { BOT_CONFIG, BOT_OWNER_PASSWORD_HASH } = process.env;
  const action = process.argv[2];
  if (!BOT_CONFIG || !BOT_OWNER_PASSWORD_HASH || process.argv.length !== 3 || !['write','read','review','revise'].includes(action) ||
      process.env.BOT_RECOVERY || process.env.BOT_MODEL_KEY || process.env.BOT_NEWS_SITE_ORIGIN ||
      !await verifyAdminPassword(readFileSync(0, 'utf8').replace(/\r?\n$/u, ''), BOT_OWNER_PASSWORD_HASH)) {
    throw new Error('An explicit owner instruction is required.');
  }
  const env = { BOT_CONFIG, BOT_OWNER_PASSWORD_HASH };
  const settings = loadSettings(env);
  if (settings.mode !== 'real' || !settings.manuscriptGrant || settings.sources?.length || settings.browserWorkers?.length ||
      settings.dev || settings.notificationUrl || settings.newsSiteOrigin || settings.publicNewsWorkers || settings.taskProviderQuota) {
    throw new Error('Use a dedicated private article profile.');
  }
  // Offline owner command. Do not start the HTTP listener, scheduler or source-review workers.
  host = await createBotHost({ env, settings });
  const result = await privateManuscript(host, action);
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  console.error('Private manuscript unavailable:', error.code ?? error.name);
  process.exitCode = 1;
} finally {
  await host?.stop();
}
