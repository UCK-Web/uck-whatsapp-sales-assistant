import { bindings, defineConfig, exports } from 'cf/config';
import * as entrypoint from './worker.mjs' with { type: 'cf-worker' };
import config from './public-bindings.json' with { type: 'json' };

export default defineConfig(() => ({
  worker: {
    name: 'uck-whatsapp-webhook',
    compatibilityDate: '2026-06-01',
    entrypoint,
    workersDev: true,
    previewUrls: false,
    logpush: false,
    observability: { enabled: false, redactQueryString: true, logs: { enabled: false }, traces: { enabled: false } },
    exports: { WebhookRelay: exports.durableObject({ storage: 'sqlite' }) },
    env: {
      WEBHOOK_HOST: bindings.text(config.WEBHOOK_HOST),
      RELAY_KEY_HASH: bindings.text(config.RELAY_KEY_HASH),
      VERIFY_HASH: bindings.text(config.VERIFY_HASH)
    }
  }
}));
