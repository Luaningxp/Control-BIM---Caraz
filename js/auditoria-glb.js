// =====================================================================
// AUDITORÍA DESDE EL .glb (WebModelExport) · sin DOM: se puede probar en Node
//
// Convierte los parámetros que trae el .glb en las mismas tablas que los CSV de
// LinkParamExtract (gestión y COBie), para que el motor de auditoria-reglas.js
// las evalúe igual:
//   - Columnas fijas: Link Origen (= campo "modelo" del elemento), ID, Categoría, Familia, Tipo.
//   - Gestión: todas las columnas CSII_* de scene.extras.parametros.
//   - COBie: COBie.*, Classification.Uniclass.*, Assembly* + CSII_SUBCONTRATISTA (filtro).
//   - Parámetro que el .glb omite en el elemento (no asignado a su categoría) = "N/C",
//     igual que el CSV. Existe pero vacío = "".
//   - Sí/No: true = 1, false = 0. Números tal cual.
//   - Fuera: elementos que no son de modelo (Levels, Grids, planos de referencia…).
//   - Semana: fechaExportacion del .glb en hora de Lima.
// Lee el formato compacto WME-C1 (parametros/valores/tipos) y el formato con params{}.
// =====================================================================

/** Categorías que no son de modelo (no se auditan aunque vengan en el .glb). */
const BIC_NO_MODELO = new Set(['OST_LEVELS', 'OST_GRIDS', 'OST_REFERENCEPLANES', 'OST_CAMERAS', 'OST_VOLUMEOFINTEREST', 'OST_SECTIONBOX', 'OST_RVTLINKS', 'OST_ELEVATIONMARKS', 'OST_SECTIONS', 'OST_VIEWERS']);
const CAT_NO_MODELO = new Set(['levels', 'niveles', 'grids', 'rejillas', 'reference planes', 'planos de referencia', 'cameras', 'cámaras', 'scope boxes', 'cuadros de referencia', 'section boxes', 'cajas de sección', 'rvt links', 'vínculos rvt']);
export function esNoModelo(cat, bic) {
    if (bic && BIC_NO_MODELO.has(String(bic).toUpperCase())) return true;
    return CAT_NO_MODELO.has(String(cat || '').trim().toLowerCase());
}

const esGestion = (c) => /^CSII_/i.test(c);
const esCobie = (c) => /^(COBie\.|Classification\.Uniclass\.|Assembly[. ])/i.test(c);

/** Bloque JSON de un .glb (ArrayBuffer o Uint8Array). */
export function leerJsonGlb(buffer) {
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8.byteLength < 20 || dv.getUint32(0, true) !== 0x46546C67) throw new Error('no es un archivo .glb');
    const largo = dv.getUint32(12, true);
    if (dv.getUint32(16, true) !== 0x4E4F534A) throw new Error('el .glb no empieza con el bloque JSON');
    return JSON.parse(new TextDecoder().decode(u8.subarray(20, 20 + largo)));
}

/** Datos del modelo para mostrar y guardar (de scene.extras). */
export function datosExport(extras, archivo) {
    const x = extras || {};
    return {
        archivo: archivo || '',
        fechaExportacion: x.fechaExportacion ?? x.fecha_export ?? null,
        versionAddin: x.versionAddin ?? x.version_addin ?? null,
        vista: x.vista ?? null,
        nivelDetalle: x.nivelDetalle ?? x.nivel_detalle ?? null,
        archivoRevit: x.rutaArchivo ?? x.archivo ?? null
    };
}

/**
 * Elementos de un glTF ya leído (JSON). Devuelve { extras, parametros, elementos:[{id, modelo, cat, fam, tipo, bic, params}] }.
 * cat/nivel que el formato compacto omite salen del árbol (Nivel → Categoría → elemento).
 */
