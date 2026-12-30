import OpenAI from 'openai';
import {GENERAL_AGENT_ID, SALES_AGENT_ID} from './openai-client.mjs';

async function checkOne(client, id) {
  try {
    const agent = await client.beta.agents.retrieve(id);
    return agent?.id === id ? 'ok' : 'invalid';
  } catch (error) {
    switch (error?.status) {
      case 401: return 'unauthorized';
      case 403: return 'forbidden';
      case 404: return 'missing';
      case 429: return 'limited';
      default:
        return error instanceof OpenAI.APIConnectionError || error?.status === 408 || error?.status >= 500
          ? 'network' : 'invalid';
    }
  }
}

// Only inspect the two saved definitions. Never use machine credentials or return provider data.
export async function checkAgentAccess(apiKey, {transport} = {}) {
  const invalid = {general:'invalid', sales:'invalid'};
  if (typeof apiKey !== 'string' || !/^[!-~]+$/.test(apiKey.trim())) return invalid;
  try {
    const client = new OpenAI({
      apiKey:apiKey.trim(), adminAPIKey:null, webhookSecret:null, organization:null, project:null,
      baseURL:'https://api.openai.com/v1', maxRetries:0, timeout:10_000, logLevel:'off',
      fetch:transport, fetchOptions:{redirect:'error'}
    });
    const [general, sales] = await Promise.all([
      checkOne(client, GENERAL_AGENT_ID), checkOne(client, SALES_AGENT_ID)
    ]);
    return {general, sales};
  } catch {
    return invalid;
  }
}
