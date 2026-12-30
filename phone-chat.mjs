import {parseEnv} from 'node:util';
import {readFileSync} from 'node:fs';
import {createConversation} from './conversation.mjs';
import {orderMapping} from './order-mapping.mjs';
import {functions,salesReaders} from './tool-contracts.mjs';
import {createOpenAIAgents} from './openai-client.mjs';
import {diagnoseAgentError} from './agent-errors.mjs';
import {createAutoCount} from './autocount/index.mjs';
import {createMetaChannel} from './agent-webhook.mjs';

function configuredKey() {
  try {
    const source=readFileSync(new URL('./.env.local',import.meta.url),'utf8');
    return parseEnv(source).OPENAI_API_KEY?.trim();
  } catch {return undefined;}
}
export const hasProjectKey=()=>Boolean(configuredKey());
// Exercise the same Windows account and validated reader as the live sales flow.
export async function checkSalesCategories(bookFactory=createAutoCount) {
  const book=bookFactory({testReads:true,sdk:false,allowInvoice:false});
  try {return await salesReaders(book).list_categories({});}
  finally {book.close();}
}
const bad=code=>Object.assign(Error(code),{code});
export async function createPhoneChat({data,recipient,token,transport,signal},
  {bookFactory=createAutoCount,agentFactory=createOpenAIAgents,apiKey=configuredKey(),allowInvoiceFlow=false}={}) {
  // The running phone service never grants this capability. Neither request data nor
  // the model can change it. The separate offline invoice tests use a mock book.
  if ((data.mode==='invoice' || data.enableInvoice) && !allowInvoiceFlow) throw bad('invoice_disabled');
  if(!apiKey) throw bad('openai_key');
  const invoice=data.mode==='invoice';
  if(invoice && (data.enableInvoice!==true || !data.acUser?.trim() ||
      typeof data.acPassword!=='string' || (!data.acPassword && data.acBlank!==true))) throw bad('sdk');
  const book=bookFactory(invoice?{testReads:true,sdk:true,allowInvoice:true,
    sdkCredentials:{user:data.acUser,password:data.acPassword}}:{testReads:true,sdk:false,allowInvoice:false});
  let used=false;
  function active() {if(signal.aborted) throw bad('closed');}
  if(invoice) {
    try {if(!await book.matchDebtor(recipient)) throw bad('debtor');}
    catch {book.close();throw bad('debtor');}
  }
  let channel,agents,stage;
  try {
    active();
    channel=createMetaChannel({token,recipient,transport});
    const client=agentFactory({apiKey,functions});
    // Each phone has a separate, serialized conversation and its own diagnostic stage.
    agents={
      general(input){stage='general';return client.general(input);},
      sales(input){stage='sales';return client.sales(input);}
    };
  } catch(e) {book.close();throw e;}
  const accounting=invoice?{
    matchDebtor:phone=>{active();return book.matchDebtor(phone);},
    prepareOrder:async input=>{
      active();
      if(used) throw bad('invoice');
      try {return await book.prepareOrder(input);}
      catch {throw bad('sdk');}
    },
    createInvoice:async input=>{
      active();
      if(used||input.confirmed!==true) throw bad('invoice');
      used=true;
      return book.createInvoice(input);
    },
    exportPdf:async ref=>{active();return book.exportPdf(ref);}
  }:undefined;
  const handle=createConversation({recipient,book,agents,accounting,channel,phoneTest:true,
    prepareOrder:invoice?orderMapping(accounting,book):undefined});
  return {
    invoice,get used(){return used;},
    close(){book.close();},
    async turn(input) {
      active();
      try {return await handle({phone:recipient,...input});}
      catch(e) {
        active();
        const code=['sdk','invoice'].includes(e?.code)?e.code:'openai';
        const diagnostic=code==='openai'?{stage,reason:diagnoseAgentError(e)}:{};
        const message=code==='sdk'?'无法取得 AutoCount 的订单预览，未开单。请检查测试账套及登录权限。':
          code==='invoice'?'本次测试开票额度已使用，未再开单。请先核对 AutoCount。':
          '抱歉，暂时无法处理这条消息，请稍后再试。';
        const sent=await channel.texts([message]);
        return {error:code,...diagnostic,textAccepted:sent.accepted,textIds:sent.ids,code:sent.code};
      }
    }
  };
}
