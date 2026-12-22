// storage.js — rutas persistentes de un deploy (API y selección del formulario)

export const volumesUrl = (sub) => `/api/deploys/${encodeURIComponent(sub)}/volumes`;

export async function fetchVolumes(subdomain) {
  const r = await fetch(volumesUrl(subdomain), { credentials: 'include' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
  return d;
}

/** Rutas elegidas en el formulario: las sugeridas que siguen marcadas + las escritas a mano */
export function chosenPaths(suggestions, manual, unchecked) {
  const fromRepo = (suggestions || []).map(s => s.path).filter(p => !unchecked.includes(p));
  return [...fromRepo, ...manual.filter(p => !fromRepo.includes(p))];
}
