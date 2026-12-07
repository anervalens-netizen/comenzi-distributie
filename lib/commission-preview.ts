export type CommissionPreviewAgent = {id: string; name: string; vodafone: boolean};
export type CommissionPreviewReport = {
  retention: {salesCents: number; commissionCents: number} | null;
  quarter: {number: number; salesCents: number; imported: number; months: number};
  digi: number | null;
  vodafone: number | null;
};

export function retentionCommission(salesCents: number) {
  const bonusCents = salesCents > 1_300_000 ? 45_000 : salesCents > 1_100_000 ? 30_000 : salesCents > 900_000 ? 15_000 : 0;
  return Math.round(salesCents * 0.04) + bonusCents;
}

export function commissionQuarter(month: string) {
  const quarter = Math.ceil(Number(month.slice(5)) / 3);
  const first = quarter * 3 - 2;
  return {number: quarter, months: [first, first + 1, first + 2].map(value =>
    month.slice(0, 5) + String(value).padStart(2, '0'))};
}
