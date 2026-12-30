import {validText, phoneDigits} from './meta.mjs';
import {salesIntent, salesReaders} from './tool-contracts.mjs';

// An invoice may be authorised only by a customer's reply to the latest
// successfully sent, backend-validated order. A tool result is never authority.
export const confirmed = text => /^(?:确认(?:订单|开票)?|確認(?:訂單|開票)?|confirm(?: (?:order|invoice))?)[。.!！]?$/iu.test(text.trim());
const chinese = text => /\p{Script=Han}/u.test(text);
const clean = text => typeof text==='string' && text.trim()!=='' && !/[\r\n]/.test(text);
const decimal = text => typeof text==='string' && /^\d+(?:\.\d+)?$/.test(text);
function safeBodies(messages) {
  if (!Array.isArray(messages) || messages.length<1 || messages.length>2 ||
      !messages.every(validText) || messages.some(text=>/agent_[0-9a-f]{32}|route_to_specialist|list_categories|read_catalogue|get_products/i.test(text))) {
    throw Error('Invalid customer reply');
  }
  return messages;
}

function validateOrder(plan) {
  if(!clean(plan.currency) || !/^\d{4}-\d{2}-\d{2}$/.test(plan.documentDate) ||
    !Array.isArray(plan.lines) || !plan.lines.length) throw Error('Incomplete order');
  const lines = plan.lines.map(({itemCode,unit,location,quantity,unitPrice,discount,taxCode})=>{
    if (![itemCode,unit,location].every(clean) || !decimal(quantity) || !/[1-9]/.test(quantity) ||
        !decimal(unitPrice) || ![discount,taxCode].every(value=>value==null || value==='' || clean(value)))
      throw Error('Incomplete order line');
    return {itemCode,unit,location,quantity,unitPrice,discount:discount??null,taxCode:taxCode??null};
  });
  if(!clean(plan.debtorCode)) throw Error('Order has no verified debtor');
  return {currency:plan.currency,documentDate:plan.documentDate,debtorCode:plan.debtorCode,lines};
}

// The backend supplies all applicable sales terms. No price, discount, tax,
// currency, location or default document date is inferred from a model reply.
function summary(order,zh) {
  const rows=order.lines.map(l=>[
    l.itemCode,l.quantity+' '+l.unit,l.location,
    (zh?'单价 ':'unit price ')+order.currency+' '+l.unitPrice,
    l.discount && (zh?'折扣 ':'discount ')+l.discount,
    l.taxCode && (zh?'税码 ':'tax code ')+l.taxCode
  ].filter(Boolean).join(' · '));
  return [(zh?'请核对订单':'Please review your order')+'\n'+rows.join('\n'),
    zh?'请回复「确认订单」后开票。如需修改，请告诉我。':'Reply “confirm order” to invoice these items, or tell me what to change.'];
}

function validReference(invoice) {
  return clean(invoice?.docNo) && /^[1-9]\d*$/.test(String(invoice.docKey)) &&
    (typeof invoice.docKey==='string' || Number.isSafeInteger(invoice.docKey)) &&
    BigInt(invoice.docKey)<=9223372036854775807n;
}

async function issue({accounting,phone,order,channel,zh}) {
  let debtorCode;
  try { debtorCode=await accounting.matchDebtor(phone); } catch { /* no unique match */ }
  if (!clean(debtorCode) || debtorCode!==order.debtorCode) return {stage:'unmatched',messages:[zh?
    '无法确认对应的客户账户，未开票。':'I could not verify the customer account. No invoice was created.']};
  let invoice;
  try { invoice=await accounting.createInvoice({...order,phone,debtorCode,confirmed:true}); } catch { /* outcome unknown */ }
  if (!validReference(invoice)) return {stage:'unverified',messages:[zh?
    '暂时无法核实发票是否已保存，请先核对。':'I could not verify the invoice result. Please have it checked.']};
  const {docNo,docKey}=invoice;
  const saved=zh?'发票 '+docNo+' 已保存。':'Invoice '+docNo+' was saved.';
  let result;
  try {
    const pdf=await accounting.exportPdf({docKey,docNo,debtorCode});
    result=await channel.pdf(pdf);
  } catch { /* An export failure does not undo a saved invoice. */ }
  const accepted=!!(result?.accepted && clean(result.mediaId) && clean(result.id));
  const status=accepted ? (zh?'PDF 已提交给 WhatsApp。':'The PDF was submitted to WhatsApp.') :
    (zh?'PDF 发送尚未确认。':'PDF submission could not be confirmed.');
  return {stage:accepted?'pdf_accepted':'saved',invoice,mediaId:result?.mediaId,
    documentId:accepted?result.id:undefined,messages:[saved+' '+status]};
}

