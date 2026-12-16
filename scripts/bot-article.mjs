import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBotHost } from '../src/bot/host.mjs';
import { loadSettings } from '../src/bot/settings.mjs';
import { createArticleRunner } from '../src/bot/article-desk.mjs';

export async function startArticleDesk(env = process.env) {
  if (!env.BOT_CONFIG || env.BOT_MODEL_KEY || env.BOT_NEWS_SITE_ORIGIN || env.BOT_RECOVERY) {
    throw new Error('Use a dedicated owner profile without paid or publishing providers.');
  }
  const settings = loadSettings(env);
  const runner = createArticleRunner(settings);
  const host = await createBotHost({ env, settings });
  try {
    host.daemon.useArticleDesk(runner);
    await host.start();
    return host;
  } catch (error) {
    await host.stop();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const host = await startArticleDesk();
    const stop = () => host.stop().catch(() => {
      console.error('Unable to stop the article desk cleanly.');
      process.exitCode = 1;
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error('Article desk unavailable:', error.code ?? error.name);
    process.exitCode = 1;
  }
}
