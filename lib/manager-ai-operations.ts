import {bucharestMonthUtcRange} from './bucharest-month';
import {readDistributionRules} from './distribution-config';
import {productGroup} from './distribution-rules';
import type {ManagerAiCoverage} from './manager-ai';
import type {AiScope} from './manager-ai-data';
import type {AiSource, AiSourceRow} from './manager-ai-query';
import {db,fail} from './server';
import {stockForWarehouses} from './stock-server';
import {managerWarehouseScopeQuery,managerOrderLinesQuery,managerTransferLinesQuery,managerInventoryLinesQuery} from './manager-ai-report-queries';

const day = new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Europe/Bucharest'});
const date = (timestamp:string) => day.format(new Date(timestamp));
const selected = (ids:string[]|undefined) => ids===undefined?null:JSON.stringify(ids);
type Operation = 'orders'|'stock'|'inventories'|'transfers';
type Line = {sku:string|null;product:string|null;units:number|null};
type OrdersLine = Line & {document:string;at:string;warehouse:string|null;phase:string;kind:string;simZeroUnits:number|null};
type TransferLine = Line & {document:string;at:string;warehouse:string|null;target:string|null};
type InventoryLine = {at:string;warehouseId:string;sku:string|null;product:string|null;expected:number|null;counted:number|null};
type Warehouse = {id:string;name:string|null;site:string|null};

async function warehouseScope(scope:AiScope):Promise<Warehouse[]> {
  const constraint = selected(scope.filter?.warehouseIds);
  const result = await db().prepare(managerWarehouseScopeQuery)
    .bind(constraint,constraint).all<Warehouse>();
  return result.results;
}

function assertOperationBudget(count:number, max:number) {
  if (count>max) fail(413,'Sursa operațională depășește limita. Restrânge perioada sau portofoliul.');
}

async function stockRows(scope:AiScope, include:(sku:string|null)=>boolean, max:number, allProducts:boolean):Promise<AiSource> {
  const warehouses = await warehouseScope(scope);
  const rows:AiSourceRow[] = [], coverage:ManagerAiCoverage[] = [];
  const stocks = await stockForWarehouses(warehouses.map(warehouse=>warehouse.id));
  for (const warehouse of warehouses) {
    const stock = stocks.get(warehouse.id)!;
    for (const item of stock.rows) if (include(item.code)) {
      assertOperationBudget(rows.length+1,max);
      rows.push({warehouse:warehouse.name,site:warehouse.site,sku:item.code,product:item.name,
        category:item.category||null,observedOn:item.observedAt?date(item.observedAt):stock.importedAt?date(stock.importedAt):null,units:item.quantity});
    }
    coverage.push({source:warehouse.name?'Stoc importat · '+warehouse.name:allProducts?'Stoc importat':'Stoc importat · '+warehouse.id,available:Boolean(stock.importedAt),
      through:stock.importedAt?date(stock.importedAt):null,
      note:(allProducts?'Sunt incluse toate categoriile din sursă. ':'')+'Ultimul stoc disponibil. Actualizarea poate fi parțială.'});
  }
  if (!warehouses.length) coverage.push({source:'Stoc importat',available:true,note:'Selecția nu conține gestiuni active.'});
  return {rows,coverage};
}

export async function managerAiOperations(
  dataset:Operation, month:string, scope:AiScope, options?:{allProducts:true; maxRows:number},
):Promise<AiSource> {
  const rules = options ? null : await readDistributionRules();
  const sources:Record<Operation,string>={orders:'Comenzi',stock:'Stoc importat',inventories:'Inventare finalizate',transfers:'Transferuri finalizate'};
  if (!rules && !options) return {rows:[],coverage:[{source:sources[dataset],month,available:false,note:'Catalogul Vodafone nu este configurat.'}]};
  const include = (sku:string|null) => !!options || !!sku && !!rules && productGroup(rules,sku.trim().toUpperCase()).startsWith('vodafone_');
  const max=options?.maxRows??Number.MAX_SAFE_INTEGER;
  const limit=options?max+1:-1;
  if (dataset==='stock') return stockRows(scope,include,max,!!options);

  const {start,end} = bucharestMonthUtcRange(month), agents = selected(scope.filter?.agentIds);
  let rows:AiSourceRow[];
  if (dataset==='orders') {
    const result = await db().prepare(managerOrderLinesQuery)
      .bind(start,end,agents,agents,start,end,agents,agents,Number(!!options),start,end,agents,agents,limit).all<OrdersLine>();
    assertOperationBudget(result.results.length,max);
    rows=result.results.filter(row=>include(row.sku)).map(row=>({month,date:date(row.at),document:row.document,
      warehouse:row.warehouse,sku:row.sku,product:row.product,status:row.phase,units:row.units,lines:1,...(options?{kind:row.kind,simZeroUnits:row.simZeroUnits}:{}),
      ...(row.simZeroUnits!==null?{group:'vodafone_0'}:{})}));
  } else if (dataset==='transfers') {
    const warehouses=selected(scope.filter?.warehouseIds);
    const result = await db().prepare(managerTransferLinesQuery)
      .bind(warehouses,warehouses,start,end,agents,agents,limit).all<TransferLine>();
    assertOperationBudget(result.results.length,max);
    rows=result.results.filter(row=>include(row.sku)).map(row=>({month,date:date(row.at),document:row.document,warehouse:row.warehouse,
      destination:row.target,sku:row.sku,product:row.product,units:row.units}));
  } else {
    const warehouses=await warehouseScope(scope);
    const names=new Map(warehouses.map(warehouse=>[warehouse.id,warehouse.name]));
    const result=await db().prepare(managerInventoryLinesQuery)
      .bind(start,end,JSON.stringify([...names.keys()]),limit).all<InventoryLine>();
    assertOperationBudget(result.results.length,max);
    rows=result.results.filter(row=>include(row.sku)).map(row=>({month,date:date(row.at),warehouse:names.get(row.warehouseId)??null,
      sku:row.sku,product:row.product,expected:row.expected,counted:row.counted,
      difference:row.counted===null||row.expected===null?null:row.counted-row.expected}));
  }
  const limits = {
    orders:'Data finalizării pentru comenzi finale și data creării pentru ciorne. Statusul permite separarea lor.',
    inventories:'Inventarele finalizate în luna aleasă. Repetarea unui SKU în inventare diferite reprezintă observații distincte.',
    transfers:'Gestiunea sursă este în selecție. Destinația din afara portofoliului este omisă.',
  };
  return {rows,coverage:[{source:sources[dataset],month,available:true,
    through:typeof rows.at(-1)?.date==='string'?String(rows.at(-1)?.date):null,
    note:(options?'Sunt incluse toate categoriile din sursă. ':'Sunt incluse codurile atribuite explicit Vodafone în catalog. ')+limits[dataset]}]};
}
