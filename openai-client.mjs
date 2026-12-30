import OpenAI from 'openai';
import {validText} from './meta.mjs';
import {diagnoseAgentError} from './agent-errors.mjs';

// The saved WhatsApp agents supply the model, instructions and response format.
export const GENERAL_AGENT_ID = 'agent_6b3316da52048191a027f56faddbf0f3';
export const SALES_AGENT_ID = 'agent_6b33168f71dc8191b7e1eee08845a43f';

function salesReply(text) {
  let reply;
  try { reply = JSON.parse(text); } catch { throw new Error('Invalid Sales Agent JSON.'); }
  const messages = reply?.messages;
  if (!Array.isArray(messages) || Object.keys(reply).length !== 1 ||
      messages.length < 1 || messages.length > 2 || !messages.every(validText)) {
    throw new Error('Invalid Sales Agent messages.');
  }
  return {messages};
}

function reader(handler, onFailure) {
  return async args => {
    try {
      if (typeof handler !== 'function') throw new Error();
      const result = await handler(args);
      // Bare arrays are interpreted by the SDK as content blocks. Preserve record arrays as JSON.
      return Array.isArray(result) ? JSON.stringify(result) : result;
    } catch {
      onFailure();
      throw Error('Reader unavailable.');
    }
  };
}

function sessionAgent(agent_id, functions, names) {
  if (functions === undefined) return {agent_id};
  // Replace tools for this session only. The Agents API function type excludes
  // the Responses API's top-level strict flag. Retain the entire parameter schema.
  const tools = names.map(name => {
    const fn = functions?.[name];
    if (fn?.name !== name || fn.type !== 'function' || typeof fn.description !== 'string' ||
        fn.parameters?.type !== 'object') throw new Error('Invalid function definition: ' + name);
    return {type:'function', name, description:fn.description, parameters:fn.parameters};
  });
  return {agent_id, agent:{tools}};
}

async function runTurn(sessions, agent, input, toolHandlers, routed) {
  if (!validText(input.message) || !Array.isArray(input.history)) {
    throw new Error('Invalid conversation input.');
  }
  // One private turn per request. The backend supplies only this customer's history.
  // The SDK dispatches registered calls and returns results to the original session,
  // turn and call. Never dispatch those calls again on a requires_action event.
  let sessionId;
  try {
    const stream = await sessions.create({
      ...agent, environment: {type:'none'}, stream: true,
      input: JSON.stringify(input), toolHandlers
    });
    const result = await stream.finalResult();
    sessionId = result.session_id;
    if (result.turn.status !== 'completed') {
      throw Object.assign(Error('Incomplete turn.'), {reason:diagnoseAgentError(result.turn)});
    }
    if (routed?.() || result.output_text) return result.output_text;

    // Missing output in a completed stream can still be available in its saved items.
    let text = '';
    const items = sessions.turns.items.list(result.turn_id, {session_id: sessionId, order:'asc'});
    for await (const item of items) {
      if (item.turn_id !== result.turn_id || item.type !== 'message' || item.role !== 'assistant' ||
          item.status !== 'completed' || item.phase === 'commentary') continue;
      text += item.content.filter(part => part.type === 'output_text').map(part => part.text).join('');
    }
    return text;
  } catch (error) {
    // Never propagate raw provider errors, arguments, credentials or partial output to WhatsApp.
    sessionId ??= error?.session_id;
    if (sessionId && ['requires_action', 'observation'].includes(error?.reason)) {
      await sessions.events.create(sessionId, {events:[{type:'agent.session.input.cancel'}]}).catch(() => {});
    }
    throw Object.assign(Error('OpenAI agent turn did not complete.'), {reason:diagnoseAgentError(error)});
  } finally {
    // Dispose of this temporary session only. Never modify the shared saved agent.
    if (sessionId) await sessions.delete(sessionId).catch(() => {
      console.warn('OpenAI temporary session cleanup failed.');
    });
  }
}

export function createOpenAIAgents({
  client, apiKey, functions,
  generalId = GENERAL_AGENT_ID, salesId = SALES_AGENT_ID
} = {}) {
  if (!client) {
    apiKey ??= process.env.OPENAI_API_KEY;
    if (!apiKey?.trim()) throw new Error('OPENAI_API_KEY is not configured.');
    client = new OpenAI({apiKey, maxRetries:0, baseURL:'https://api.openai.com/v1',
      adminAPIKey:null, project:null, organization:null, webhookSecret:null,
      fetchOptions:{redirect:'error'}, logLevel:'off'});
  }
  const sessions = client.beta.agents.sessions;
  const general = sessionAgent(generalId, functions, ['route_to_specialist']);
  const sales = sessionAgent(salesId, functions, ['list_categories','read_catalogue', 'get_products']);
  return {
    async general({message, history = []}) {
      let request;
      let multiple = false;
      const text = await runTurn(sessions, general, {message, history}, {
        route_to_specialist(args) {
          if (request) multiple = true;
          request = {tool:'route_to_specialist', arguments:args};
          return 'Request recorded for backend validation. No transfer has been made.';
        }
      }, () => Boolean(request));
      if (multiple) throw new Error('Ambiguous specialist request.');
      // Only the backend may validate and start a specialist. Suppress any routing commentary.
      if (request) return request;
      if (!validText(text)) throw new Error('Invalid General Agent reply.');
      return {text};
    },

    async sales({message, history = [], intent, list_categories, read_catalogue, get_products}) {
      if (typeof intent !== 'string' || !intent.trim()) throw new Error('Missing sales intent.');
      // The SDK returns failed tools to the agent. Keep valid replies if it recovered.
      let readFailed=false;
      const wrap = fn => reader(fn, () => { readFailed=true; });
      try {
        const text = await runTurn(sessions, sales, {message, history, intent}, {
          list_categories:wrap(list_categories), read_catalogue:wrap(read_catalogue), get_products:wrap(get_products)
        });
        return salesReply(text);
      } catch (error) {
        if (readFailed && error.reason==='unknown') error.reason='catalogue';
        throw error;
      }
    }
  };
}
