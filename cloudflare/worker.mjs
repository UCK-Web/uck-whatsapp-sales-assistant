// The native Cloudflare entry point uses a same-Worker namespace binding.
// The handler shared with the local tests never loads Windows or Node dependencies.
import { DurableObject } from 'cloudflare:workers';
import router, { WebhookRelay as RelayHandler } from './relay.mjs';

export default {
  fetch(request, env, ctx) {
    return router.fetch(request, { ...env, RELAY: ctx.exports.WebhookRelay });
  }
};

export class WebhookRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.handler = new RelayHandler(ctx);
  }
  fetch(request) { return this.handler.fetch(request); }
  webSocketMessage(socket, data) { return this.handler.webSocketMessage(socket, data); }
  webSocketClose(socket) { this.handler.webSocketClose(socket); }
  webSocketError(socket) { this.handler.webSocketError(socket); }
}
