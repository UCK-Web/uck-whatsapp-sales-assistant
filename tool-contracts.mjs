import {SALES_AGENT_ID} from './openai-client.mjs';

// Test project mappings. No write operation is exposed to either agent.
const object = properties => ({
  type:'object',properties,required:Object.keys(properties),additionalProperties:false
});
const field = description => ({type:'string',description});
const keys = object({
  ItemCode: field('Exact AutoCount item code from the catalogue.'),
  UOM: field('Exact AutoCount unit of measure.'),
  Location: field('Exact warehouse or branch code supplied for this enquiry.')
});
const tool = (name,description,properties) =>
  ({type:'function',name,description,parameters:object(properties),strict:true});
export const functions = {
  route_to_specialist:tool('route_to_specialist',
    'Request the Sales Agent for sales enquiries including broad questions about what products we sell, product categories and browsing. No item or category code is needed to ask for an overview. The backend validates and starts the specialist.',
    {agent_id:{type:'string',enum:[SALES_AGENT_ID]},intent:field('Concise sales intent using the latest customer details.')}),
  list_categories:tool('list_categories',
    'Use this for broad questions such as “目前有卖什么产品” or “what do you sell?” and when the customer has not provided an ItemGroup. Returns every current AutoCount sales category and the number of distinct sale items per category. For an overview, this one result is sufficient. Do not request product pages, prices or stock unless the customer asks for details. Give a concise overview in the customer’s language using all returned groups, then invite a selection. Item counts are not stock quantities. Do not invent groups or require a category code for an overview.',{}),
  read_catalogue:tool('read_catalogue',
    'Read products in one exact AutoCount ItemGroup from list_categories. Use zero initially, then the nextOffset returned for that group.',
    {ItemGroup:field('AutoCount item group code.'),offset:{type:'integer',minimum:0}}),
  get_products:tool('get_products',
    'Look up current product records and stock for exact item, unit and location combinations. Catalogue prices are not customer-specific.',
    {keys:{type:'array',minItems:1,items:keys}})
};

const nonblank = s => typeof s==='string' && s.trim().length>0;
function exact(x,fields) {
  return x && typeof x==='object' && !Array.isArray(x)
    && Object.keys(x).length===fields.length && fields.every(k=>Object.hasOwn(x,k));
}
export function salesIntent(request) {
  const args=request?.arguments;
  if(!exact(request,['tool','arguments']) || request.tool!=='route_to_specialist' ||
     !exact(args,['agent_id','intent']) || args.agent_id!==SALES_AGENT_ID || !nonblank(args.intent))
    throw Error('Specialist request rejected');
  return args.intent.trim();
}

export function salesReaders(book, observed=()=>{}) {
  return {
    async list_categories(args) {
      if(!exact(args,[])) throw Error('Invalid categories request');
      const data=await book.listCategories();
      if(!exact(data,['categories']) || !Array.isArray(data.categories)) throw Error('Invalid categories result');
      const seen=new Set();
      for(const row of data.categories) {
        if(!exact(row,['ItemGroup','itemCount']) || !nonblank(row.ItemGroup) ||
           !Number.isSafeInteger(row.itemCount) || row.itemCount<1) throw Error('Invalid category record');
        const group=row.ItemGroup.trim().toUpperCase();
        if(seen.has(group)) throw Error('Duplicate category');
        seen.add(group);
      }
      observed('list_categories',data);
      return data;
    },
    async read_catalogue(args) {
      if(!exact(args,['ItemGroup','offset']) || !nonblank(args.ItemGroup) ||
         !Number.isSafeInteger(args.offset) || args.offset<0) throw Error('Invalid catalogue request');
      const page = await book.readCatalogue({category:args.ItemGroup,offset:args.offset});
      if(!Array.isArray(page?.records) || !(page.nextOffset===null ||
        (Number.isSafeInteger(page.nextOffset)&&page.nextOffset>args.offset)))
        throw Error('Invalid catalogue page');
      observed('read_catalogue',page);
      return page;
    },
    async get_products(args) {
      if(!exact(args,['keys']) || !Array.isArray(args.keys) || !args.keys.length)
        throw Error('Missing product keys');
      const keys=args.keys.map(key=>{
        if(!exact(key,['ItemCode','UOM','Location']) || !Object.values(key).every(nonblank))
          throw Error('Incomplete product key');
        return {itemCode:key.ItemCode,unit:key.UOM,location:key.Location};
      });
      const data = await book.getProducts({keys});
      if(!Array.isArray(data?.records) || data.records.some(r=>!keys.some(k=>
        k.itemCode===r.itemCode && k.unit===r.unit && k.location===r.location)))
        throw Error('Unexpected product record');
      observed('get_products',data);
      return data;
    }
  };
}
