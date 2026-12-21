// =====================================================================
// AUDITORÍA DE MODELOS · motor de reglas (sin DOM: se puede probar en Node)
//
// Entrada: CSV del add-in LinkParamExtract (una fila por elemento).
//   - Param-Gest-…  : columnas CSII_* (parámetros de gestión)
//   - Param-COBie-… : columnas COBie.* / Classification.Uniclass.* / Assembly.*
//
// Reglas acordadas (hilo "Automatizar auditoría de modelos desde CSV"):
//   - % de un parámetro = elementos que cumplen / elementos evaluados.
//   - "N/C" = el add-in detectó que la categoría no tiene ese parámetro:
//     NO cuenta en el % (sale del denominador) y se reporta aparte.
//   - Vacío = falta llenarlo: no cumple.
//   - Sufijos (_1, _2, " 1"…): procesos constructivos no modelados del mismo
//     elemento. Se evalúan hasta el sufijo elegido en la plantilla, con la
//     misma regla y área que el parámetro base; "n/a" / "No aplica" cumple.
//   - COBie/Uniclass: cumple si tiene más de 2 caracteres o es un número;
//     "n/a" (estándar COBie) cumple. Assembly.* cuenta dentro de Uniclass.
//   - Filtro por CSII_SUBCONTRATISTA: opcional (modelos con varias subcontratas).
//   - % Parámetros = (Gestión·w + Uniclass·w + COBie·w) / suma de pesos presentes.
//   - % Total = Σ ítem · peso (ítems faltantes = 0), como el Excel "Resumen general".
// =====================================================================

/** Lunes de la semana S1 (numeración del Resumen general). */
export const SEMANA_BASE = '2025-12-29';

const DIA = 86400000;

export function semanaDeFecha(iso) {
    if (!iso) return null;
    const d = (Date.parse(iso + 'T00:00:00Z') - Date.parse(SEMANA_BASE + 'T00:00:00Z')) / DIA;
    return Math.floor(d / 7) + 1;
}

export function lunesDeSemanaN(n) {
    const t = Date.parse(SEMANA_BASE + 'T00:00:00Z') + (n - 1) * 7 * DIA;
    return new Date(t).toISOString().slice(0, 10);
}

/** Fecha del nombre del archivo: …_261201.csv → 2026-12-01 (aa mm dd). */
export function fechaDeNombre(nombre) {
    const m = String(nombre || '').match(/(?:^|[_\-\s])(\d{2})(\d{2})(\d{2})(?=\D*$)/);
    if (!m) return null;
    const [_, aa, mm, dd] = m;
    const iso = `20${aa}-${mm}-${dd}`;
    const d = new Date(iso + 'T00:00:00Z');
    if (isNaN(d) || d.toISOString().slice(0, 10) !== iso) return null;
    return iso;
}

/** Quita ".rvt" y espacios: clave del modelo. */
export const codigoModelo = (s) => String(s || '').trim().replace(/\.rvt$/i, '').trim();

// ---------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------
/** CSV (coma o punto y coma, comillas RFC 4180, BOM) → { headers, rows: string[][] } */
export function parseCSV(texto) {
    let s = String(texto || '');
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    const primera = s.slice(0, s.indexOf('\n') > 0 ? s.indexOf('\n') : s.length);
    const sep = (primera.split(';').length > primera.split(',').length) ? ';' : ',';
    const filas = [];
    let fila = [], campo = '', enComillas = false;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (enComillas) {
            if (c === '"') {
                if (s[i + 1] === '"') { campo += '"'; i++; }
                else enComillas = false;
            } else campo += c;
        } else if (c === '"') enComillas = true;
        else if (c === sep) { fila.push(campo); campo = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && s[i + 1] === '\n') i++;
            fila.push(campo); campo = '';
            if (fila.length > 1 || fila[0] !== '') filas.push(fila);
            fila = [];
        } else campo += c;
    }
    if (campo !== '' || fila.length) { fila.push(campo); if (fila.length > 1 || fila[0] !== '') filas.push(fila); }
    const headers = (filas.shift() || []).map(h => h.trim());
    return { headers, rows: filas };
}

/** 'gestion' | 'cobie' | null según las columnas. */
export function tipoCSV(headers) {
    const h = headers || [];
    const nCobie = h.filter(x => /^(COBie\.|Classification\.Uniclass\.|Assembly\.)/i.test(x)).length;
    const nCsii = h.filter(x => /^CSII_/i.test(x) && !/^CSII_SUBCONTRATISTA$/i.test(x)).length;
    if (nCobie > 0 && nCobie >= nCsii) return 'cobie';
    if (nCsii > 0) return 'gestion';
    return null;
}

// ---------------------------------------------------------------------
// Catálogos
// ---------------------------------------------------------------------
export const AREAS = ['PLANEAMIENTO', 'PRODUCCIÓN', 'CALIDAD', 'COSTOS', 'BIM'];
export const NOMBRE_AREA = { PLANEAMIENTO: 'Planeamiento', 'PRODUCCIÓN': 'Producción', CALIDAD: 'Calidad', COSTOS: 'Costos', BIM: 'BIM' };

/**
 * Parámetros de gestión. defecto = se evalúa sin tocar la plantilla
 * (los mismos que la hoja RESUMEN del Excel de parámetros de gestión).
 */
export const PARAMS_GESTION = [
    { base: 'CSII_ADJUDICADO',            area: 'COSTOS',       regla: 'ct_ec',         defecto: true },
    { base: 'CSII_COD_PARTIDA',           area: 'COSTOS',       regla: 'codigo',        defecto: true },
    { base: 'CSII_NOMBRE_PARTIDA',        area: 'COSTOS',       regla: 'texto3',        defecto: true },
    { base: 'CSII_UNIDAD_PARTIDA',        area: 'COSTOS',       regla: 'lista', lista: 'unidad_partida', defecto: true },
    { base: 'CSII_COSTO',                 area: 'COSTOS',       regla: 'numero',        defecto: false },
    { base: 'CSII_NUMERO_VALORIZACION',   area: 'COSTOS',       regla: 'entero',        defecto: true },
    { base: 'CSII_VALORIZADO',            area: 'COSTOS',       regla: 'uno',           defecto: true },
    { base: 'CSII_VALORIZADO_FECHA',      area: 'COSTOS',       regla: 'fecha',         defecto: true },
    { base: 'CSII_PLANIFICADO',           area: 'PLANEAMIENTO', regla: 'uno',           defecto: true },
    { base: 'CSII_PLANIFICADO_F.INICIO',  area: 'PLANEAMIENTO', regla: 'fecha',         defecto: true },
    { base: 'CSII_PLANIFICADO_F.FIN',     area: 'PLANEAMIENTO', regla: 'fecha',         defecto: true },
    { base: 'CSII_SEMANA_PLANIFICADA',    area: 'PLANEAMIENTO', regla: 'entero',        defecto: false },
    { base: 'CSII_CODIGO_WBS',            area: 'PLANEAMIENTO', regla: 'texto3',        defecto: false },
    { base: 'CSII_ACTIVIDAD',             area: 'PLANEAMIENTO', regla: 'texto3',        defecto: false },
    { base: 'CSII_EJECUTADO',             area: 'PRODUCCIÓN',   regla: 'uno',           defecto: true },
    { base: 'CSII_EJECUTADO_F.INICIO',    area: 'PRODUCCIÓN',   regla: 'fecha',         defecto: true },
    { base: 'CSII_EJECUTADO_F.FIN',       area: 'PRODUCCIÓN',   regla: 'fecha',         defecto: true },
    { base: 'CSII_SEMANA_EJECUTADA',      area: 'PRODUCCIÓN',   regla: 'entero',        defecto: false },
    { base: 'CSII_LIBERADO',              area: 'CALIDAD',      regla: 'uno',           defecto: true },
    { base: 'CSII_LIBERADO_FECHA',        area: 'CALIDAD',      regla: 'fecha',         defecto: true },
    { base: 'CSII_LINK_CALIDAD',          area: 'CALIDAD',      regla: 'url_acc',       defecto: true },
    { base: 'CSII_PROTOCOLO',             area: 'CALIDAD',      regla: 'protocolo',     defecto: true },
    { base: 'CSII_DESCRIPCION',           area: 'BIM',          regla: 'texto3',        defecto: true },
    { base: 'CSII_EDIFICACION',           area: 'BIM',          regla: 'lista', lista: 'edificacion', defecto: true },
    { base: 'CSII_NIVEL',                 area: 'BIM',          regla: 'lista', lista: 'nivel', defecto: true },
    { base: 'CSII_SECTOR_PRODUCCION',     area: 'BIM',          regla: 'lista', lista: 'sector_produccion', defecto: true },
    { base: 'CSII_SECTOR_PLANIMETRIA',    area: 'BIM',          regla: 'lista', lista: 'sector_planimetria', defecto: true },
    { base: 'CSII_CODIGO_AMBIENTE',       area: 'BIM',          regla: 'texto3',        defecto: false },
    { base: 'CSII_NOMBRE_AMBIENTE',       area: 'BIM',          regla: 'texto3',        defecto: false },
    { base: 'CSII_SUBCONTRATISTA',        area: 'BIM',          regla: 'subcontrata',   defecto: true },
    { base: 'CSII_ID',                    area: 'BIM',          regla: 'id',            defecto: true }
];

