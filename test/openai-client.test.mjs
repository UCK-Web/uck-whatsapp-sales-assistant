import test from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import {createOpenAIAgents, GENERAL_AGENT_ID, SALES_AGENT_ID} from '../openai-client.mjs';
import {functions, salesIntent, salesReaders} from '../tool-contracts.mjs';
import {createConversation} from '../conversation.mjs';
import {orderMapping} from '../order-mapping.mjs';
import {diagnoseAgentError, safeReason} from '../agent-errors.mjs';

// Run the actual SDK against in-memory SSE responses. No credentials or network required.
const session = {id:'session_local', required_actions:[]};
const turn = {id:'turn_local', session_id:session.id, subagent_id:null};
function messageItem(text, phase='final_answer') {
  return {id:'msg_' + phase, type:'message', role:'assistant', turn_id:turn.id,
    phase, status:'completed', content:[{type:'output_text', text}]};
}
function fixture({calls = [], text, savedText, status='completed', functions, failure} = {}) {
  const requests = [];
  const events = [
    {type:'agent.session.created', session},
    {type:'agent.session.turn.created', turn_id:turn.id, turn:{...turn, status:'in_progress'}},
    {type:'agent.session.turn.item.done', output_index:0, item:messageItem('Never forward.', 'commentary')}
  ];
  for (const [i, [name, args]] of calls.entries()) {
    const item = {type:'function_call', turn_id:turn.id, call_id:'call_' + i, name, arguments:args};
    events.push({type:'agent.session.turn.item.added', item, turn_id:turn.id},
      {type:'agent.session.requires_action', session:{...session, required_actions:[item]}});
  }
  if (text !== undefined) events.push({type:'agent.session.turn.item.done', output_index:1, item:messageItem(text)});
  if (status !== 'missing') events.push({type:'agent.session.turn.' + status, turn_id:turn.id,
    turn:{...turn,status,...(failure?{error:{code:failure,message:'private detail'}}:{})}});
  events.push({type:'agent.session.idle', session});
  const client = new OpenAI({
    apiKey:'offline-test-placeholder', baseURL:'https://offline.invalid/v1', maxRetries:0,
    adminAPIKey:null, project:null, organization:null, webhookSecret:null, logLevel:'off',
    fetch:async (url, init) => {
      const path = new URL(url).pathname;
      requests.push({path, method:init.method, body:init.body ? JSON.parse(init.body) : null});
      if (path === '/v1/agents/sessions' && init.method === 'POST') {
        const sse = events.map((e, i) => 'data: ' + JSON.stringify({event_id:'ev_' + i, ...e}) + '\n\n').join('');
        return new Response(sse, {headers:{'Content-Type':'text/event-stream'}});
      }
      if (path === '/v1/agents/sessions/session_local/events') return new Response(null, {status:202});
      if (path === '/v1/agents/sessions/session_local' && init.method === 'DELETE') {
        return Response.json({id:session.id, deleted:true});
      }
      if (path === '/v1/agents/sessions/session_local/turns/turn_local/items') {
        return Response.json({data:savedText ? [messageItem(savedText)] : [], has_more:false});
      }
      throw new Error('Unexpected local request.');
    }
  });
  return {agents:createOpenAIAgents({client, functions}), requests};
}

