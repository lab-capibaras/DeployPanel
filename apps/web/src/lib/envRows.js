// envRows.js — filas del editor de variables (EnvEditor) ↔ lo que espera el backend

// Las que el build escribe dentro del JavaScript compilado: cualquiera que abra el sitio las ve
const PUBLIC_PREFIXES = ['VITE_', 'NEXT_PUBLIC_', 'REACT_APP_', 'NUXT_PUBLIC_', 'EXPO_PUBLIC_', 'GATSBY_', 'PUBLIC_'];
export const isPublicVar = (key) => PUBLIC_PREFIXES.some(p => key.startsWith(p));

const uid = () => Math.random().toString(36).slice(2, 10);
export const newRow = (key = '', value = '') => ({ id: uid(), key, value });

export const toRows = (vars = []) => vars.map(v => newRow(v.key, v.value));
export const toPayload = (rows) => rows.filter(r => r.key.trim()).map(r => ({ key: r.key.trim(), value: r.value }));