// Each instance has one fixed WhatsApp recipient. prepareOrder is the business
// mapping for an accepted basket, never a model tool. Omit it for enquiries only.
export function createConversation({recipient,agents,book,channel,prepareOrder,accounting,phoneTest=false}) {
  const phone=phoneDigits(recipient);
  if(!phone || !agents || !book || !channel || (!!prepareOrder!==!!accounting))
    throw Error('Incomplete conversation configuration');
  const history=[];
  let pending,presentedAt=0;
  async function processTurn(input) {
    if(input?.phone!==phone || !validText(input.message)) throw Error('Unexpected conversation input');
    const message=input.message.trim();
    const zh=chinese(message);
    const last=pending;
    pending=undefined;
    const context={message,history:structuredClone(history)};
    const exactConfirm=/^(?:确认开票|確認開票|confirm invoice)[。.!！]?$/iu.test(message);
    const readOnlyRequest=phoneTest && !accounting && (confirmed(message) ||
      /开[单票]|開[單票]|开[发發]票|開發票|\binvoic(?:e|es|ing)\b/iu.test(message));
    const route=readOnlyRequest?null:await agents.general(structuredClone(context));
    const tools=[];
    let result,order;
    if(readOnlyRequest){
      result={stage:'read_only',messages:[zh?
        '目前仅提供商品、价格和库存查询，未开单。':
        'This test supports product, price and stock enquiries only. No invoice was created.']};
    } else if(phoneTest && last && confirmed(message) &&
      (!exactConfirm || input.receivedAt<=presentedAt || !Number.isFinite(input.receivedAt) ||
       !Number.isFinite(input.timestamp) || input.timestamp<Math.floor(presentedAt/1000))) {
      result={agent:'Sales Agent',stage:'review',messages:['请先核对刚才的清单。只有单独回复「确认开票」才会在 TESTING COMPANY 建立一张发票。']};
      order=last;
    } else if(Object.keys(route??{}).length===1 && validText(route.text)) {
      result={agent:'General Agent',stage:'direct',messages:[route.text]};
      if(phoneTest && confirmed(message)) result={agent:'General Agent',stage:'no_order',
        messages:['未能核实本次开票请求，没有开单。请重新提供订单明细。']};
    } else {
      const intent=salesIntent(route);
      const records=[];
      const readers=salesReaders(book,(name,data)=>{
        tools.push(name);
        if(name==='get_products') records.push(...structuredClone(data.records));
      });
      // The specialist is the only agent with read access. It gets no write,
      // export or delivery tools and cannot supply the recipient or debtor.
      if (confirmed(message) && last) {
        const outcome=await issue({accounting,phone,order:last,channel,zh});
        // Give the specialist the actual result, never a document key or internal
        // customer fields. Keep the verified outcome if wording is ambiguous.
        if(outcome.invoice) {
          const {docNo,currency,netAmount,taxAmount,totalAmount}=outcome.invoice;
          const resultFacts={docNo,currency,netAmount,taxAmount,totalAmount,pdfSubmitted:outcome.stage==='pdf_accepted'};
          try {
            const resultTurn=await agents.sales({...context,intent,history:[...context.history,
              {role:'backend',invoice:resultFacts,verifiedReply:outcome.messages[0]}]});
            // Only a verbatim verified statement may be used for the saved result.
            if (resultTurn.messages?.length===1 && resultTurn.messages[0].trim()===outcome.messages[0])
              outcome.messages=resultTurn.messages;
          } catch { /* The saved invoice reference must still reach the customer. */ }
        }
        result={agent:'Sales Agent',...outcome};
      } else if (confirmed(message)) {
        result={agent:'Sales Agent',stage:'no_order',messages:[zh?
          '目前没有可确认的最终订单，请提供商品和数量。':'There is no final order to confirm. Which items and quantities do you need?']};
      } else {
        const reply=await agents.sales({...structuredClone(context),intent,...readers});
        safeBodies(reply.messages);
        const plan=prepareOrder && await prepareOrder({...context,phone,records,previous:last});
        if(plan) order=validateOrder(plan);
        result={agent:'Sales Agent',stage:order?'review':'enquiry',
          messages:order?summary(order,zh):reply.messages};
        if(phoneTest && order) {
          result.messages[0]='TESTING COMPANY / '+order.documentDate+'\n'+result.messages[0];
          result.messages[1]=zh?'仅在上面明细无误时单独回复「确认开票」。将真实写入测试账套并发送 PDF。':'Reply “confirm invoice” to save this invoice in the test book and send the PDF.';
        } else if(phoneTest && /开[单票]|開[單票]|开[发發]票|開發票|\binvoice\b/iu.test(message)) {
          result.messages=['还没有可开单的完整明细。请提供数量、货号、单位和仓库，例如「我要开单 1 个 ASUS-T009 UNIT HQ」。'];
        }
      }
    }
    const messages=safeBodies(result.messages);
    const sent=await channel.texts(messages);
    const accepted=!!sent?.accepted && sent.ids?.length===messages.length && sent.ids.every(clean);
    if(accepted) {
      pending=order;
      if (pending) presentedAt=Date.now();
      history.push({role:'user',text:message},{role:'assistant',text:messages.join('\n')});
      if(history.length>24) history.splice(0,history.length-24);
    }
    return {...result,tools,textAccepted:accepted,textIds:sent?.ids??[],code:sent?.code};
  }
  let tail=Promise.resolve();
  return input=>{
    const next=tail.then(()=>processTurn(input));
    tail=next.catch(()=>{});
    return next;
  };
}
