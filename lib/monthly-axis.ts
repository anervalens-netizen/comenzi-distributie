export const monthlyAxisNumber=(value:number)=>value.toLocaleString('ro-RO',Math.abs(value)<1000?{maximumFractionDigits:3}:{notation:'compact',maximumFractionDigits:1});

export function monthlyTicks(min:number,max:number) {
  if(min===max)return [{value:min,label:monthlyAxisNumber(min)}];
  const extent=Math.max(Math.abs(min),Math.abs(max));
  const [scale,suffix]:[number,string]=extent>=1e9?[1e9,' mld.']:extent>=1e6?[1e6,' mil.']:extent>=1000?[1000,' K']:[1,''];
  return [min,(min+max)/2,max].map(value=>({
    value,
    label:scale===1||value===0?monthlyAxisNumber(value)
      :Math.abs(value/scale)<0.005?(value<0?'>−0,01':'<0,01')+suffix
      :(value/scale).toLocaleString('ro-RO',{maximumFractionDigits:2})+suffix,
  }));
}
