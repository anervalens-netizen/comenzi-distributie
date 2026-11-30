'use client';

import {useMemo} from 'react';
import {parsePresentationData} from '@/lib/manager-ai-presentation';

export default function PresentationSurface({data,id}:{data:unknown;id:string}) {
  const card = useMemo(() => parsePresentationData(data), [data]);
  if (!card || !id) return <p>Fișa nu poate fi afișată.</p>;
  return <section data-a2ui-catalog="urn:comenzi:manager-presentation:1" data-a2ui-surface={id} className="min-w-0 rounded-lg border border-slate-300/60 p-3">
  <h3 className="mb-2 font-semibold">{card.title}</h3>
  {card.layout==='table' ? <div className="max-h-80 overflow-auto">
    <table className="border-collapse text-left text-sm"><thead><tr>
      {card.columns.map((column,index)=><th className="px-2 py-1" key={index} scope="col">{column}</th>)}
    </tr></thead><tbody>{card.rows.map((row,index)=><tr key={index}>
      {row.map((value,cell)=><td key={cell} className="border-t border-slate-300/60 px-2 py-1">{value}</td>)}
    </tr>)}</tbody></table>
  </div> : card.layout==='steps' ? <ol className="list-decimal space-y-2 pl-5">
    {card.rows.map(([label,value],index)=><li key={index}><strong>{label}</strong><div>{value}</div></li>)}
  </ol> : <dl className="grid gap-2 sm:grid-cols-2">
    {card.rows.map(([label,value],index)=><div className="rounded-md bg-slate-100 px-2 py-1 dark:bg-slate-800" key={index}>
      <dt className="text-xs">{label}</dt><dd className="font-semibold">{value}</dd>
    </div>)}
  </dl>}
</section>;
}
