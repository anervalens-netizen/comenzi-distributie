'use client';

import {useMemo} from 'react';
import {parseReportCardMessages,reportCatalogId} from '@/lib/manager-ai-report-card';

export default function ReportSurface({wire,id}:{wire:unknown;id:string}) {
  const card = useMemo(() => parseReportCardMessages(wire,id), [wire,id]);
  if (!card) return <output>Fișa nu poate fi afișată. Raportul este disponibil la descărcare.</output>;
  return <section data-a2ui-catalog={reportCatalogId} data-a2ui-surface={id} className="min-w-0 rounded-lg border border-slate-300/60 p-3">
  <strong>{card.title}</strong>
  <p>{card.rows.length} rânduri afișate · {card.exported} în fișier · {card.total} disponibile</p>
  {card.rows.length > 0 && <div className="max-h-80 overflow-auto">
    <table className="border-collapse text-left text-xs">
      <thead><tr>{card.columns.map((column,index) => <th className="p-2" key={index} scope="col">{column}</th>)}</tr></thead>
      <tbody>{card.rows.map((row,index) => <tr key={index}>{row.map((value,cell) =>
        <td className="border-t border-slate-200 p-2" key={cell}>{value}</td>)}</tr>)}</tbody>
    </table>
  </div>}
  {card.sources.map(source => <p key={source} className="mt-1 text-xs">{source}</p>)}
</section>;
}