export const NOMBRE_LISTA = {
    edificacion: 'Edificación', nivel: 'Nivel', sector_produccion: 'Sector de producción',
    sector_planimetria: 'Sector de planimetría', unidad_partida: 'Unidad de partida'
};

export const TEXTO_REGLA = {
    ct_ec: 'empieza con CT o EC',
    codigo: 'formato 01.02.03, 1.2.3 o 1.02.3 (flexible)',
    codigo_estricto: 'formato 01.02.03 (estricto: 2 dígitos por nivel)',
    texto3: '3 o más caracteres',
    protocolo: 'más de 3 caracteres',
    lista: 'está en la lista',
    numero: 'número mayor que 0',
    entero: 'entero de 1 en adelante',
    uno: '1 = Yes',
    fecha: 'fecha AAAA-MM-DD (año-mes-día)',
    url_acc: 'empieza con https://acc.autodesk',
    subcontrata: 'igual a la subcontrata auditada',
    id: 'igual al ID del elemento',
    cobie: 'más de 2 caracteres o número'
};

/**
 * Bloque manual del % ponderado (pesos por defecto = Excel "Resumen general").
 * binario = 0 / 100 % (en el Excel: 0 = no cumple, 1 = cumple).
 */
export const BLOQUES = [
    { id: 'parametros', nombre: 'Parámetros', campo: 'pct_parametros', items: [
        { id: 'gestion', nombre: 'Parámetros de gestión CSII' },
        { id: 'uniclass', nombre: 'Uniclass 2015' },
        { id: 'cobie', nombre: 'COBie (Type y Component)' }] },
    { id: 'presentaciones', nombre: 'Presentaciones IFC - COBie - RFC', campo: 'pct_presentaciones', items: [
        { id: 'ifc_project_info', nombre: 'IFC Project Information' },
        { id: 'hoja_cobie', nombre: 'Hoja COBie' },
        { id: 'rfc', nombre: 'RFC' }] },
    { id: 'browser', nombre: 'Project Browser', campo: 'pct_browser', items: [
        { id: 'views', nombre: 'Views' },
        { id: 'schedules', nombre: 'Schedules' },
        { id: 'sheets', nombre: 'Sheets' },
        { id: 'opening_sheet', nombre: 'Opening sheet', binario: true }] },
    { id: 'qaqc', nombre: 'QA/QC (calidad del modelo)', campo: 'pct_qaqc', items: [
        { id: 'model_checker', nombre: 'Model Checker' },
        { id: 'matriz_interferencias', nombre: 'Avance de la matriz de interferencias' },
        { id: 'peb', nombre: 'PEB (exclusiones, recomendaciones, etc.)' },
        { id: 'georreferenciacion', nombre: 'Georreferenciación PEB', binario: true },
        { id: 'categorias_no_asignadas', nombre: 'Categorías no asignadas en los parámetros' },
        { id: 'fase_proyecto', nombre: 'Fase de proyecto (solo 1 fase)' },
        { id: 'niveles_peb', nombre: 'Niveles PEB' },   // % real del add-in (niveles conformes / total)
        { id: 'no_genericos', nombre: 'No modelos genéricos', binario: true }] },
    { id: 'nomenclatura', nombre: 'Nomenclatura', campo: 'pct_nomenclatura', items: [
        { id: 'familia', nombre: 'Familia' },
        { id: 'tipo', nombre: 'Tipo' },
        { id: 'estandarizacion', nombre: 'Estandarización (textos, líneas, filtros, leyendas…)' }] }
];

export const ITEMS_MANUALES = BLOQUES.filter(b => b.id !== 'parametros').flatMap(b => b.items);

/** Valores del bloque manual definidos (0 a 1), sin vacíos ni ítems desconocidos. */
export function manualDefinido(m) {
    const r = {};
    ITEMS_MANUALES.forEach(it => { const v = m?.[it.id]; if (v != null && v !== '' && !isNaN(v)) r[it.id] = Math.max(0, Math.min(1, Number(v))); });
    return r;
}

// ---------------------------------------------------------------------
// JSON del add-in ModelConformanceChecker (formato ZENTRYC-AUDIT v1)
// ---------------------------------------------------------------------
/** clave del JSON → ítem del bloque manual. Las claves "mc:<Sección>" solo son detalle. */
export const ADDIN_ITEMS = {
    vistas: 'views', tablas: 'schedules', planos: 'sheets',
    modelChecker: 'model_checker', fases: 'fase_proyecto', niveles: 'niveles_peb', modelosGenericos: 'no_genericos',
    nomenclaturaFamilias: 'familia', nomenclaturaTipos: 'tipo'
};
export const ADDIN_TIPOS = { conformidad: 'Conformidad', modelChecker: 'Model Checker' };

/** Lee y valida un JSON del add-in. Lanza Error con el motivo si no sirve. */
export function leerJsonAddin(texto) {
    let j;
    try { j = JSON.parse(String(texto || '').replace(/^\uFEFF/, '')); } catch { throw new Error('no es un JSON válido'); }
    if (!j || j.formato !== 'ZENTRYC-AUDIT') throw new Error('no es un archivo ZENTRYC-AUDIT del add-in');
    if (Number(j.versionFormato) !== 1) throw new Error(`versión de formato ${j.versionFormato ?? '?'} no soportada (se espera la 1)`);
    if (!ADDIN_TIPOS[j.tipo]) throw new Error(`tipo "${j.tipo}" desconocido`);
    if (!Array.isArray(j.modelos)) throw new Error('no trae la lista de modelos');
    if (isNaN(Date.parse(j.fecha))) throw new Error('fecha inválida');
    return j;
}

