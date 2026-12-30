// A candidate comes from the customer's text and exact records, never from
// the model's intent string. Unsupported or ambiguous lines cannot be posted.
// Item keys not supplied explicitly must match a single product and will
// always appear on the final order before the customer can confirm.
const qty='(?:[1-9]\\d*(?:\\.\\d+)?|0\\.\\d*[1-9]\\d*)';
const linePattern=new RegExp('^('+qty+')(?:\\s*(?:台|件|个|個|x\\s+)\\s*|\\s+)([^\\s,，;；]+)(?:\\s+(\\S+)\\s+(\\S+))?$','iu');
const correction=new RegExp('^(?:改成|改为|改為|make that\\s+|change to\\s+)\\s*('+qty+')\\s*(?:台|件|个|個)?$','iu');
function pickLine(line,records) {
  const match=line.trim().match(linePattern);
  if(!match) return;
  const [,quantity,itemCode,unit,location]=match;
  const found=records.filter(r=>r.itemCode===itemCode && (!unit || (r.unit===unit && r.location===location)));
  if(found.length!==1) return;
  return {itemCode,unit:found[0].unit,location:found[0].location,quantity};
}

export function orderMapping(accounting,book) {
  return async ({message,phone,previous,records})=>{
    const change=message.match(correction);
    let lines;
    if(change && previous?.lines.length===1) {
      const [{itemCode,unit,location}]=previous.lines;
      lines=[{itemCode,unit,location,quantity:change[1]}];
    } else {
      const request=message.match(/^(?:(?:请|帮我|我要)?(?:开单|開單|开票|開票|开发票|開發票)|我要|订购|訂購|下单|下單|买|買|order\s+|invoice\s+|buy\s+)\s*(.+)$/isu);
      if(!request) return;
      const parts=request[1].split(/[;；,\n，]/u);
      const found=Array.from(new Map(records.map(r=>[JSON.stringify([r.itemCode,r.unit,r.location]),r])).values());
      // For a fully specified customer line, re-read exact keys when the
      // specialist answers without looking up the relevant products.
      if(book) for(const part of parts) {
        if(pickLine(part,found)) continue;
        const m=part.trim().match(linePattern);
        if(!m?.[3] || !m[4]) continue;
        const [, ,itemCode,unit,location]=m;
        const current=await book.getProducts({keys:[{itemCode,unit,location}]});
        found.push(...current.records);
      }
      lines=parts.map(line=>pickLine(line,found));
      if(!lines.length || lines.some(l=>!l)) return;
    }
    const plan=await accounting.prepareOrder({phone,lines:structuredClone(lines)});
    if(!Array.isArray(plan?.lines)||plan.lines.length!==lines.length ||
      lines.some((expected,i)=>['itemCode','unit','location','quantity'].some(k=>
        expected[k]!==plan.lines[i][k] && (k!=='quantity' || trimDecimal(expected[k])!==trimDecimal(plan.lines[i][k])))))
      throw Error('Order changed during preview');
    return plan;
  };
}
function trimDecimal(s) {
  return typeof s==='string'?s.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,''):null;
}
