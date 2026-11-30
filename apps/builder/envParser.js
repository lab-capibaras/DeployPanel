// envParser.js — analizador de archivos .env
// El mismo cuerpo está en apps/web/src/lib/envParser.js: si cambias uno, cambia el otro.
function parseEnv(text) {
    const vars = [];
    const errors = [];
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m) { errors.push({ line: i + 1, message: 'No tiene el formato CLAVE=valor' }); continue; }

        const [, key, rest] = m;
        const startLine = i + 1;
        const quote = rest[0];
        let value;

        if (quote === '"' || quote === "'") {
            // Entre comillas: puede ocupar varias líneas hasta la comilla de cierre
            let chunk = rest.slice(1);
            let out = '';
            let closed = false;
            for (;;) {
                let end = -1;
                for (let k = 0; k < chunk.length; k++) {
                    if (quote === '"' && chunk[k] === '\\') { k++; continue; }   // \" no cierra el valor
                    if (chunk[k] === quote) { end = k; break; }
                }
                if (end !== -1) { out += chunk.slice(0, end); closed = true; break; }
                out += chunk + '\n';
                if (++i >= lines.length) break;
                chunk = lines[i];
            }
            if (!closed) { errors.push({ line: startLine, message: `Comilla sin cerrar en ${key}` }); continue; }
            value = quote === '"'
                ? out.replace(/\\(.)/g, (all, c) => ({ n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' }[c] ?? all))
                : out;                                   // las comillas simples son literales
        } else {
            value = rest.replace(/\s+#.*$/, '').trim();  // comentario al final: " # ..."
        }
        vars.push({ key, value, line: startLine });
    }

    // Si una clave se repite, gana la última
    const map = new Map();
    const duplicates = new Set();
    for (const v of vars) { if (map.has(v.key)) duplicates.add(v.key); map.set(v.key, v); }
    return { vars: [...map.values()], errors, duplicates: [...duplicates] };
}

module.exports = { parseEnv };