/**
 * Une los JSON cargados para un modelo. Por cada clave manda el archivo con la fecha más reciente
 * (las secciones de Model Checker se toman completas del último archivo de ese tipo).
 * items: { idItem: { clave, nombre, conformes, total, pct (0-1 | null), estado, detalle, tipo, fecha } }
 */
export function unirAddin(jsons, modelo) {
    const cod = codigoModelo(modelo).toUpperCase();
    const out = { encontrado: false, items: {}, mc: null, mcSecciones: [], avisos: [], omitido: null, archivos: [] };
    const orden = [...(jsons || [])].sort((a, b) => Date.parse(a.fecha) - Date.parse(b.fecha));
    orden.forEach(j => {
        const m = j.modelos.find(x => codigoModelo(x?.modelo).toUpperCase() === cod);
        if (!m) {
            const om = (j.omitidos || []).find(x => codigoModelo(x?.modelo).toUpperCase() === cod);
            if (om) out.omitido = { tipo: j.tipo, fecha: j.fecha, motivo: om.motivo || '' };
            return;
        }
        out.encontrado = true;
        out.archivos.push({ tipo: j.tipo, fecha: j.fecha });
        if (j.tipo === 'modelChecker') out.mcSecciones = [];
        (m.avisos || []).forEach(a => out.avisos.push(`${ADDIN_TIPOS[j.tipo]}: ${a}`));
        (m.resultados || []).forEach(r => {
            if (!r || typeof r !== 'object' || !r.clave) return;
            const n = r.porcentaje == null || r.porcentaje === '' || isNaN(r.porcentaje) ? null : Math.max(0, Math.min(100, Number(r.porcentaje))) / 100;
            const info = { clave: r.clave, nombre: r.nombre || r.clave, conformes: r.conformes ?? null, total: r.total ?? null, pct: n,
                           estado: n == null ? 'sinDatos' : (r.estado || ''), detalle: r.detalle || '', tipo: j.tipo, fecha: j.fecha };
            const id = ADDIN_ITEMS[r.clave];
            if (id && (n != null || !out.items[id])) out.items[id] = info;   // un "sin datos" nuevo no borra un valor real
            if (r.clave === 'modelChecker') out.mc = { ...info, info: r.info ?? null, noEjecutadas: r.noEjecutadas ?? null, errores: r.errores ?? null, configuracion: m.configuracion || '' };
            else if (String(r.clave).startsWith('mc:')) out.mcSecciones.push(info);
        });
    });
    if (out.encontrado && out.omitido && out.archivos.some(a => Date.parse(a.fecha) >= Date.parse(out.omitido.fecha))) out.omitido = null;
    return out;
}

// ---------------------------------------------------------------------
// Utilidades de valores
// ---------------------------------------------------------------------
export const norm = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toUpperCase();
const esNC = (v) => norm(v) === 'N/C';

/**
 * Valores especiales y cómo se tratan (configurable por parámetro en la plantilla):
 * 'cumple' | 'falla' (no cumple) | 'fuera' (fuera del cálculo, se reporta aparte).
 */
export const ESPECIALES = [
    { id: 'na', texto: 'n/a' },
    { id: 'nc', texto: 'N/C' },
    { id: 'noaplica', texto: 'No aplica' }
];
export const TRATOS = { cumple: 'Cumple', falla: 'No cumple', fuera: 'Fuera del cálculo' };
export function tipoEspecial(v) {
    const n = norm(v);
    if (n === 'N/A') return 'na';
    if (n === 'N/C') return 'nc';
    if (n === 'NO APLICA') return 'noaplica';
    return null;
}
/** Trato por defecto: n/a cumple en COBie y en sufijos, no cumple en el parámetro base; N/C y No aplica fuera del cálculo. */
export function tratoDefecto({ grupo, sufijo }) {
    const naCumple = grupo === 'COBIE' || grupo === 'UNICLASS' || (sufijo || 0) > 0;
    return { na: naCumple ? 'cumple' : 'falla', nc: 'fuera', noaplica: 'fuera' };
}
export function tratoDe(cfg, col, info) {
    return { ...tratoDefecto(info), formato: cfg.formato_codigo || 'flexible', ...((cfg.especiales || {})[col] || {}) };
}
/** Código de partida normalizado: 1.02.3 -> 01.02.03 (para comparar formatos distintos). */
export const normCodigo = (s) => String(s || '').trim().split('.').map(x => x.padStart(2, '0')).join('.');
/** Nombre de partida normalizado: sin mayúsculas, tildes ni espacios de más. */
export const normNombre = (s) => norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const esNumero = (v) => v !== '' && /^[-+]?\d+([.,]\d+)?$/.test(v);

export function esFechaValida(v) {
    const s = String(v || '').trim();
    if (!s) return false;
    // Solo año-mes-día (AAAA-MM-DD), como lo exporta el add-in.
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? valida(+m[1], +m[2], +m[3]) : false;
}
function valida(a, mm, d) {
    if (a < 2000 || a > 2099 || mm < 1 || mm > 12 || d < 1) return false;
    return d <= new Date(Date.UTC(a, mm, 0)).getUTCDate();
}

// Parámetros Sí/No de Revit (Yes = 1, No = 0): CSII_PLANIFICADO, CSII_EJECUTADO, CSII_LIBERADO, CSII_VALORIZADO y sus sufijos.
const RE_SINO = /^(?:CSII_)?(?:VALORIZADO|PLANIFICADO|EJECUTADO|LIBERADO)(?:[_ ]\d{1,2})?$/i;
export const esParamSiNo = (col) => RE_SINO.test(String(col || '').trim());
/** 1 (Yes, Sí, Si, True o 1), 0 (No, False o 0) o null si es otro valor o vacío. */
export function sino(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return null;
    const n = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    if (['YES', 'SI', 'TRUE', 'VERDADERO'].includes(n)) return 1;
    if (['NO', 'FALSE', 'FALSO'].includes(n)) return 0;
    const x = parseFloat(s.replace(',', '.'));
    if (/^-?\d+([.,]\d+)?$/.test(s) && (x === 1 || x === 0)) return x;
    return null;
}
/** Texto para mostrar un valor Sí/No: "Yes (1)", "No (0)" o el valor tal cual. */
export const textoSiNo = (v) => { const b = sino(v); return b === 1 ? 'Yes (1)' : (b === 0 ? 'No (0)' : String(v == null ? '' : v).trim()); };

