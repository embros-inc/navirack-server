/** Interface served by the panel, as its last answer named it (header x-navirack-ui). Read by fresh.tsx. */
let served: string | null = null;
const listeners = new Set<() => void>();
export const servedUi = () => served;
export const onServedUi = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function noteServedUi(res: Response) {
  const v = res.headers.get('x-navirack-ui');
  if (v && v !== served) { served = v; listeners.forEach((l) => l()); }
}