export function elementosDeJson(json) {
    const escena = (json.scenes || [])[json.scene || 0] || {};
    const x = escena.extras || {};
    const cols = Array.isArray(x.parametros) ? x.parametros : [];
    const vals = Array.isArray(x.valores) ? x.valores : null;
    const tipos = Array.isArray(x.tipos) ? x.tipos : [];
    const compacto = /^wme-c/i.test(String(x.formato ?? '')) && !!vals;
    const nodos = json.nodes || [];
    const padre = new Int32Array(nodos.length).fill(-1);
    nodos.forEach((n, i) => (n.children || []).forEach(c => { padre[c] = i; }));
    const valor = (i) => (Number.isInteger(i) && vals && i >= 0 && i < vals.length ? vals[i] : null);
    const volcar = (dest, p) => {
        if (!Array.isArray(p)) return;
        for (let k = 0; k + 1 < p.length; k += 2) { const nom = cols[p[k]]; if (nom != null) dest[nom] = valor(p[k + 1]); }
    };
    const delTipo = compacto ? tipos.map(t => { const o = {}; volcar(o, t?.p); return o; }) : [];
    const elementos = [];
    nodos.forEach((n, i) => {
        const u = n.extras;
        if (!u || u.uid == null || u.uid === '') return;
        const t = Number.isInteger(u.t) ? tipos[u.t] : null;
        const params = {};
        if (compacto) {
            if (t) Object.assign(params, delTipo[u.t]);
            volcar(params, u.p);
        }
        if (u.params && typeof u.params === 'object') Object.assign(params, u.params);
        const cat = u.cat ?? t?.cat ?? (padre[i] >= 0 ? nodos[padre[i]].name : '') ?? '';
        elementos.push({ id: u.id, modelo: u.modelo ?? '', cat, fam: u.fam ?? t?.fam ?? '', tipo: u.tipo ?? t?.tipo ?? '', bic: u.bic ?? t?.bic ?? '', params });
    });
    // Formato antiguo sin lista de parámetros: se arma con lo que traen los elementos
    const parametros = cols.length ? cols : [...new Set(elementos.flatMap(e => Object.keys(e.params)))];
    return { extras: x, parametros, elementos };
}

/** Valor del .glb como texto de CSV. Omitido = N/C. */
function texto(params, col) {
    if (!Object.prototype.hasOwnProperty.call(params, col)) return 'N/C';
    const v = params[col];
    if (v == null) return '';
    if (v === true) return '1';
    if (v === false) return '0';
    return String(v);
}

/**
 * Tablas de auditoría a partir de los elementos.
 * @param modeloRespaldo nombre del .glb sin extensión. Si el .glb trae un solo modelo (o ninguno),
 *   ese es el nombre del modelo: el campo "modelo" del elemento es el .rvt desde donde se exportó
 *   (puede ser una copia, p. ej. "… (1)_detached"). Si trae varios (federado) se usan los del vínculo.
 * @returns {{ gestion:{headers,rows}|null, cobie:{headers,rows}|null, elementos:number, excluidos:{[cat]:n}, modelosOrigen:string[] }}
 */
export function tablasDesdeElementos({ parametros, elementos }, modeloRespaldo = '') {
    const colsG = parametros.filter(esGestion);
    const hayCobie = parametros.some(esCobie);
    const colsC = hayCobie ? [...parametros.filter(esCobie), ...parametros.filter(c => /^CSII_SUBCONTRATISTA$/i.test(c))] : [];
    const fijas = ['Link Origen', 'ID', 'Categoría', 'Familia', 'Tipo'];
    const excluidos = {};
    const filasG = [], filasC = [];
    const modelosOrigen = [...new Set(elementos.filter(e => !esNoModelo(e.cat, e.bic)).map(e => String(e.modelo || '').trim()).filter(Boolean))];
    const unico = modelosOrigen.length <= 1 && modeloRespaldo ? String(modeloRespaldo) : null;
    elementos.forEach(e => {
        if (esNoModelo(e.cat, e.bic)) { excluidos[e.cat || '(sin categoría)'] = (excluidos[e.cat || '(sin categoría)'] || 0) + 1; return; }
        const base = [unico ?? String(e.modelo || modeloRespaldo || ''), String(e.id ?? ''), String(e.cat ?? ''), String(e.fam ?? ''), String(e.tipo ?? '')];
        if (colsG.length) filasG.push([...base, ...colsG.map(c => texto(e.params, c))]);
        if (colsC.length) filasC.push([...base, ...colsC.map(c => texto(e.params, c))]);
    });
    return {
        gestion: colsG.length ? { headers: [...fijas, ...colsG], rows: filasG } : null,
        cobie: colsC.length ? { headers: [...fijas, ...colsC], rows: filasC } : null,
        elementos: filasG.length || filasC.length,
        excluidos,
        modelosOrigen
    };
}

/** Tabla → texto CSV (coma, comillas RFC 4180), para guardarla como borrador. */
export function csvTexto(t) {
    const q = (v) => { const s = String(v ?? ''); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    return [t.headers, ...t.rows].map(r => r.map(q).join(',')).join('\r\n');
}

/** Fecha (AAAA-MM-DD) en hora de Lima de un ISO con zona; null si no se puede leer. */
export function fechaLima(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (isNaN(d)) return null;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
