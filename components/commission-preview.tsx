'use client';

import {useEffect, useState} from 'react';
import {api, errorMessage} from '@/lib/client-api';
import {bucharestMonthKey} from '@/lib/bucharest-month';
import type {CommissionPreviewAgent, CommissionPreviewReport} from '@/lib/commission-preview';

import './distribution.css';

const currency = new Intl.NumberFormat('ro-RO', {style: 'currency', currency: 'RON'});
const money = (cents: number) => currency.format(cents / 100);
const number = new Intl.NumberFormat('ro-RO');

export function CommissionPreview() {
  const currentMonth = bucharestMonthKey(new Date());
  const [month, setMonth] = useState(currentMonth);
  const [agents, setAgents] = useState<CommissionPreviewAgent[]>();
  const [agentId, setAgentId] = useState('');
  const [result, setResult] = useState<{key: string; report?: CommissionPreviewReport; error?: string}>();
  const [rosterError, setRosterError] = useState('');
  const selection = agentId + '|' + month;

  useEffect(() => {
    const request = new AbortController();
    void api<{agents: CommissionPreviewAgent[]}>('commission-grid', 'GET', undefined, request.signal).then(result => {
      if (request.signal.aborted) return;
      setAgents(result.agents);
      setAgentId(result.agents[0]?.id || '');
    }).catch(error => {
      if (!request.signal.aborted) setRosterError(errorMessage(error));
    });
    return () => request.abort();
  }, []);

  useEffect(() => {
    if (!agentId || !month) return;
    const request = new AbortController();
    const params = new URLSearchParams({agentId, month});
    void api<CommissionPreviewReport>('commission-grid?' + params, 'GET', undefined, request.signal).then(report => {
      if (!request.signal.aborted) setResult({key: selection, report});
    }).catch(error => {
      if (!request.signal.aborted) setResult({key: selection, error: errorMessage(error)});
    });
    return () => request.abort();
  }, [agentId, month, selection]);

  const selected = agents?.find(agent => agent.id === agentId);
  const current = result?.key === selection ? result : undefined;
  const report = current?.report;
  return <section className="panel distribution-card">
    <h1>Grilă</h1>
    <p>Previzualizare pentru manageri · comisioane și bonusuri</p>
    {rosterError ? <p role="alert">{rosterError}</p> : !agents ? <output>Se încarcă agenții…</output> : agents.length === 0 ?
      <p>Nu ai agenți alocați în pilot.</p> : <>
        <div className="distribution-partner-toolbar">
          <label>Agent <select value={agentId} onChange={event => {
            setResult(undefined);
            setAgentId(event.target.value);
          }}>{agents.map(agent => <option value={agent.id} key={agent.id}>{agent.name}</option>)}</select></label>
          <label>Lună <input type="month" max={currentMonth} value={month} onChange={event => {
            if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(event.target.value)) return;
            setResult(undefined);
            setMonth(event.target.value);
          }}/></label>
        </div>
        {current?.error ? <p role="alert">{current.error}</p> : !report ? <output>Se încarcă grila…</output> :
          <div className="distribution-table-scroll">
            <table className="distribution-table">
              <thead><tr><th scope="col">Componentă</th><th scope="col">Realizat</th><th scope="col">Comision estimat</th></tr></thead>
              <tbody>
                <tr><th scope="row">Accesorii · Retenție</th>
                  <td>{report.retention ? money(report.retention.salesCents) + ' fără TVA' : 'Date indisponibile'}</td>
                  <td>{report.retention ? money(report.retention.commissionCents) : '—'}</td></tr>
                <tr><th scope="row">Accesorii · New Business</th><td>Calcul pe punct de lucru în pregătire</td><td>—</td></tr>
                <tr><th scope="row">Standuri și combo Varta</th><td>Asocierea avizelor cu facturile în pregătire</td><td>—</td></tr>
                <tr><th scope="row">Top Performer</th><td>Clasamentul în pregătire</td><td>—</td></tr>
                <tr><th scope="row">Accesorii · Trimestrul {report.quarter.number}</th><td>
                  {report.quarter.imported ? money(report.quarter.salesCents) + ' fără TVA' : 'Date indisponibile'}
                  <small>{report.quarter.imported} din {report.quarter.months} luni cu valori disponibile</small>
                </td><td>Target în așteptare</td></tr>
                <tr><th scope="row">Digi</th><td>{report.digi === null ? 'Date indisponibile' : number.format(report.digi) + ' activări'}</td>
                  <td>Prag Mobiup în așteptare</td></tr>
                {selected?.vodafone && <tr><th scope="row">Vodafone</th>
                  <td>{report.vodafone === null ? 'Date indisponibile' : number.format(report.vodafone) + ' activări raportate'}</td>
                  <td>Target și indicator în așteptare</td></tr>}
              </tbody>
            </table>
          </div>}
      </>}
  </section>;
}
