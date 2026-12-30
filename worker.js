import { httpServerHandler } from 'cloudflare:node';
import { app } from './index.js';

const PORT = 8000;
app.listen(PORT);

export default {
  ...httpServerHandler({ port: PORT }),
  // Optional hook if you enable "triggers.crons" in wrangler.jsonc
  async scheduled(controller, env, ctx) {
    console.log('[Cloudflare Cron] Triggered:', controller.cron, new Date().toISOString());
  },
};
