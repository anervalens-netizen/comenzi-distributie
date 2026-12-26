import { parentPort, workerData } from 'node:worker_threads';
import { readActivationsLocal } from './activation-store-node';
import { readPartnerPage } from './activation-partners-page-node';
import { verifySim } from './sim-verification-node';
import { readClientSalesAsync } from './client-sales-store';
import { readPartnerSalesAsync } from './partner-sales-store';
import { readActivitySnapshotAsync } from './partner-activity-snapshot';
import { readVodafoneBonus,warmVodafoneBonusLedger } from './vodafone-bonus-node';
import { readVodafoneSim0Ranking } from './vodafone-activation-ranking-node';
import { getSalesViewSnapshot } from './sales-store';
import { readFocusSales } from './commercial-focus-store';
import { VodafoneBonusPreparing } from './vodafone-bonus-preparing';
import { ActivationPartnerProjectionChanged } from './activation-portfolio';
import type { BusinessReportOperation } from './business-report-runtime';

if (process.env.MOBIUP_REPORT_PROJECTION !== '1' || process.env.MOBIUP_DATABASE_ENGINE !== 'sqlite') {
  throw new Error('An explicitly isolated reporting projection is required');
}
const {operation, args, publicationDirectory} = workerData as {operation: BusinessReportOperation; args: unknown[]; publicationDirectory?: string};
async function calculate() {
  switch (operation) {
    case 'activations': {
      const [month, sites, provider, query] = args as Parameters<typeof readActivationsLocal>;
      return readActivationsLocal(month, sites, provider, query, undefined, undefined, publicationDirectory);
    }
    case 'combined-activations': return readPartnerPage(...args as Parameters<typeof readPartnerPage>);
    case 'verify-sim': return verifySim(...args as Parameters<typeof verifySim>);
    case 'client-sales': {
      const [partners, month, today, selection] = args as [Parameters<typeof readClientSalesAsync>[0], string, string, ReadonlySet<string> | undefined];
      return readClientSalesAsync(partners, month, undefined, today, selection);
    }
    case 'partner-sales': return readPartnerSalesAsync(String(args[0]), String(args[1]), new URLSearchParams(String(args[2])));
    case 'partner-activity': {
      const [partners, today, options] = args as [Parameters<typeof readActivitySnapshotAsync>[0], string, Parameters<typeof readActivitySnapshotAsync>[3]];
      return readActivitySnapshotAsync(partners, undefined, today, options);
    }
    case 'vodafone-bonus': return readVodafoneBonus({...args[0] as Parameters<typeof readVodafoneBonus>[0], directory: process.env.MOBIUP_DATA_DIR, activationDirectory: process.env.MOBIUP_ACTIVATIONS_DIR});
    case 'warm-vodafone-bonus': return warmVodafoneBonusLedger({...args[0] as Parameters<typeof warmVodafoneBonusLedger>[0],directory:process.env.MOBIUP_DATA_DIR,activationDirectory:process.env.MOBIUP_ACTIVATIONS_DIR});
    case 'vodafone-ranking': return readVodafoneSim0Ranking({...args[0] as Parameters<typeof readVodafoneSim0Ranking>[0], directory: process.env.MOBIUP_DATA_DIR, activationDirectory: process.env.MOBIUP_ACTIVATIONS_DIR});
    case 'sales-view': return getSalesViewSnapshot(...args as Parameters<typeof getSalesViewSnapshot>);
    case 'commercial-focus': {
      const [month, codes, identities, selected] = args as Parameters<typeof readFocusSales>;
      return readFocusSales(month, codes, identities, selected);
    }
    default: throw new Error('Unknown business report operation');
  }
}
try { parentPort?.postMessage({ok: true, result: await calculate()}); }
catch (error) { parentPort?.postMessage({ok: false, kind: error instanceof VodafoneBonusPreparing ? 'preparing'
  : error instanceof ActivationPartnerProjectionChanged ? 'changed' : 'failed'}); }