/** ¿Cumple el valor la regla? Devuelve null si cumple o el motivo si no. */
export function motivoFalla(regla, v, ctx) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return 'vacío';
    switch (regla) {
        case 'ct_ec': return /^(CT|EC)/i.test(s) ? null : 'no empieza con CT o EC';
        case 'codigo': return (ctx.formatoCodigo === 'estricto' ? /^\d{2}(\.\d{2})+$/ : /^\d{1,2}(\.\d{1,2})+$/).test(s) ? null
            : (ctx.formatoCodigo === 'estricto' ? 'formato inválido (debe ser 01.02.03)' : 'formato de código inválido');
        case 'texto3': return s.length >= 3 ? null : 'menos de 3 caracteres';
        case 'protocolo': return s.length > 3 ? null : 'protocolo inválido';
        case 'uno': { const b = sino(s); return b === 1 ? null : (b === 0 ? 'No (0)' : `vale ${s} (debe ser Yes = 1)`); }
        case 'fecha': return esFechaValida(s) ? null : 'fecha inválida (debe ser AAAA-MM-DD)';
        case 'url_acc': return /^https:\/\/acc\.autodesk/i.test(s) ? null : 'no es un enlace de ACC';
        case 'entero': return (/^\d+$/.test(s) && parseInt(s, 10) >= 1) ? null : 'no es un entero ≥ 1';
        case 'numero': return (esNumero(s) && parseFloat(s.replace(',', '.')) > 0) ? null : 'no es un número > 0';
        case 'lista': return ctx.lista && ctx.lista.has(norm(s)) ? null : 'no está en la lista';
        case 'subcontrata': return !ctx.subcontrata || norm(s) === norm(ctx.subcontrata) ? null : `es de otra subcontrata (${s})`;
        case 'id': return s === String(ctx.id || '').trim() ? null : 'distinto al ID del elemento';
        case 'cobie': return (s.length > 2 || esNumero(s)) ? null : 'menos de 3 caracteres';
        default: return null;
    }
}

// ---------------------------------------------------------------------
// Columnas y sufijos
// ---------------------------------------------------------------------
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Columnas del CSV que corresponden a un parámetro base: [{col, idx, sufijo}] */
export function columnasDe(headers, base) {
    const re = new RegExp('^' + escRe(base) + '(?:[_ ](\\d{1,2}))?$', 'i');
    const out = [];
    headers.forEach((h, idx) => {
        const m = h.match(re);
        if (m) out.push({ col: h, idx, sufijo: m[1] ? parseInt(m[1], 10) : 0 });
    });
    return out.sort((a, b) => a.sufijo - b.sufijo);
}

/** Mayor sufijo presente en un CSV de gestión. */
export function maxSufijo(headers) {
    let max = 0;
    PARAMS_GESTION.forEach(p => columnasDe(headers, p.base).forEach(c => { if (c.sufijo > max) max = c.sufijo; }));
    return max;
}

/** Plantilla por defecto. */
export const PLANTILLA_DEFECTO = Object.freeze({
    sufijos_max: 0,
    filtrar_subcontrata: false,
    activar: [],        // parámetros base que no se evalúan por defecto y el auditor activó
    desactivar: [],     // columnas (exactas) que el auditor desmarcó
    forzar: [],         // columnas con sufijo vacías en todo el modelo que el auditor sí quiere evaluar
    consistencia_wbs: false,      // alerta de consistencia CSII_CODIGO_WBS → CSII_ACTIVIDAD (apagada por defecto)
    formato_codigo: 'flexible',   // formato por defecto de CSII_COD_PARTIDA (y sufijos) si la columna no tiene uno propio
    especiales: {}      // { columna: { na, nc, noaplica: 'cumple'|'falla'|'fuera', formato: 'flexible'|'estricto' } } solo lo que difiere del defecto
});

export function plantillaCompleta(cfg) {
    const c = { ...PLANTILLA_DEFECTO, ...(cfg || {}) };
    c.activar = [...(c.activar || [])]; c.desactivar = [...(c.desactivar || [])]; c.forzar = [...(c.forzar || [])];
    c.sufijos_max = Math.max(0, Math.min(9, parseInt(c.sufijos_max, 10) || 0));
    c.filtrar_subcontrata = !!c.filtrar_subcontrata;
    c.consistencia_wbs = !!c.consistencia_wbs;
    c.formato_codigo = c.formato_codigo === 'estricto' ? 'estricto' : 'flexible';
    c.especiales = JSON.parse(JSON.stringify(c.especiales || {}));
    delete c.manual;        // los valores del bloque manual de una plantilla van aparte (no son reglas)
    delete c.subcontrata;   // la subcontrata guardada en una plantilla se aplica al campo, no es una regla
    delete c.sub_filtro;    // ídem: valor de CSII_SUBCONTRATISTA con el que se filtran los elementos
    delete c.fuente;        // origen del resultado (.glb): dato informativo, no es una regla
    delete c.addin;         // ítems del bloque manual que vinieron del JSON del add-in: informativo
    return c;
}

// ---------------------------------------------------------------------
// Población (modelo + filtro por subcontrata)
// ---------------------------------------------------------------------
function poblacion(csv, { modelo, subcontrata, filtrar }) {
    const h = csv.headers;
    const iLink = h.findIndex(x => /^link origen$/i.test(x));
    const iSub = h.findIndex(x => /^CSII_SUBCONTRATISTA$/i.test(x));
    const cod = codigoModelo(modelo);
    return csv.rows.filter(r =>
        (iLink < 0 || !cod || codigoModelo(r[iLink]) === cod) &&
        (!filtrar || iSub < 0 || norm(r[iSub]) === norm(subcontrata)));
}

