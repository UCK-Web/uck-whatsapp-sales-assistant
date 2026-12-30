import {createConversation} from './conversation.mjs';
import {createMetaChannel,createAgentWebhook} from './agent-webhook.mjs';
import {createOpenAIAgents} from './openai-client.mjs';
import {functions} from './tool-contracts.mjs';
import {orderMapping} from './order-mapping.mjs';

// No global listeners, credentials, model calls or writes on module import.
// The interactive local check supplies its own agents and outbound transport.
// For a future connected run, customer-specific terms must be supplied by
// the backend order mapping. The default is strictly read-only.
export function createRev09Backend({recipient,appSecret,verifyToken,token,transport,
  agents,client,book,prepareOrder,accounting,onResult,onError}) {
  if(!book || (!agents && !client) || typeof transport!=='function')
    throw Error('Explicit readers, agent client and messaging transport are required');
  const channel=createMetaChannel({token,recipient,transport});
  const handle=createConversation({recipient,agents:agents??createOpenAIAgents({client,functions}),
    book,channel,prepareOrder:prepareOrder??(accounting && orderMapping(accounting)),accounting});
  return createAgentWebhook({recipient,appSecret,verifyToken,onError,
    async onText(input) {
      const result=await handle(input);
      await onResult?.(result);
    }
  });
}