test('General Agent uses saved definition and customer history, ignores commentary and cleans up only the turn session', async () => {
  const {agents, requests} = fixture({text:'Hello!'});
  const input = {message:'Hi', history:[{role:'user', text:'你好'}]};
  assert.deepEqual(await agents.general(input), {text:'Hello!'});
  assert.deepEqual(requests[0].body, {
    agent_id:GENERAL_AGENT_ID, environment:{type:'none'}, input:JSON.stringify(input), stream:true
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method,'DELETE');
  assert.equal(requests[1].path,'/v1/agents/sessions/session_local');
});

test('General Agent returns raw routing arguments only and acknowledges pending validation to the same session', async () => {
  const args = {fixture:'unvalidated destination'};
  const {agents, requests} = fixture({calls:[['route_to_specialist', args]], text:'Discard this extra reply.'});
  assert.deepEqual(await agents.general({message:'Stock?'}), {tool:'route_to_specialist', arguments:args});
  assert.equal(requests.length, 3);
  assert.equal(requests[1].path, '/v1/agents/sessions/session_local/events');
  assert.deepEqual(requests[1].body.events,[{
    type:'agent.session.input.tool_result', turn_id:turn.id, call_id:'call_0', success:true,
    output:'Request recorded for backend validation. No transfer has been made.'
  }]);
});

test('Sales Agent resolves all three readers on the same session and returns the ordered messages', async () => {
  const data = {messages:['First', '第二条']};
  const {agents, requests} = fixture({
    calls:[['list_categories',{}], ['read_catalogue',{fixture:1}], ['get_products', '{"fixture":2}']], text:JSON.stringify(data)
  });
  const input = {message:'Price?', history:[], intent:'Product enquiry'};
  const categories = {categories:[{ItemGroup:'DESKTOP',itemCount:1}]};
  const first = {records:['A']}, second = [{stock:5}];
  assert.deepEqual(await agents.sales({...input,
    list_categories:async args => {assert.deepEqual(args,{}); return categories;},
    read_catalogue:async args => {assert.equal(args.fixture,1); return first;},
    get_products:async args => {assert.equal(args.fixture,2); return second;}
  }), data);
  assert.equal(requests[0].body.agent_id, SALES_AGENT_ID);
  assert.deepEqual(JSON.parse(requests[0].body.input),input);
  assert.equal(requests.length,5);
  for (const [i, value] of [categories,first,second].entries()) {
    assert.equal(requests[i+1].path,'/v1/agents/sessions/session_local/events');
    assert.deepEqual(requests[i+1].body.events, [{
      type:'agent.session.input.tool_result', turn_id:turn.id, call_id:'call_' + i,
      success:true, output:JSON.stringify(value)
    }]);
  }
});

test('Reader failures send a sanitized tool error, never the local exception', async () => {
  const {agents, requests} = fixture({calls:[['get_products',{}]], text:'{"messages":["Stock unavailable."]}'});
  const result = await agents.sales({message:'Stock?', intent:'Stock',
    get_products() {throw new Error('Confidential test detail');}
  });
  assert.deepEqual(result,{messages:['Stock unavailable.']});
  assert.equal(requests[1].body.events[0].success,false);
  assert.doesNotMatch(JSON.stringify(requests),/Confidential/);
});

test('Both Agents enforce the WhatsApp body limit and sales reply schema', async () => {
  const body = '中'.repeat(4096);
  assert.deepEqual(await fixture({text:body}).agents.general({message:'Test'}), {text:body});
  await assert.rejects(fixture({text:body+'!'}).agents.general({message:'Test'}), /Invalid General/);
  for (const invalid of ['plain text', null, {}, {messages:[]}, {messages:[' ']}, {messages:[22]},
    {messages:['a','b','c']}, {messages:['a'],other:1}, {messages:[body+'!']}]) {
    const {agents} = fixture({text:typeof invalid === 'string' ? invalid : JSON.stringify(invalid)});
    await assert.rejects(agents.sales({message:'Test',intent:'Product'}), /Invalid Sales/);
  }
});

test('No agent reply on a failed, cancelled or incomplete turn', async () => {
  for (const status of ['failed','cancelled','missing']) {
    const {agents} = fixture({status, text:'Partial answer'});
    await assert.rejects(agents.general({message:'Test'}),/did not complete/);
  }
});

test('failed SDK turns keep safe causes, not raw errors, arguments or partial responses',async()=>{
  for (const [failure,expected] of [['credit_balance_exhausted','quota'],['rate_limit_exceeded','rate_limit'],
    ['invalid_request','request'],['server_overloaded','service'],['request_timeout','network'],['other','unknown']]) {
    const {agents}=fixture({text:'private response',status:'failed',failure});
    await assert.rejects(agents.general({message:'private question'}),error=>{
      assert.equal(error.reason,expected);
      assert.doesNotMatch(JSON.stringify(error)+error.message,/private/);
      return true;
    });
  }
  const {agents}=fixture({calls:[['list_categories',{}]],status:'failed'});
  await assert.rejects(agents.sales({message:'目前有卖什么产品',intent:'overview',
    list_categories(){throw Error('private data');}}),{reason:'catalogue'});
});

test('nested TLS failures and HTTP status errors survive SDK sanitization',async()=>{
  for(const [error,reason] of [
    [{reason:'observation',cause:{cause:{cause:{code:'SELF_SIGNED_CERT_IN_CHAIN'}}}},'tls'],
    [{cause:{code:'ECONNRESET'}},'network'],[{status:401},'auth'],[{status:403},'permission'],
    [{status:429,error:{code:'insufficient_quota'}},'quota'],[{status:429},'rate_limit'],
    [{status:500},'service'],[{status:400},'request'],[{reason:'private detail'},'unknown']
  ]) {
    const sessions={async create(){throw {...error,message:'private detail'};}};
    const agents=createOpenAIAgents({client:{beta:{agents:{sessions}}}});
    await assert.rejects(agents.general({message:'hello'}),ex=>{
      assert.equal(ex.reason,reason);
      assert.equal(diagnoseAgentError(ex),reason);
      assert.equal(ex.cause,undefined);
      assert.doesNotMatch(JSON.stringify(ex)+ex.message,/private/);
      return true;
    });
  }
  for(const type of ['__proto__','constructor','private detail',null,{}])assert.equal(safeReason(type),'unknown');
});

test('A completed turn missing output retrieves only its own saved reply', async () => {
  const {agents} = fixture({savedText:'Recovered'});
  assert.deepEqual(await agents.general({message:'Test'}),{text:'Recovered'});
});

test('Unexpected tools cancel the pending turn, and conflicting routes never reach the caller', async () => {
  for (const tool of ['list_categories','read_catalogue','get_products']) {
    const {agents, requests} = fixture({calls:[[tool,{}]], text:'Discard'});
    await assert.rejects(agents.general({message:'Test'}),/did not complete/);
    assert.deepEqual(requests[1].body.events,[{type:'agent.session.input.cancel'}]);
  }
  const twice = fixture({calls:[['route_to_specialist',{}],['route_to_specialist',{}]]});
  await assert.rejects(twice.agents.general({message:'Test'}),/Ambiguous/);
});

test('Without a key or injected client, no OpenAI call can start', () => {
  assert.throws(() => createOpenAIAgents({apiKey:''}), /not configured/);
});

test('Session-only tools use the saved IDs and the correct role-specific schemas without editing website agents', async () => {
  const before = structuredClone(functions);
  const args = {agent_id:SALES_AGENT_ID, intent:'Check current stock'};
  const general = fixture({functions, calls:[['route_to_specialist', args]]});
  const message = 'Stock for A?';
  const intent = salesIntent(await general.agents.general({message}));
  assert.equal(intent, args.intent);
  const sales = fixture({
    functions, calls:[
      ['list_categories', {}],
      ['read_catalogue', {ItemGroup:'G',offset:0}],
      ['get_products', {keys:[{ItemCode:'A',UOM:'PCS',Location:'HQ'}]}]
    ], text:'{"messages":["Five on hand."]}'
  });
  const readers = salesReaders({
    async listCategories() {return {categories:[{ItemGroup:'G',itemCount:1}]};},
    async readCatalogue() {return {records:[{itemCode:'A'}],nextOffset:null};},
    async getProducts({keys}) {return {records:[{...keys[0],onHand:5}]};}
  });
  assert.deepEqual(await sales.agents.sales({message,intent,...readers}), {messages:['Five on hand.']});
  for (const [mock, id, names] of [
    [general, GENERAL_AGENT_ID, ['route_to_specialist']],
    [sales, SALES_AGENT_ID, ['list_categories','read_catalogue','get_products']]
  ]) {
    const [start, ...remaining] = mock.requests;
    assert.equal(start.method, 'POST');
    assert.equal(start.path,'/v1/agents/sessions');
    assert.equal(start.body.agent_id,id);
    assert.deepEqual(start.body.agent, {tools:names.map(name => ({
      type:'function',name,description:before[name].description,parameters:before[name].parameters
    }))});
    assert.equal(remaining.length,names.length+1);
    for (const req of remaining.slice(0,-1)) {
      assert.equal(req.path,'/v1/agents/sessions/session_local/events');
      assert.equal(req.body.events[0].success, true);
    }
    assert.equal(remaining.at(-1).path, '/v1/agents/sessions/session_local');
    assert.equal(remaining.at(-1).method, 'DELETE');
  }
  assert.deepEqual(functions,before);
});

test('A missing or mismatched local function definition blocks agent setup', () => {
  assert.throws(() => fixture({functions:{}}), /route_to_specialist/);
  assert.throws(() => fixture({functions:{...functions, list_categories:undefined}}), /list_categories/);
  assert.throws(() => fixture({functions:{...functions, get_products:functions.read_catalogue}}), /get_products/);
});

test('目前有卖什么产品 routes to Sales, reads groups then follows the conversation to items and stock without writes', async () => {
  const phone = '15550100002';
  const groups = {categories:[{ItemGroup:'DESKTOP',itemCount:1}]};
  const product = {itemCode:'ASUS-T009',unit:'UNIT',location:'HQ'};
  const page = {records:[product],nextOffset:null};
  const stock = {records:[{...product,onHand:'5'}]};
  const actions = [], delivered = [];
  const book = {
    async listCategories(...args) {actions.push(['list', ...args]); return groups;},
    async readCatalogue(args) {actions.push(['page',args]); return page;},
    async getProducts(args) {actions.push(['stock',args]); return stock;}
  };
  const accounting = {
    async prepareOrder() {actions.push('prepare');},
    async matchDebtor() {actions.push('debtor');},
    async createInvoice() {actions.push('invoice');},
    async exportPdf() {actions.push('export');}
  };
  const channel = {
    async texts(messages) {delivered.push(...messages); return {accepted:true,ids:['id'+delivered.length]};},
    async pdf() {actions.push('pdf');}
  };
  // Script only the model responses. The real SDK, router and sales readers process every turn.
  const agents = {};
  const handle = createConversation({recipient:phone,agents,book,channel,accounting,
    prepareOrder:orderMapping(accounting,book),phoneTest:true});
  const history = [];
  for (const [message,intent,tool,args,output,reply] of [
    ['目前有卖什么产品','查看商品分类','list_categories',{},groups,'目前有 DESKTOP（1 款）。'],
    ['那这个分类有哪些？','查看 DESKTOP','read_catalogue',{ItemGroup:'DESKTOP',offset:0},page,'ASUS-T009，单位 UNIT，仓库 HQ。'],
    ['这款有多少库存？','查看 ASUS-T009 库存','get_products',
      {keys:[{ItemCode:'ASUS-T009',UOM:'UNIT',Location:'HQ'}]},stock,'ASUS-T009 在 HQ 的账面库存为 5 UNIT。']
  ]) {
    const general = fixture({functions,calls:[['route_to_specialist',{agent_id:SALES_AGENT_ID,intent}]]});
    const sales = fixture({functions,calls:[[tool,args]],text:JSON.stringify({messages:[reply]})});
    agents.general = general.agents.general;
    agents.sales = sales.agents.sales;
    const result = await handle({phone,message});
    assert.equal(result.agent,'Sales Agent');
    assert.equal(result.stage,'enquiry');
    assert.deepEqual(result.tools,[tool]);
    assert.equal(result.textAccepted,true);
    assert.deepEqual(result.messages,[reply]);
    assert.equal(delivered.at(-1),reply);
    assert.deepEqual(JSON.parse(general.requests[0].body.input),{message,history});
    assert.deepEqual(JSON.parse(sales.requests[0].body.input),{message,history,intent});
    const sent = sales.requests[1].body.events[0];
    assert.equal(sent.success,true);
    assert.deepEqual(JSON.parse(sent.output),output);
    history.push({role:'user',text:message},{role:'assistant',text:reply});
  }
  assert.equal(delivered.length,3);
  assert.deepEqual(actions,[['list'],['page',{category:'DESKTOP',offset:0}],['stock',{keys:[product]}]]);
});