/** Modelos (Link Origen) del CSV con su número de elementos. */
export function modelosDe(csv) {
    const i = csv.headers.findIndex(x => /^link origen$/i.test(x));
    const m = new Map();
    csv.rows.forEach(r => { const k = codigoModelo(i >= 0 ? r[i] : ''); m.set(k, (m.get(k) || 0) + 1); });
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * Subcontratistas (CSII_SUBCONTRATISTA) del CSV para un modelo, con conteo.
 * Une mayúsculas/espacios ("aya" = "AYA ") y muestra la escritura más frecuente.
 * Los vacíos van al final como ['', n].
 */
export function subcontratasDe(csv, modelo) {
    const h = csv.headers;
    const iSub = h.findIndex(x => /^CSII_SUBCONTRATISTA$/i.test(x));
    if (iSub < 0) return [];
    const m = new Map();   // norm -> { n, escrituras: Map }
    let vacios = 0;
    poblacion(csv, { modelo, filtrar: false }).forEach(r => {
        const txt = String(r[iSub] || '').trim();
        if (!txt) { vacios++; return; }
        const k = norm(txt);
        const e = m.get(k) || { n: 0, escrituras: new Map() };
        e.n++; e.escrituras.set(txt, (e.escrituras.get(txt) || 0) + 1);
        m.set(k, e);
    });
    const lista = [...m.values()].map(e => [[...e.escrituras.entries()].sort((a, b) => b[1] - a[1])[0][0], e.n]).sort((a, b) => b[1] - a[1]);
    if (vacios) lista.push(['', vacios]);
    return lista;
}

const MAX_FALLAS = 300;
const promedio = (xs) => { const v = xs.filter(x => x != null && !isNaN(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

function infoElemento(h, r) {
    const g = (re) => { const i = h.findIndex(x => re.test(x)); return i >= 0 ? r[i] : ''; };
    return { id: g(/^ID$/i), categoria: g(/^categor/i), familia: g(/^familia$/i), tipo: g(/^tipo$/i) };
}

// ---------------------------------------------------------------------
// Evaluación de gestión
// ---------------------------------------------------------------------
/**
 * @returns {{elementos, params:[{col, base, sufijo, area, regla, evaluado, motivoNoEval, cumple, total, nc, pct, fallas, nFallas}], areas, pct}}
 */
export function evaluarGestion(csv, { modelo, subcontrata, plantilla, listas, maxFallas = MAX_FALLAS }) {
    const cfg = plantillaCompleta(plantilla);
    const h = csv.headers;
    const filas = poblacion(csv, { modelo, subcontrata, filtrar: cfg.filtrar_subcontrata });
    const iId = h.findIndex(x => /^ID$/i.test(x));
    const setsListas = {};
    Object.entries(listas || {}).forEach(([k, arr]) => { setsListas[k] = new Set((arr || []).map(norm)); });
    const params = [];


    PARAMS_GESTION.forEach(p => {
        const cols = columnasDe(h, p.base);
        const activo = p.defecto || cfg.activar.includes(p.base);
        cols.forEach(c => {
            const r = { col: c.col, base: p.base, sufijo: c.sufijo, area: p.area, regla: p.regla, lista: p.lista || null,
                        evaluado: false, motivoNoEval: '', cumple: 0, total: 0, nc: 0, fuera: { na: 0, nc: 0, noaplica: 0 }, excl: 0,
                        pct: null, fallas: [], nFallas: 0, vacia: false, trato: tratoDe(cfg, c.col, { sufijo: c.sufijo }) };
            const vacia = filas.every(f => !String(f[c.idx] || '').trim());
            r.vacia = vacia;
            if (!activo) r.motivoNoEval = 'no se evalúa por defecto';
            else if (c.sufijo > cfg.sufijos_max) r.motivoNoEval = `sufijo mayor a ${cfg.sufijos_max}`;
            else if (cfg.desactivar.includes(c.col)) r.motivoNoEval = 'desmarcado';
            else if (c.sufijo > 0 && vacia && !cfg.forzar.includes(c.col)) r.motivoNoEval = 'columna vacía en todo el modelo';
            else r.evaluado = true;

            if (r.evaluado) {
                const ctx = { lista: p.lista ? setsListas[p.lista] : null, subcontrata: cfg.filtrar_subcontrata || subcontrata ? subcontrata : '',
                              formatoCodigo: r.trato.formato };
                filas.forEach(f => {
                    const v = f[c.idx];
                    let motivo;
                    const esp = tipoEspecial(v);
                    if (esp) {
                        const t = r.trato[esp];
                        if (t === 'fuera') { r.fuera[esp]++; r.excl++; if (esp === 'nc') r.nc++; return; }
                        motivo = t === 'cumple' ? null : `dice "${ESPECIALES.find(e => e.id === esp).texto}"`;
                    } else { ctx.id = iId >= 0 ? f[iId] : ''; motivo = motivoFalla(p.regla, v, ctx); }
                    r.total++;
                    if (!motivo) r.cumple++;
                    else {
                        r.nFallas++;
                        if (r.fallas.length < maxFallas) r.fallas.push({ ...infoElemento(h, f), valor: String(v || ''), motivo });
                    }
                });
                r.pct = r.total ? r.cumple / r.total : null;
            }
            params.push(r);
        });
    });

    const areas = {};
    AREAS.forEach(a => { areas[a] = promedio(params.filter(x => x.evaluado && x.area === a).map(x => x.pct)); });
    // Correlación código–nombre: solo alerta (no afecta el %). Pares base y sufijos hasta sufijos_max.
    const colsCod = columnasDe(h, 'CSII_COD_PARTIDA'), colsNom = columnasDe(h, 'CSII_NOMBRE_PARTIDA');
    const correlacion = [];
    const correlacionResumen = { total: 0, concordantes: 0, inconsistentes: 0, codigos: 0, porSufijo: [] };
    colsCod.filter(c => c.sufijo <= cfg.sufijos_max).forEach(c => {
        const nom = colsNom.find(n => n.sufijo === c.sufijo);
        if (!nom) return;
        const r = revisarCorrelacion({ cod: c, nom }, filas, correlacion);
        correlacionResumen.porSufijo.push(r);
        ['total', 'concordantes', 'inconsistentes', 'codigos'].forEach(k => { correlacionResumen[k] += r[k]; });
    });
    // Consistencia protocolo → link de calidad: solo alerta. Comparación exacta (solo se quitan espacios de los extremos).
    const colsProt = columnasDe(h, 'CSII_PROTOCOLO'), colsLink = columnasDe(h, 'CSII_LINK_CALIDAD');
    const protocolo = [];
    const protocoloResumen = { total: 0, concordantes: 0, inconsistentes: 0, codigos: 0, porSufijo: [], sinPar: [] };
    colsProt.filter(c => c.sufijo <= cfg.sufijos_max).forEach(c => {
        const link = colsLink.find(n => n.sufijo === c.sufijo);
        if (!link) { protocoloResumen.sinPar.push(c.col); return; }
        const r = revisarProtocolo({ cod: c, nom: link }, filas, protocolo);
        r.colA = c.col; r.colB = link.col;
        protocoloResumen.porSufijo.push(r);
        ['total', 'concordantes', 'inconsistentes', 'codigos'].forEach(k => { protocoloResumen[k] += r[k]; });
    });
    // Partida completa (solo alerta): según COD_PARTIDA_n, las demás columnas del mismo sufijo deben estar llenas (3 grupos).
    const partidaCompleta = [];
    const partidaCompletaResumen = revisarPartidaCompleta(h, filas, cfg.sufijos_max, partidaCompleta);
    // Consistencia código WBS → actividad (solo alerta, apagada por defecto): un código WBS = una sola actividad.
    const wbs = [];
    let wbsResumen = null;
    if (cfg.consistencia_wbs) {
        const cW = columnasDe(h, 'CSII_CODIGO_WBS').find(c => c.sufijo === 0), cA = columnasDe(h, 'CSII_ACTIVIDAD').find(c => c.sufijo === 0);
        wbsResumen = { total: 0, concordantes: 0, inconsistentes: 0, codigos: 0, porSufijo: [], sinPar: [] };
        if (cW && cA) {
            const r = revisarCorrelacion({ cod: cW, nom: cA }, filas, wbs, { clave: (x) => norm(x), valor: normNombre });
            r.colA = cW.col; r.colB = cA.col;
            wbsResumen.porSufijo.push(r);
            ['total', 'concordantes', 'inconsistentes', 'codigos'].forEach(k => { wbsResumen[k] += r[k]; });
        } else wbsResumen.sinPar.push(...[cW ? null : 'CSII_CODIGO_WBS', cA ? null : 'CSII_ACTIVIDAD'].filter(Boolean).map(x => `${x} (no está en el archivo)`));
    }
    const elementosModelo = cfg.filtrar_subcontrata ? poblacion(csv, { modelo, filtrar: false }).length : filas.length;
    return { elementos: filas.length, elementosModelo, params, areas, pct: promedio(params.filter(x => x.evaluado).map(x => x.pct)), correlacion, correlacionResumen, protocolo, protocoloResumen, partidaCompleta, partidaCompletaResumen, wbs, wbsResumen };
}

/**
 * Correlación código–nombre de partida (solo alerta, no afecta el %): cada código
 * (normalizado: 1.2.3 = 01.02.03) debe tener siempre el mismo nombre. Agrega a `alertas`
 * los códigos con más de un nombre (el más repetido primero) y sus elementos.
 * Devuelve el conteo de elementos (con código y nombre): concordantes = su código tiene un
 * solo nombre; inconsistentes = su código aparece con 2 o más nombres distintos.
 */
function revisarCorrelacion(par, filas, alertas, norma = { clave: normCodigo, valor: normNombre }) {
    const grupos = new Map();   // código normalizado -> Map(nombre normalizado -> {n, texto})
    filas.forEach(f => {
        const cod = String(f[par.cod.idx] || '').trim(), nom = String(f[par.nom.idx] || '').trim();
        if (!cod || !nom || tipoEspecial(cod) || tipoEspecial(nom)) return;
        const kc = norma.clave(cod), kn = norma.valor(nom);
        if (!grupos.has(kc)) grupos.set(kc, new Map());
        const g = grupos.get(kc);
        if (!g.has(kn)) g.set(kn, { n: 0, texto: nom });
        g.get(kn).n++;
    });
    const r = { sufijo: par.cod.sufijo, total: 0, concordantes: 0, inconsistentes: 0, codigos: 0 };
    grupos.forEach((g, kc) => {
        const n = [...g.values()].reduce((s, x) => s + x.n, 0);
        r.total += n;
        if (g.size < 2) { r.concordantes += n; return; }
        r.inconsistentes += n; r.codigos++;
        const orden = [...g.values()].sort((a, b) => b.n - a.n);
        alertas.push({ sufijo: par.cod.sufijo, col: par.cod.col, codigo: kc, nombres: orden.map(x => ({ nombre: x.texto, n: x.n })) });
    });
    return r;
}

/**
 * Consistencia protocolo ↔ link de calidad (solo alerta). Comparación exacta (solo se quitan espacios de los extremos).
 * Sin valor = vacío, n/a o N/C. "No aplica" es un valor incorrecto: el elemento siempre es inconsistente.
 * Inconsistente: protocolo con valor y link sin valor, link con valor y protocolo sin valor, cualquier "No aplica",
 * y todos los elementos de un protocolo que aparece con 2 o más links distintos.
 * Fuera de la revisión: protocolo y link sin valor los dos. Agrega a `alertas` los protocolos con algún problema.
 */
function revisarProtocolo(par, filas, alertas) {
    const clase = (v) => { const t = tipoEspecial(v); return !v ? 'vacio' : (t === 'noaplica' ? 'noaplica' : (t ? 'vacio' : 'valor')); };
    const etiqueta = { vacio: null, noaplica: '(No aplica)' };
    const grupos = new Map();   // clave de protocolo -> { links: Map(link -> n), malos: Map(etiqueta -> n), malo: bool }
    filas.forEach(f => {
        const pr = String(f[par.cod.idx] || '').trim(), ln = String(f[par.nom.idx] || '').trim();
        const cp = clase(pr), cl = clase(ln);
        if (cp === 'vacio' && cl === 'vacio') return;
        const clave = cp === 'valor' ? pr : (cp === 'noaplica' ? '(No aplica)' : '(sin protocolo)');
        if (!grupos.has(clave)) grupos.set(clave, { links: new Map(), malos: new Map(), malo: cp !== 'valor' });
        const g = grupos.get(clave);
        if (cp === 'valor' && cl === 'valor') g.links.set(ln, (g.links.get(ln) || 0) + 1);
        else {
            const et = cl === 'valor' ? ln : (cl === 'noaplica' ? '(No aplica)' : '(sin link)');
            g.malos.set(et, (g.malos.get(et) || 0) + 1);
        }
    });
    const r = { sufijo: par.cod.sufijo, total: 0, concordantes: 0, inconsistentes: 0, codigos: 0 };
    grupos.forEach((g, clave) => {
        const conLink = [...g.links.values()].reduce((a, n) => a + n, 0);
        const malos = [...g.malos.values()].reduce((a, n) => a + n, 0);
        r.total += conLink + malos;
        const varios = g.links.size > 1;
        if (varios) r.inconsistentes += conLink; else r.concordantes += conLink;
        r.inconsistentes += malos;
        if (!varios && !malos) return;
        r.codigos++;
        const orden = [...g.links.entries()].sort((a, b) => b[1] - a[1]).map(([nombre, n]) => ({ nombre, n }));
        [...g.malos.entries()].sort((a, b) => b[1] - a[1]).forEach(([nombre, n]) => orden.push({ nombre, n, sin: true }));
        alertas.push({ sufijo: par.cod.sufijo, col: par.cod.col, codigo: clave, nombres: orden });
    });
    return r;
}

/**
 * Partida completa: columnas que acompañan a COD_PARTIDA_n (mismo sufijo).
 * siempre = se exigen con un código válido; protocolo = solo si PROTOCOLO_n tiene valor;
 * texto = las que deben decir n/a cuando el código es n/a (texto, fechas y NUMERO_VALORIZACION); COSTO debe estar vacío.
 */
export const PARTIDA_COMPLETA = {
    siempre: ['CSII_NOMBRE_PARTIDA', 'CSII_COSTO', 'CSII_PLANIFICADO_F.INICIO', 'CSII_PLANIFICADO_F.FIN'],
    protocolo: ['CSII_PROTOCOLO', 'CSII_EJECUTADO_F.INICIO', 'CSII_EJECUTADO_F.FIN', 'CSII_LIBERADO_FECHA', 'CSII_VALORIZADO_FECHA', 'CSII_NUMERO_VALORIZACION', 'CSII_LINK_CALIDAD'],
    texto: ['CSII_NOMBRE_PARTIDA', 'CSII_PROTOCOLO', 'CSII_LINK_CALIDAD', 'CSII_PLANIFICADO_F.INICIO', 'CSII_PLANIFICADO_F.FIN',
            'CSII_EJECUTADO_F.INICIO', 'CSII_EJECUTADO_F.FIN', 'CSII_LIBERADO_FECHA', 'CSII_VALORIZADO_FECHA', 'CSII_NUMERO_VALORIZACION']   // aceptan n/a en Revit
};
export const PARTIDA_GRUPOS = {
    conprot: 'Código con protocolo',
    sinprot: 'Código sin protocolo',
    otros: 'Código n/a o N/C',
    invalido: 'Código inválido (vacío o No aplica)'
};
const TEXTO_ESP = { na: 'n/a', nc: 'N/C', noaplica: 'No aplica' };
const corto = (base) => base.replace(/^CSII_/, '');
/**
 * Clasifica un elemento para la revisión "Partida completa".
 * cod = valor de COD_PARTIDA_n; val(base) = valor de la columna con el mismo sufijo, o null si no está en el archivo.
 * Devuelve { grupo: 'conprot'|'sinprot'|'otros'|'invalido', caso, faltas: ['COSTO: vacío', ...] }.
 */
export function clasificarPartida(cod, val, nombre = corto) {
    const c = String(cod == null ? '' : cod).trim(), t = tipoEspecial(c);
    const todas = [...PARTIDA_COMPLETA.siempre, ...PARTIDA_COMPLETA.protocolo];
    const faltas = [];
    if (!c) return { grupo: 'invalido', caso: '(vacío)', faltas: [`${nombre('CSII_COD_PARTIDA')}: vacío`] };
    if (t === 'noaplica') return { grupo: 'invalido', caso: '(No aplica)', faltas: [`${nombre('CSII_COD_PARTIDA')}: No aplica (nunca es válido)`] };
    if (t === 'na' || t === 'nc') {
        todas.forEach(base => {
            const v = val(base);
            if (v == null) return;
            const s = String(v).trim(), tv = tipoEspecial(s);
            const cero = base === 'CSII_COSTO' && /^0+([.,]0+)?$/.test(s);   // número sin llenar en Revit = 0
            if (t === 'nc') { if (tv !== 'nc' && !cero) faltas.push(`${nombre(base)}: debe ser N/C`); }
            else if (PARTIDA_COMPLETA.texto.includes(base)) { if (tv !== 'na' && tv !== 'nc') faltas.push(`${nombre(base)}: debe ser n/a`); }   // N/C = no definido en la categoría
            else if (s && tv !== 'nc' && !cero) faltas.push(`${nombre(base)}: debe estar vacío (tiene ${s.length > 20 ? s.slice(0, 20) + '…' : s})`);   // fecha/número: vacío o no definido (N/C)
        });
        return { grupo: 'otros', caso: t === 'na' ? '(n/a)' : '(N/C)', faltas };
    }
    const prot = val('CSII_PROTOCOLO');
    const conProt = prot != null && String(prot).trim() !== '';
    (conProt ? todas : PARTIDA_COMPLETA.siempre).forEach(base => {
        const v = val(base);
        if (v == null) return;
        const s = String(v).trim(), tv = tipoEspecial(s);
        if (tv) { faltas.push(`${nombre(base)}: ${tv === 'nc' ? 'N/C (no definido en la categoría)' : TEXTO_ESP[tv]}`); return; }
        const regla = PARAMS_GESTION.find(p => p.base === base)?.regla;
        const m = motivoFalla(regla, s, {});
        if (m) faltas.push(`${nombre(base)}: ${m}`);
    });
    return { grupo: conProt ? 'conprot' : 'sinprot', caso: null, faltas };
}

/**
 * Partida completa (solo alerta, no afecta el %), por sufijo hasta sufijosMax.
 * Agrega a `alertas` un registro por grupo + sufijo + código con elementos incompletos.
 */
function revisarPartidaCompleta(h, filas, sufijosMax, alertas) {
    const nuevo = () => ({ total: 0, concordantes: 0, inconsistentes: 0, faltas: {} });
    const res = { total: 0, concordantes: 0, inconsistentes: 0, codigos: 0, grupos: { conprot: nuevo(), sinprot: nuevo(), otros: nuevo(), invalido: nuevo() }, porSufijo: [], sinPar: [] };
    const bases = [...PARTIDA_COMPLETA.siempre, ...PARTIDA_COMPLETA.protocolo];
    columnasDe(h, 'CSII_COD_PARTIDA').filter(c => c.sufijo <= sufijosMax).forEach(c => {
        const cols = {};
        bases.forEach(base => {
            const x = columnasDe(h, base).find(y => y.sufijo === c.sufijo);
            if (x) cols[base] = x.idx;
            else res.sinPar.push(`${corto(base)}${c.sufijo ? ` (sufijo ${c.sufijo})` : ''} no está en el archivo`);
        });
        const suf = { sufijo: c.sufijo, colA: c.col, grupos: { conprot: nuevo(), sinprot: nuevo(), otros: nuevo(), invalido: nuevo() } };
        const mapa = new Map();
        filas.forEach(f => {
            const cod = f[c.idx];
            const k = clasificarPartida(cod, (base) => cols[base] == null ? null : String(f[cols[base]] ?? ''), (base) => base === 'CSII_COD_PARTIDA' ? c.col : (cols[base] == null ? corto(base) : h[cols[base]]));
            const ok = !k.faltas.length;
            [res, suf].forEach(o => {
                const g = o.grupos[k.grupo];
                g.total++; g[ok ? 'concordantes' : 'inconsistentes']++;
                k.faltas.forEach(x => { const p = x.split(':')[0]; g.faltas[p] = (g.faltas[p] || 0) + 1; });
            });
            res.total++; res[ok ? 'concordantes' : 'inconsistentes']++;
            const codigo = k.caso || normCodigo(cod);
            const clave = `${k.grupo}|${codigo}`;
            if (!mapa.has(clave)) mapa.set(clave, { grupo: k.grupo, codigo, ok: 0, malos: 0, nombres: new Map(), faltas: new Map() });
            const a = mapa.get(clave);
            if (ok) a.ok++; else { a.malos++; k.faltas.forEach(x => a.faltas.set(x, (a.faltas.get(x) || 0) + 1)); }
            const nom = cols['CSII_NOMBRE_PARTIDA'] == null ? '' : String(f[cols['CSII_NOMBRE_PARTIDA']] || '').trim();
            if (nom && !tipoEspecial(nom)) { const kn = normNombre(nom); if (!a.nombres.has(kn)) a.nombres.set(kn, { texto: nom, n: 0 }); a.nombres.get(kn).n++; }
        });
        mapa.forEach(a => {
            if (!a.malos) return;
            res.codigos++;
            const noms = [...a.nombres.values()].sort((x, y) => y.n - x.n);
            alertas.push({ grupo: a.grupo, sufijo: c.sufijo, col: c.col, codigo: a.codigo, nombre: noms[0]?.texto || '', otrosNombres: Math.max(0, noms.length - 1),
                total: a.ok + a.malos, ok: a.ok, malos: a.malos, faltas: [...a.faltas.entries()].sort((x, y) => y[1] - x[1]).map(([texto, n]) => ({ texto, n })) });
        });
        res.porSufijo.push(suf);
    });
    const orden = { conprot: 0, sinprot: 1, otros: 2, invalido: 3 };
    alertas.sort((x, y) => orden[x.grupo] - orden[y.grupo] || x.sufijo - y.sufijo || y.malos - x.malos);
    return res;
}

// ---------------------------------------------------------------------
// Evaluación de COBie / Uniclass
// ---------------------------------------------------------------------
export const grupoCobie = (col) => /^COBie\./i.test(col) ? 'COBIE' : (/^(Classification\.Uniclass\.|Assembly\.)/i.test(col) ? 'UNICLASS' : null);

export function evaluarCobie(csv, { modelo, subcontrata, plantilla, maxFallas = MAX_FALLAS }) {
    const cfg = plantillaCompleta(plantilla);
    const h = csv.headers;
    const filas = poblacion(csv, { modelo, subcontrata, filtrar: cfg.filtrar_subcontrata });
    const params = [];
    h.forEach((col, idx) => {
        const grupo = grupoCobie(col);
        if (!grupo) return;
        const r = { col, grupo, regla: 'cobie', evaluado: !cfg.desactivar.includes(col), motivoNoEval: '', cumple: 0, total: 0, nc: 0,
                    fuera: { na: 0, nc: 0, noaplica: 0 }, excl: 0, pct: null, fallas: [], nFallas: 0, trato: tratoDe(cfg, col, { grupo }) };
        if (!r.evaluado) r.motivoNoEval = 'desmarcado';
        else {
            filas.forEach(f => {
                const v = f[idx];
                let motivo;
                const esp = tipoEspecial(v);
                if (esp) {
                    const t = r.trato[esp];
                    if (t === 'fuera') { r.fuera[esp]++; r.excl++; if (esp === 'nc') r.nc++; return; }
                    motivo = t === 'cumple' ? null : `dice "${ESPECIALES.find(e => e.id === esp).texto}"`;
                } else motivo = motivoFalla('cobie', v, {});
                r.total++;
                if (!motivo) r.cumple++;
                else {
                    r.nFallas++;
                    if (r.fallas.length < maxFallas) r.fallas.push({ ...infoElemento(h, f), valor: String(v || ''), motivo });
                }
            });
            r.pct = r.total ? r.cumple / r.total : null;
        }
        params.push(r);
    });
    const ev = params.filter(p => p.evaluado);
    return {
        elementos: filas.length, elementosModelo: cfg.filtrar_subcontrata ? poblacion(csv, { modelo, filtrar: false }).length : filas.length, params,
        pctCobie: promedio(ev.filter(p => p.grupo === 'COBIE').map(p => p.pct)),
        pctUniclass: promedio(ev.filter(p => p.grupo === 'UNICLASS').map(p => p.pct))
    };
}

/**
 * Tabla "categorías vs parámetros no definidos": cuenta, por categoría de Revit, cuántos
 * elementos tienen N/C en cada parámetro (CSII_* en gestión; COBie/Uniclass en COBie).
 * Usa la misma población que la evaluación (modelo y, si está activo, filtro por subcontrata).
 * `detalle` (solo en vivo, no se guarda): elementos por celda, hasta `maxDetalle`.
 */
export function matrizNC(csv, tipo, { modelo, subcontrata, plantilla, soloCols = null, maxDetalle = 200 }) {
    const cfg = plantillaCompleta(plantilla);
    const h = csv.headers;
    const filas = poblacion(csv, { modelo, subcontrata, filtrar: cfg.filtrar_subcontrata });
    const iCat = h.findIndex(x => /^categor/i.test(x));
    const cols = h.map((col, idx) => ({ col, idx })).filter(({ col }) => (tipo === 'cobie' ? !!grupoCobie(col) : /^CSII_/i.test(col)) && (!soloCols || soloCols.has(col)));
    const categorias = {}, celdas = {}, detalle = {};
    filas.forEach(r => {
        const cat = String((iCat >= 0 ? r[iCat] : '') || '').trim() || '(sin categoría)';
        categorias[cat] = (categorias[cat] || 0) + 1;
        cols.forEach(({ col, idx }) => {
            if (tipoEspecial(r[idx]) !== 'nc') return;
            const c = celdas[cat] || (celdas[cat] = {});
            c[col] = (c[col] || 0) + 1;
            const k = cat + '\u0000' + col;
            const d = detalle[k] || (detalle[k] = []);
            if (d.length < maxDetalle) d.push(infoElemento(h, r));
        });
    });
    return { elementos: filas.length, categorias, celdas, detalle };
}

/** Celdas N/C sobre celdas evaluadas (para sugerir "Categorías no asignadas"). */
export function resumenNC(...evals) {
    let nc = 0, tot = 0;
    evals.filter(Boolean).forEach(e => e.params.filter(p => p.evaluado).forEach(p => { nc += p.nc; tot += (p.excl || 0) + p.total; }));
    return { nc, total: tot, sugerencia: tot ? 1 - nc / tot : null };
}

// ---------------------------------------------------------------------
// Totales (% parámetros, bloques y % ponderado total)
// ---------------------------------------------------------------------
/**
 * valores: { gestion, uniclass, cobie, ...ítems manuales } en fracción (0-1) o null.
 * pesos: auditoria_config.pesos
 */
export function calcularTotales(valores, pesos) {
    const w = (id) => Number(pesos?.[id]) || 0;
    const val = (id) => { const v = valores?.[id]; return v == null || v === '' || isNaN(v) ? null : Number(v); };
    const out = {};
    // % Parámetros: solo con los que existen (como SUMPRODUCT/ISNUMBER del Excel)
    const ids = ['gestion', 'uniclass', 'cobie'];
    const presentes = ids.filter(id => val(id) != null);
    const sw = presentes.reduce((a, id) => a + w(id), 0);
    out.pct_parametros = sw ? presentes.reduce((a, id) => a + val(id) * w(id), 0) / sw : null;
    BLOQUES.filter(b => b.id !== 'parametros').forEach(b => {
        const s = b.items.reduce((a, it) => a + w(it.id), 0);
        out[b.campo] = s ? b.items.reduce((a, it) => a + (val(it.id) || 0) * w(it.id), 0) / s : null;
    });
    const todos = BLOQUES.flatMap(b => b.items);
    const total = todos.reduce((a, it) => a + w(it.id), 0);
    out.pct_total = total ? todos.reduce((a, it) => a + (val(it.id) || 0) * w(it.id), 0) / total : null;
    return out;
}

/** Suma de pesos (debe ser 1). */
export const sumaPesos = (pesos) => BLOQUES.flatMap(b => b.items).reduce((a, it) => a + (Number(pesos?.[it.id]) || 0), 0);

// ---------------------------------------------------------------------
// Resultado listo para guardar
// ---------------------------------------------------------------------
export function armarResultado({ gest, cobie, manual, pesos }) {
    const valores = {
        gestion: gest ? gest.pct : null,
        cobie: cobie ? cobie.pctCobie : null,
        uniclass: cobie ? cobie.pctUniclass : null,
        ...(manual || {})
    };
    const tot = calcularTotales(valores, pesos);
    const parametros = {};
    (gest?.params || []).filter(p => p.evaluado).forEach(p => { parametros[p.col] = [redondear(p.pct), p.cumple, p.total, p.nc, p.area]; });
    const cobieP = {};
    (cobie?.params || []).filter(p => p.evaluado).forEach(p => { cobieP[p.col] = [redondear(p.pct), p.cumple, p.total, p.nc, p.grupo]; });
    const areas = {};
    Object.entries(gest?.areas || {}).forEach(([k, v]) => { if (v != null) areas[k] = redondear(v); });
    const manualLimpio = {};
    ITEMS_MANUALES.forEach(it => { const v = manual?.[it.id]; if (v != null && v !== '' && !isNaN(v)) manualLimpio[it.id] = Number(v); });
    return {
        elementos_gestion: gest ? gest.elementos : null,
        elementos_cobie: cobie ? cobie.elementos : null,
        pct_gestion: redondear(valores.gestion),
        pct_cobie: redondear(valores.cobie),
        pct_uniclass: redondear(valores.uniclass),
        pct_parametros: redondear(tot.pct_parametros),
        pct_presentaciones: redondear(tot.pct_presentaciones),
        pct_browser: redondear(tot.pct_browser),
        pct_qaqc: redondear(tot.pct_qaqc),
        pct_nomenclatura: redondear(tot.pct_nomenclatura),
        pct_total: redondear(tot.pct_total),
        areas, parametros, cobie: cobieP, manual: manualLimpio
    };
}

export const redondear = (x) => x == null || isNaN(x) ? null : Math.round(x * 1e6) / 1e6;

// ---------------------------------------------------------------------
// Dashboard: resultados vigentes y promedios ponderados
// ---------------------------------------------------------------------
export const claveResultado = (r) => `${r.modelo}||${r.subcontrata || ''}`;

/** Último resultado de cada modelo + subcontrata con semana ≤ S. */
export function vigentes(resultados, semana) {
    const m = new Map();
    resultados.forEach(r => {
        if (semana != null && r.semana > semana) return;
        const k = claveResultado(r);
        const prev = m.get(k);
        if (!prev || r.semana > prev.semana || (r.semana === prev.semana && String(r.auditado_en) > String(prev.auditado_en))) m.set(k, r);
    });
    return [...m.values()];
}

export const pesoElementos = (r) => Number(r.elementos_gestion) || Number(r.elementos_cobie) || 1;

/** Promedio ponderado por elementos de un campo (o de una función). */
export function promedioPonderado(lista, campo) {
    let s = 0, w = 0;
    lista.forEach(r => {
        const v = typeof campo === 'function' ? campo(r) : r[campo];
        if (v == null || v === '' || isNaN(v)) return;
        const p = pesoElementos(r);
        s += Number(v) * p; w += p;
    });
    return w ? s / w : null;
}
