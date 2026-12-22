// =====================================================================
// AUDITORÍA DE MODELOS (pestaña)
//   Vistas: Resumen por modelo · Estatus de gestión BIM · Llenado de parámetros
//           · Auditar (admin, coordinador, supervisor) · Configuración
// Datos: sql/024_auditoria_modelos.sql. Reglas: js/auditoria-reglas.js
// El CSV solo vive como borrador comprimido hasta validar; se guarda el resultado.
// =====================================================================
import { supabaseClient, state } from './db.js';
import { escapeHtml, toast, hoyLima, fmtDate } from './utils.js';
import { colorTema } from './tema.js';
import * as R from './auditoria-reglas.js';
import * as GLB from './auditoria-glb.js';

const VISTAS = [
    ['resumen', 'Resumen por modelo', 'fa-table-list'],
    ['estatus', 'Estatus de gestión BIM', 'fa-chart-line'],
    ['llenado', 'Llenado de parámetros', 'fa-bars-progress'],
    ['auditar', 'Auditar', 'fa-file-csv'],
    ['config', 'Configuración', 'fa-sliders']
];

let cache = { cargado: false };
let vista = 'resumen';
let filtro = { semana: null, comparar: null, especialidad: '', subcontrata: '', modelo: '' };
let aud = null;          // auditoría en curso
let ocupado = false;
let historialPrevio = null;   // vista previa del Excel "Resumen general"

const puedeAuditar = () => !!(state.isAdmin || state.isCoordinador || state.isSupervisor);
const esAdmin = () => !!(state.isAdmin || state.isCoordinador);
const pctTxt = (x, d = 1) => x == null || isNaN(x) ? '–' : (Number(x) * 100).toFixed(d) + ' %';
const sem = (n) => n == null ? '–' : 'S' + n;
const fmtHora = (ts) => ts ? new Date(ts).toLocaleString('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
const aviso = (html) => `<div class="card p-6 text-center text-sm text-slate-600">${html}</div>`;
const idSeguro = (s) => String(s).replace(/[^a-zA-Z0-9]/g, '_');

// ---------------------------------------------------------------------
// Datos
// ---------------------------------------------------------------------
async function cargar(forzar = false) {
    if (cache.cargado && !forzar) return;
    const { data: config, error } = await supabaseClient.from('auditoria_config').select('*').eq('id', 1).maybeSingle();
    if (error) { cache = { cargado: true, falta024: true }; return; }
    const resultados = [];
    for (let desde = 0; desde < 20000; desde += 1000) {
        const { data, error: e } = await supabaseClient.from('auditoria_resultados').select('*').order('id').range(desde, desde + 999);
        if (e) { toast('Error al leer resultados: ' + e.message); break; }
        resultados.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    const [{ data: modelos }, { data: plantillas }] = await Promise.all([
        supabaseClient.from('auditoria_modelos').select('*').order('codigo'),
        supabaseClient.from('auditoria_plantillas').select('*').order('nombre')
    ]);
    let borradores = [];
    if (puedeAuditar()) {
        const { data } = await supabaseClient.from('auditoria_borradores')
            .select('id, modelo, subcontrata, estado, creado_por, creado_en, actualizado_en').order('actualizado_en', { ascending: false });
        borradores = data || [];
    }
    resultados.forEach(r => { r.subcontrata = r.subcontrata || ''; });
    // Tabla N/C por categoría (script 025); si aún no existe, se ignora.
    const { data: nc, error: eNc } = await supabaseClient.from('auditoria_nc_categorias').select('*');
    cache = { cargado: true, config: config || { pesos: {}, listas: {} }, resultados, modelos: modelos || [], plantillas: plantillas || [], borradores, nc: nc || [], falta025: !!eNc };
    const semanas = [...new Set(resultados.map(r => r.semana))].sort((a, b) => b - a);
    if (filtro.semana == null || !semanas.includes(filtro.semana)) filtro.semana = semanas[0] ?? null;
}

const modeloInfo = (codigo) => cache.modelos?.find(m => m.codigo === codigo) || null;

// ---------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------
export async function renderAuditoria(container) {
    container.innerHTML = '<p class="text-xs text-slate-400 p-6 text-center"><i class="fa-solid fa-spinner fa-spin"></i> Cargando auditoría de modelos…</p>';
    await cargar();
    if (state.currentTab !== 'auditoria') return;
    if (pendienteVisor) {           // llegó desde el Visor 3D ("Llevar a auditoría")
        const p = pendienteVisor; pendienteVisor = null;
        vista = 'auditar';
        await iniciarDesdeGlb(p.datos, p.archivo);
        return;
    }
    dibujar();
}

// ---------------------------------------------------------------------
// Auditoría desde el modelo 3D (.glb de WebModelExport)
// ---------------------------------------------------------------------
let pendienteVisor = null;
/**
 * Lo llama el Visor 3D: datos = { extras, parametros, elementos:[{id, modelo, cat, fam, tipo, bic, params}] }.
 * Se arma antes de salir del visor (al salir se libera la memoria de los modelos).
 */
export function auditarDesdeVisor(datos, archivo) {
    pendienteVisor = { datos, archivo };
    window.switchTab('auditoria');
}

/** Archivos de auditoría (gestión y COBie) a partir de los elementos de un .glb. */
function archivosDesdeGlb(datos, archivo) {
    const nombre = String(archivo || 'modelo.glb');
    const t = GLB.tablasDesdeElementos(datos, nombre.replace(/\.glb$/i, ''));
    const info = GLB.datosExport(datos.extras, nombre);
    const fuente = { tipo: 'glb', ...info, elementos: t.elementos, excluidos: t.excluidos, modelosOrigen: t.modelosOrigen };
    const fecha = GLB.fechaLima(info.fechaExportacion);
    const out = [];
    [['gestion', t.gestion, 'gestión'], ['cobie', t.cobie, 'COBie']].forEach(([tipo, tabla, txt]) => {
        if (!tabla || !tabla.rows.length) return;
        const texto = GLB.csvTexto(tabla);
        out.push({ tipo, nombre: `${nombre} · ${txt}`, fecha, texto, csv: R.parseCSV(texto), fuente });
    });
    return out;
}

async function iniciarDesdeGlb(datos, archivo) {
    if (!puedeAuditar()) { toast('Solo administradores, coordinadores y supervisores pueden auditar.'); dibujar(); return; }
    ocupado = true;
    try {
        const archivos = archivosDesdeGlb(datos, archivo);
        if (!archivos.length) { toast(`${archivo}: el .glb no trae parámetros CSII_ ni COBie.`); return; }
        await cargar(true);
        aud = nuevaAuditoria();
        aud.archivos = archivos;
        prepararModelo();
        await guardarBorrador(true);
        recalcular();
        toast(`${archivo}: ${archivos[0].fuente.elementos.toLocaleString('es-PE')} elementos listos para auditar`);
    } catch (e) {
        console.error(e);
        toast('No se pudo leer el .glb: ' + (e?.message || e));
    } finally { ocupado = false; dibujar(); }
}

// Modelos del proyecto (nube del Visor 3D): se descargan con el mismo caché del navegador que usa el visor.
const NUBE_CACHE = 'visor-modelos-v1';
const urlCacheNube = (objeto) => `${location.origin}/__visor-modelos__/${objeto}`;
window.audVerNube = async (on) => {
    nube.abierta = on;
    if (on && !nube.lista) {
        nube.cargando = true; dibujar();
        const { data, error } = await supabaseClient.from('visor_modelos').select('id, nombre, archivo_glb, objeto, peso, fecha_export, version_addin, elementos').order('nombre');
        nube.cargando = false;
        nube.error = error ? `No se pudo leer Modelos del proyecto: ${error.message}` : '';
        nube.lista = data || [];
    }
    dibujar();
};
let nube = { abierta: false, lista: null, cargando: false, error: '', bajando: null };
window.audAuditarNube = async (id) => {
    const m = (nube.lista || []).find(x => x.id === id);
    if (!m || ocupado || nube.bajando) return;
    nube.bajando = id; dibujar();
    try {
        let buf = null;
        if ('caches' in window) {
            try { const r = await (await caches.open(NUBE_CACHE)).match(urlCacheNube(m.objeto)); if (r) buf = await r.arrayBuffer(); } catch { /* sin caché */ }
        }
        if (!buf) {
            const { data, error } = await supabaseClient.functions.invoke('visor-modelos', { body: { accion: 'descargar', ids: [id] } });
            if (error || data?.error) throw new Error(data?.error || error.message);
            const e = (data?.enlaces || []).find(x => x.id === id);
            if (!e) throw new Error('El modelo ya no existe. Actualiza la lista.');
            const r = await fetch(e.url);
            if (!r.ok) throw new Error(`R2 respondió ${r.status} al descargar.`);
            buf = await r.arrayBuffer();
            if ('caches' in window) {
                try { await (await caches.open(NUBE_CACHE)).put(urlCacheNube(m.objeto), new Response(buf.slice(0), { headers: { 'Content-Type': 'model/gltf-binary' } })); } catch { /* sin caché */ }
            }
        }
        const datos = GLB.elementosDeJson(GLB.leerJsonGlb(buf));
        buf = null;
        nube.bajando = null; nube.abierta = false;
        await iniciarDesdeGlb(datos, m.archivo_glb || m.nombre);
    } catch (e) {
        console.error(e);
        toast(`No se pudo abrir ${m.nombre}: ${e?.message || e}`);
    } finally { nube.bajando = null; dibujar(); }
};

function htmlNubeAuditar() {
    if (!nube.abierta) return '';
    if (nube.cargando) return '<p class="text-xs text-slate-500 mt-3"><i class="fa-solid fa-spinner fa-spin"></i> Cargando modelos…</p>';
    if (nube.error) return `<p class="text-xs text-red-600 mt-3">${escapeHtml(nube.error)}</p>`;
    if (!nube.lista?.length) return '<p class="text-xs text-slate-400 mt-3">No hay modelos en Modelos del proyecto. Súbelos desde el Visor 3D.</p>';
    const n = (x) => Number(x || 0).toLocaleString('es-PE');
    return `<div class="mt-3 border rounded max-h-72 overflow-y-auto"><table class="w-full text-xs">
        <thead class="sticky top-0 bg-white"><tr class="text-left text-slate-500"><th class="p-2">Modelo</th><th class="p-2">Exportado</th><th class="p-2 text-right">Elementos</th><th class="p-2 text-right">Peso</th><th class="p-2"></th></tr></thead>
        <tbody>${nube.lista.map(m => `<tr class="border-t"><td class="p-2 break-all">${escapeHtml(m.nombre)}</td><td class="p-2 whitespace-nowrap">${fmtHora(m.fecha_export)}</td>
            <td class="p-2 text-right">${n(m.elementos)}</td><td class="p-2 text-right whitespace-nowrap">${(Number(m.peso || 0) / 1048576).toFixed(1)} MB</td>
            <td class="p-2 text-right"><button onclick="window.audAuditarNube(${m.id})" ${nube.bajando ? 'disabled' : ''} class="px-2 py-1 bg-sky-600 text-white hover:bg-sky-700 rounded disabled:opacity-50">${nube.bajando === m.id ? '<i class="fa-solid fa-spinner fa-spin"></i> Descargando…' : 'Auditar'}</button></td></tr>`).join('')}</tbody></table></div>`;
}

/** Aviso de origen 3D: qué trae el .glb y si conviene volver a exportarlo. */
function htmlAvisoGlb() {
    const f = aud?.archivos.find(a => a.fuente)?.fuente;
    if (!f) return '';
    const n = (x) => Number(x || 0).toLocaleString('es-PE');
    const ult = ultimoResultado(aud.modelo, aud.subcontrata);
    const evaluados = aud.gest?.elementos ?? aud.cobie?.elementos ?? 0;
    const pocos = ult?.elementos_gestion && evaluados < ult.elementos_gestion * 0.9;
    const detalleBajo = f.nivelDetalle && !/^(fino|fine|alto|high)$/i.test(String(f.nivelDetalle).trim());
    const naranja = pocos || detalleBajo;
    const excl = Object.entries(f.excluidos || {}).map(([c, k]) => `${escapeHtml(c)} ${n(k)}`).join(', ');
    return `<div class="mt-2 p-2 rounded border text-[11px] ${naranja ? 'border-orange-300 bg-orange-50 text-orange-900' : 'border-sky-200 bg-sky-50 text-slate-700'}">
        <p><i class="fa-solid fa-cube mr-1"></i><b>Desde el modelo 3D</b> ${escapeHtml(f.archivo)}${f.modelosOrigen?.length === 1 && f.modelosOrigen[0] !== String(f.archivo || '').replace(/\.glb$/i, '') ? ` (Revit de origen: ${escapeHtml(f.modelosOrigen[0])})` : ''} · exportado ${fmtHora(f.fechaExportacion)}${f.versionAddin ? ` · add-in ${escapeHtml(f.versionAddin)}` : ''}${f.vista ? ` · vista <b>${escapeHtml(f.vista)}</b>` : ''}${f.nivelDetalle ? ` · detalle ${escapeHtml(f.nivelDetalle)}` : ''} · ${n(f.elementos)} elementos${excl ? ` (fuera por no ser de modelo: ${excl})` : ''}.</p>
        <p class="mt-0.5"><i class="fa-solid fa-${naranja ? 'triangle-exclamation' : 'circle-info'} mr-1"></i>El .glb solo trae lo visible en la vista exportada. Para auditar, <b>exporta desde una vista 3D con todo visible y nivel de detalle Fino</b>.
        ${detalleBajo ? ' Este .glb no se exportó en detalle Fino: pueden faltar armaduras y otros elementos.' : ''}
        ${pocos ? ` Se evalúan ${n(evaluados)} elementos y la última auditoría de este modelo y subcontrata (${sem(ult.semana)}) tuvo ${n(ult.elementos_gestion)}: revisa que la vista tenga todo visible.` : ''}</p>
    </div>`;
}


function contenedor() { return document.getElementById('view-container'); }

function dibujar() {
    const container = contenedor();
    if (!container || state.currentTab !== 'auditoria') return;
    Object.keys(state.charts).filter(k => k.startsWith('aud')).forEach(k => { state.charts[k]?.destroy(); delete state.charts[k]; });
    if (cache.falta024) { container.innerHTML = aviso('Falta ejecutar el script <b>sql/024_auditoria_modelos.sql</b> en Supabase (SQL Editor).'); return; }
    const vistas = VISTAS.filter(([id]) => id !== 'auditar' || puedeAuditar());
    const scrollY = window.scrollY;
    // Conserva el scroll propio de las tablas (p. ej. Revisar parámetros) al redibujar.
    const scrollsInternos = [...container.querySelectorAll('[data-scroll-key]')].map(el => ({ key: el.dataset.scrollKey, sig: el.dataset.scrollSig || '', top: el.scrollTop, left: el.scrollLeft }));
    container.innerHTML = `
        <div class="card p-4 mb-4">
            <div class="flex flex-wrap justify-between items-start gap-3">
                <div>
                    <h3 class="font-bold text-base text-slate-800"><i class="fa-solid fa-magnifying-glass-chart mr-1"></i> Auditoría de modelos</h3>
                    <p class="text-[11px] text-slate-500">Parámetros de gestión CSII, COBie y Uniclass desde los CSV de LinkParamExtract, más los controles manuales. Semana S1 = lunes 29/12/2025.</p>
                </div>
                ${puedeAuditar() ? `<button onclick="window.audIr('auditar')" class="text-xs px-3 py-1.5 bg-sky-600 text-white hover:bg-sky-700 rounded"><i class="fa-solid fa-upload"></i> Nueva auditoría</button>` : ''}
            </div>
            <div class="flex gap-1 mt-3 overflow-x-auto">
                ${vistas.map(([id, txt, ic]) => `<button onclick="window.audIr('${id}')" class="px-3 py-1.5 text-xs rounded-full whitespace-nowrap ${vista === id ? 'bg-sky-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"><i class="fa-solid ${ic} mr-1"></i>${txt}${id === 'auditar' && cache.borradores?.length ? ` <span class="ml-1 px-1.5 rounded-full bg-amber-400 text-slate-900">${cache.borradores.length}</span>` : ''}</button>`).join('')}
            </div>
            ${['resumen', 'estatus', 'llenado'].includes(vista) ? htmlFiltros() : ''}
        </div>
        <div id="aud-vista"></div>`;
    const v = document.getElementById('aud-vista');
    if (vista === 'auditar') v.innerHTML = htmlAuditar();
    else if (vista === 'config') v.innerHTML = htmlConfig();
    else if (!cache.resultados.length) v.innerHTML = aviso('Aún no hay resultados. ' + (puedeAuditar() ? 'Sube un CSV en <b>Auditar CSV</b>' + (esAdmin() ? ' o importa tu historial en <b>Configuración</b>.' : '.') : 'Un auditor debe subir el primer CSV.'));
    else if (vista === 'resumen') v.innerHTML = htmlResumen();
    else if (vista === 'estatus') { v.innerHTML = htmlEstatus(); graficasEstatus(); }
    else if (vista === 'llenado') v.innerHTML = htmlLlenado();
    scrollsInternos.forEach(sv => {
        const el = container.querySelector(`[data-scroll-key="${sv.key}"]`);
        if (el && (el.dataset.scrollSig || '') === sv.sig) { el.scrollTop = sv.top; el.scrollLeft = sv.left; }
    });
    window.scrollTo(0, scrollY);
}

window.audIr = (v) => { vista = v; dibujar(); window.scrollTo(0, 0); };

// ---------------------------------------------------------------------
// Filtros del dashboard
// ---------------------------------------------------------------------
function resultadosFiltrados() {
    return cache.resultados.filter(r =>
        (!filtro.especialidad || (r.especialidad || 'Sin especialidad') === filtro.especialidad) &&
        (!filtro.subcontrata || (r.subcontrata || 'Sin subcontrata') === filtro.subcontrata) &&
        (!filtro.modelo || r.modelo === filtro.modelo));
}

function opciones(valores, actual, todos) {
    return `<option value="">${todos}</option>` + valores.map(v => `<option value="${escapeHtml(v)}" ${v === actual ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('');
}

function htmlFiltros() {
    const rs = cache.resultados;
    const semanas = [...new Set(rs.map(r => r.semana))].sort((a, b) => b - a);
    const uniq = (f) => [...new Set(rs.map(f))].sort((a, b) => String(a).localeCompare(String(b), 'es'));
    const base = rs.filter(r => (!filtro.especialidad || (r.especialidad || 'Sin especialidad') === filtro.especialidad) && (!filtro.subcontrata || (r.subcontrata || 'Sin subcontrata') === filtro.subcontrata));
    const modelos = [...new Set(base.map(r => r.modelo))].sort();
    return `
        <div class="flex flex-wrap gap-2 mt-3 text-xs items-end">
            <label class="flex flex-col">Semana (estado a esa fecha)
                <select onchange="window.audFiltro('semana', this.value)" class="border rounded px-2 py-1">${semanas.map(s => `<option value="${s}" ${s === filtro.semana ? 'selected' : ''}>${sem(s)}</option>`).join('')}</select></label>
            ${vista === 'resumen' ? `<label class="flex flex-col">Comparar con
                <select onchange="window.audFiltro('comparar', this.value)" class="border rounded px-2 py-1"><option value="">(semana anterior con datos)</option>${semanas.map(s => `<option value="${s}" ${s === filtro.comparar ? 'selected' : ''}>${sem(s)}</option>`).join('')}</select></label>` : ''}
            <label class="flex flex-col">Especialidad
                <select onchange="window.audFiltro('especialidad', this.value)" class="border rounded px-2 py-1">${opciones(uniq(r => r.especialidad || 'Sin especialidad'), filtro.especialidad, 'Todas')}</select></label>
            <label class="flex flex-col">Subcontrata
                <select onchange="window.audFiltro('subcontrata', this.value)" class="border rounded px-2 py-1">${opciones(uniq(r => r.subcontrata || 'Sin subcontrata'), filtro.subcontrata, 'Todas')}</select></label>
            <label class="flex flex-col">Modelo
                <select onchange="window.audFiltro('modelo', this.value)" class="border rounded px-2 py-1 max-w-[320px]">${opciones(modelos, filtro.modelo, 'Todos')}</select></label>
            ${(filtro.especialidad || filtro.subcontrata || filtro.modelo) ? `<button onclick="window.audLimpiarFiltros()" class="px-2 py-1 border rounded hover:bg-slate-50">Limpiar</button>` : ''}
        </div>`;
}

window.audFiltro = (k, v) => {
    filtro[k] = (k === 'semana' || k === 'comparar') ? (v === '' ? null : parseInt(v, 10)) : v;
    if (k !== 'modelo' && k !== 'semana' && k !== 'comparar' && filtro.modelo && !resultadosFiltrados().length) filtro.modelo = '';
    dibujar();
};
window.audLimpiarFiltros = () => { filtro.especialidad = ''; filtro.subcontrata = ''; filtro.modelo = ''; dibujar(); };

// ---------------------------------------------------------------------
// Vista: Resumen por modelo
// ---------------------------------------------------------------------
const TARJETAS = [
    ['pct_parametros', 'Parámetros'], ['pct_presentaciones', 'Presentaciones IFC - COBie - RFC'], ['pct_browser', 'Project Browser'],
    ['pct_qaqc', 'QA/QC'], ['pct_nomenclatura', 'Nomenclaturas'], ['pct_total', 'TOTAL']
];

function tarjetasSemana(lista, titulo) {
    return `
        <div class="flex-1 min-w-[300px]">
            <h4 class="text-center font-bold text-sm text-slate-800 mb-2">${titulo}</h4>
            <div class="grid grid-cols-3 gap-2">
                ${TARJETAS.map(([c, t]) => `
                    <div class="rounded-lg border p-2 text-center ${c === 'pct_total' ? 'bg-slate-800 text-white' : 'border-slate-300'}">
                        <div class="text-lg font-bold">${pctTxt(R.promedioPonderado(lista, c), 2)}</div>
                        <div class="text-[10px] ${c === 'pct_total' ? 'text-slate-200' : 'text-slate-500'}">${t}</div>
                    </div>`).join('')}
            </div>
        </div>`;
}

function htmlResumen() {
    const filtrados = resultadosFiltrados();
    const S = filtro.semana;
    const actual = R.vigentes(filtrados, S);
    const semanasConDatos = [...new Set(filtrados.map(r => r.semana))].filter(s => s < S).sort((a, b) => b - a);
    const comp = filtro.comparar ?? semanasConDatos[0] ?? null;
    const anterior = comp != null ? R.vigentes(filtrados, comp) : [];
    const filas = actual.slice().sort((a, b) => b.semana - a.semana || String(a.subcontrata).localeCompare(String(b.subcontrata), 'es') || a.modelo.localeCompare(b.modelo));
    return `
        <div class="card p-4 mb-4">
            <p class="text-[11px] text-slate-500 mb-3">Cada modelo y subcontrata con su <b>última auditoría</b> hasta la semana elegida. Los promedios se ponderan por número de elementos del modelo.</p>
            <div class="flex flex-wrap gap-6">
                ${comp != null ? tarjetasSemana(anterior, 'SEMANA ' + comp) : ''}
                ${tarjetasSemana(actual, 'SEMANA ' + S)}
            </div>
        </div>
        <div class="card p-0 overflow-x-auto">
            <table class="w-full text-xs">
                <thead><tr class="text-left">
                    <th class="p-2">Semana</th><th class="p-2">Subcontrata</th><th class="p-2">Código modelo</th><th class="p-2">Especialidad</th><th class="p-2">Descripción</th>
                    <th class="p-2 text-right">% Parámetros</th><th class="p-2 text-right">% Presentaciones</th><th class="p-2 text-right">% Project Browser</th>
                    <th class="p-2 text-right">% QA/QC</th><th class="p-2 text-right">% Nomenclatura</th><th class="p-2 text-right">% Total</th><th class="p-2"></th>
                </tr></thead>
                <tbody>
                    ${filas.map(r => `
                        <tr class="border-t hover:bg-slate-50">
                            <td class="p-2">${sem(r.semana)}</td>
                            <td class="p-2">${escapeHtml(r.subcontrata || '–')}</td>
                            <td class="p-2 whitespace-nowrap"><a href="#" class="text-sky-700 hover:underline" onclick="event.preventDefault(); window.audVerModelo('${escapeHtml(r.modelo)}', '${escapeHtml(r.subcontrata)}')">${escapeHtml(r.modelo)}</a></td>
                            <td class="p-2">${escapeHtml(r.especialidad || '–')}</td>
                            <td class="p-2 max-w-[360px] truncate" title="${escapeHtml(r.descripcion || '')}">${escapeHtml(r.descripcion || '')}</td>
                            <td class="p-2 text-right">${pctTxt(r.pct_parametros, 2)}</td>
                            <td class="p-2 text-right">${pctTxt(r.pct_presentaciones, 2)}</td>
                            <td class="p-2 text-right">${pctTxt(r.pct_browser, 2)}</td>
                            <td class="p-2 text-right">${pctTxt(r.pct_qaqc, 2)}</td>
                            <td class="p-2 text-right">${pctTxt(r.pct_nomenclatura, 2)}</td>
                            <td class="p-2 text-right font-bold">${pctTxt(r.pct_total, 2)}</td>
                            <td class="p-2 whitespace-nowrap text-right">
                                ${r.origen === 'historial' ? '<span class="text-[10px] text-slate-400" title="Importado del Excel Resumen general">Excel</span>' : ''}
                                <button title="Parámetros no definidos por categoría (N/C), última revisión" onclick="window.audVerNC('${encodeURIComponent(r.modelo)}','${encodeURIComponent(r.subcontrata || '')}')" class="ml-1 ${(cache.nc || []).some(x => x.modelo === r.modelo && (x.subcontrata || '') === (r.subcontrata || '')) ? 'text-orange-600 hover:text-orange-800' : 'text-slate-300 hover:text-slate-500'}"><i class="fa-solid fa-table-cells"></i></button>
                                ${puedeAuditar() && editandoRes !== r.id ? `<button title="Editar valores manuales" onclick="window.audEditarResultado(${r.id})" class="ml-1 text-slate-600 hover:text-sky-700"><i class="fa-solid fa-pen"></i></button>` : ''}
                                ${esAdmin() ? `<button title="Eliminar este resultado" onclick="window.audEliminarResultado(${r.id})" class="ml-1 text-red-600 hover:text-red-800"><i class="fa-solid fa-trash-can"></i></button>` : ''}
                            </td>
                        </tr>${editandoRes === r.id ? htmlEditarResultado(r) : ''}${ncAbierta === `${r.modelo}||${r.subcontrata || ''}` ? htmlNCGuardada(r) : ''}`).join('')}
                </tbody>
            </table>
        </div>`;
}

window.audVerModelo = (modelo, sub) => { filtro.modelo = modelo; filtro.subcontrata = sub || 'Sin subcontrata'; if (!sub) filtro.subcontrata = ''; vista = 'estatus'; dibujar(); };

// ---- Editar el bloque manual de un resultado guardado ----
let editandoRes = null;
window.audEditarResultado = (id) => { editandoRes = id; dibujar(); };
const BLOQUES_MAN = () => R.BLOQUES.filter(b => b.id !== 'parametros');
// Sin detalle por ítem (historial del Excel): se edita el % de cada bloque.
const resPorBloque = (r) => r.origen === 'historial' && !Object.keys(R.manualDefinido(r.manual)).length;

function htmlEditarResultado(r) {
    const porBloque = resPorBloque(r);
    const pc = (v) => v == null || isNaN(v) ? '' : +(Number(v) * 100).toFixed(2);
    const inp = (attr, v) => `<input ${attr} type="number" min="0" max="100" step="0.1" value="${pc(v)}" class="w-20 border rounded px-1 py-0.5 text-right">`;
    const bloques = BLOQUES_MAN().map(b => porBloque
        ? `<label class="flex items-center justify-between gap-2 mb-1"><span class="font-semibold text-slate-700">${escapeHtml(b.nombre)}</span>${inp(`data-rb="${b.campo}"`, r[b.campo])}</label>`
        : `<div><h5 class="font-semibold text-slate-700 mb-1">${escapeHtml(b.nombre)} <span class="text-slate-400 font-normal">${pctTxt(r[b.campo])}</span></h5>
            ${b.items.map(it => `<label class="flex items-center justify-between gap-2 mb-1"><span class="text-slate-600">${escapeHtml(it.nombre)}${it.binario ? ' <span class="text-slate-400">(0 o 100)</span>' : ''} ${chipAddin(r.config?.addin?.items?.[it.id])}</span>${inp(`data-ri="${it.id}"`, r.manual?.[it.id])}</label>`).join('')}</div>`).join('');
    return `<tr class="bg-amber-50"><td colspan="12" class="p-3">
        <p class="font-semibold text-slate-800 mb-1"><i class="fa-solid fa-pen mr-1"></i>Valores manuales · ${escapeHtml(r.modelo)} · ${escapeHtml(r.subcontrata || 'sin subcontrata')} · ${sem(r.semana)}</p>
        <p class="text-[10px] text-slate-500 mb-2">En % (0 a 100). ${porBloque ? 'Resultado importado del Excel: solo tiene el % de cada bloque, se edita por bloque.' : 'Vacío = sin valor.'} Al guardar se recalculan los % de bloque y el total con los pesos vigentes; los % de parámetros (CSV) no cambian.</p>
        <div class="grid ${porBloque ? 'md:grid-cols-2 max-w-2xl' : 'md:grid-cols-2 lg:grid-cols-4'} gap-4">${bloques}</div>
        <div class="grid md:grid-cols-2 gap-4 mt-3">
            <label class="flex items-center justify-between gap-2">% valorizado acumulado ${inp('data-rv', r.pct_valorizado_acum)}</label>
            <label class="block">Observaciones<textarea data-ro rows="2" class="w-full border rounded px-2 py-1">${escapeHtml(r.observaciones || '')}</textarea></label>
        </div>
        <div class="flex gap-2 mt-2"><button onclick="window.audGuardarResultado(${r.id})" class="px-4 py-1.5 bg-sky-600 text-white hover:bg-sky-700 rounded font-semibold"><i class="fa-solid fa-floppy-disk mr-1"></i>Guardar</button>
            <button onclick="window.audEditarResultado(null)" class="px-3 py-1.5 border rounded hover:bg-slate-50">Cancelar</button></div>
    </td></tr>`;
}

window.audGuardarResultado = async (id) => {
    const r = cache.resultados.find(x => x.id === id);
    if (!r) return;
    let malo = false;
    const leer = (el) => { if (el.value === '') return null; const n = Number(el.value); if (isNaN(n) || n < 0 || n > 100) { malo = true; return null; } return n / 100; };
    const pesos = cache.config?.pesos || {};
    const w = (ids) => ids.reduce((a, id) => a + (Number(pesos[id]) || 0), 0);
    const wTotal = w(R.BLOQUES.flatMap(b => b.items).map(it => it.id));
    const cambios = {};
    if (resPorBloque(r)) {
        // Historial: se edita el % de cada bloque y el total se ajusta por la diferencia (respeta el cálculo del Excel).
        let total = Number(r.pct_total) || 0;
        document.querySelectorAll('[data-rb]').forEach(el => {
            const campo = el.dataset.rb, nuevo = leer(el);
            const b = BLOQUES_MAN().find(x => x.campo === campo);
            const wb = w(b.items.map(it => it.id));
            if (wTotal) total += ((nuevo || 0) - (Number(r[campo]) || 0)) * wb / wTotal;
            cambios[campo] = R.redondear(nuevo);
        });
        cambios.pct_total = R.redondear(Math.max(0, Math.min(1, total)));
    } else {
        const manual = {};
        document.querySelectorAll('[data-ri]').forEach(el => { const v = leer(el); if (v != null) manual[el.dataset.ri] = v; });
        const tot = R.calcularTotales({ gestion: r.pct_gestion, cobie: r.pct_cobie, uniclass: r.pct_uniclass, ...manual }, pesos);
        BLOQUES_MAN().forEach(b => { cambios[b.campo] = R.redondear(tot[b.campo]); });
        cambios.pct_parametros = R.redondear(tot.pct_parametros);
        cambios.pct_total = R.redondear(tot.pct_total);
        cambios.manual = manual;
        // Ítems que vinieron del add-in y se cambiaron a mano → "editado".
        const items = r.config?.addin?.items;
        if (items) {
            const nuevos = { ...items };
            let toca = false;
            Object.entries(items).forEach(([id, m]) => {
                if (m.origen === 'addin' && R.redondear(manual[id] ?? null) !== R.redondear(r.manual?.[id] ?? null)) { nuevos[id] = { ...m, origen: 'editado' }; toca = true; }
            });
            if (toca) cambios.config = { ...r.config, addin: { ...r.config.addin, items: nuevos } };
        }
    }
    const elV = document.querySelector('[data-rv]');
    if (elV) cambios.pct_valorizado_acum = R.redondear(leer(elV));
    cambios.observaciones = document.querySelector('[data-ro]')?.value.trim() || null;
    if (malo) { toast('Los valores deben estar entre 0 y 100.'); return; }
    const { error } = await supabaseClient.from('auditoria_resultados').update(cambios).eq('id', id);
    if (error) { toast('No se pudo guardar: ' + error.message); return; }
    Object.assign(r, cambios);
    editandoRes = null;
    toast('Valores manuales actualizados');
    dibujar();
};

window.audEliminarResultado = async (id) => {
    const r = cache.resultados.find(x => x.id === id);
    if (!r || !confirm(`¿Eliminar el resultado de ${r.modelo} (${r.subcontrata || 'sin subcontrata'}) de la semana S${r.semana}? No se puede deshacer.`)) return;
    const { error } = await supabaseClient.from('auditoria_resultados').delete().eq('id', id);
    if (error) { toast('No se pudo eliminar: ' + error.message); return; }
    toast('Resultado eliminado');
    await cargar(true); dibujar();
};

// ---------------------------------------------------------------------
// Vista: Estatus de gestión BIM
// ---------------------------------------------------------------------
function barrasHtml(items) {
    return items.map(([nombre, v, extra]) => `
        <div class="flex items-center gap-2 text-[11px] mb-1">
            <span class="w-48 shrink-0 truncate text-slate-700" title="${escapeHtml(nombre)}">${escapeHtml(nombre)}</span>
            <span class="flex-1 h-3 rounded bg-slate-100 overflow-hidden"><span class="block h-3 rounded" style="width:${v == null ? 0 : Math.min(100, Math.max(0, v * 100)).toFixed(1)}%;background:${colorTema('--chart-bar-1', '#0284c7')}"></span></span>
            <span class="w-14 text-right font-semibold">${pctTxt(v)}</span>
            ${extra ? `<span class="w-24 text-right text-slate-400">${extra}</span>` : ''}
        </div>`).join('');
}

function htmlEstatus() {
    const filtrados = resultadosFiltrados();
    const S = filtro.semana;
    const actual = R.vigentes(filtrados, S);
    const titulo = filtro.modelo ? escapeHtml(filtro.modelo) : (filtro.subcontrata ? escapeHtml(filtro.subcontrata) : 'Todos los modelos');
    const media = (campo) => R.promedioPonderado(actual, campo);
    const mediaManual = (id) => R.promedioPonderado(actual, r => r.manual?.[id]);
    const bloque = (b) => `
        <div class="card p-3">
            <h4 class="font-bold text-xs text-slate-800 mb-2 uppercase">${escapeHtml(b.nombre)}</h4>
            ${barrasHtml(b.items.map(it => [it.nombre, mediaManual(it.id)]))}
        </div>`;
    const bl = (id) => R.BLOQUES.find(b => b.id === id);
    return `
        <div class="card p-4 mb-4">
            <div class="flex flex-wrap justify-between gap-2 mb-3">
                <h4 class="font-bold text-sm text-slate-800">Estatus de gestión BIM · ${titulo} · ${sem(S)}</h4>
                <span class="text-[11px] text-slate-500">${actual.length} modelo(s) · ${actual.reduce((a, r) => a + R.pesoElementos(r), 0).toLocaleString('es-PE')} elementos</span>
            </div>
            <div class="grid grid-cols-2 md:grid-cols-6 gap-2">
                ${[['pct_presentaciones', '% Presentaciones'], ['pct_parametros', '% de parámetros'], ['pct_qaqc', '% QA/QC'], ['pct_browser', '% Project Browser'], ['pct_nomenclatura', '% Nomenclatura'], ['pct_total', '% Ponderado']].map(([c, t]) => `
                    <div class="rounded-lg border p-2 text-center ${c === 'pct_total' ? 'bg-slate-800 text-white' : 'border-slate-300'}">
                        <div class="text-lg font-bold">${pctTxt(media(c), 2)}</div><div class="text-[10px] ${c === 'pct_total' ? 'text-slate-200' : 'text-slate-500'}">${t}</div>
                    </div>`).join('')}
            </div>
        </div>
        <div class="grid md:grid-cols-2 gap-4 mb-4">
            <div class="card p-3"><h4 class="font-bold text-xs text-slate-800 mb-2 uppercase">Avance acumulado semanal general</h4><div class="h-64"><canvas id="aud-linea"></canvas></div></div>
            <div class="card p-3"><h4 class="font-bold text-xs text-slate-800 mb-2 uppercase">Resumen de avance de parámetros</h4><div class="h-64"><canvas id="aud-barras"></canvas></div></div>
        </div>
        <div class="grid md:grid-cols-2 lg:grid-cols-4 gap-4">
            ${bloque(bl('qaqc'))}${bloque(bl('browser'))}${bloque(bl('presentaciones'))}${bloque(bl('nomenclatura'))}
        </div>`;
}

function serieSemanal() {
    const filtrados = resultadosFiltrados();
    const semanas = [...new Set(filtrados.map(r => r.semana))].filter(s => s <= filtro.semana).sort((a, b) => a - b);
    return semanas.map(s => {
        const l = R.vigentes(filtrados, s);
        return {
            s, total: R.promedioPonderado(l, 'pct_total'), parametros: R.promedioPonderado(l, 'pct_parametros'),
            gestion: R.promedioPonderado(l, 'pct_gestion'), uniclass: R.promedioPonderado(l, 'pct_uniclass'), cobie: R.promedioPonderado(l, 'pct_cobie'),
            valorizado: R.promedioPonderado(l.filter(r => r.semana === s), 'pct_valorizado_acum')
        };
    });
}

function graficasEstatus() {
    if (!window.Chart) return;
    const serie = serieSemanal();
    const labels = serie.map(x => sem(x.s));
    const p = (x) => x == null ? null : Math.round(x * 10000) / 100;
    const struct = colorTema('--chart-line', '#0F1D30');
    const etiquetasPct = { callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y == null ? '–' : c.parsed.y.toFixed(2) + ' %'}` } };
    const el1 = document.getElementById('aud-linea');
    if (el1) state.charts.audlinea = new Chart(el1, {
        type: 'line',
        data: { labels, datasets: [
            { label: '% ponderado por modelo', data: serie.map(x => p(x.total)), borderColor: struct, backgroundColor: struct, tension: 0.2, spanGaps: true },
            { label: '% valorizado acumulado', data: serie.map(x => p(x.valorizado)), borderColor: '#dc2626', backgroundColor: '#dc2626', showLine: false, pointRadius: 6 }
        ] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } }, tooltip: etiquetasPct },
                   scales: { y: { min: 0, max: 100, ticks: { callback: v => v + ' %' } } } }
    });
    const el2 = document.getElementById('aud-barras');
    if (el2) state.charts.audbarras = new Chart(el2, {
        data: { labels, datasets: [
            { type: 'line', label: '% de avance de parámetros', data: serie.map(x => p(x.parametros)), borderColor: '#15803D', backgroundColor: '#15803D', tension: 0.2, spanGaps: true, order: 0 },
            { type: 'bar', label: '% avance parámetros CSII', data: serie.map(x => p(x.gestion)), backgroundColor: struct, stack: 'a', order: 1 },
            { type: 'bar', label: '% avance Uniclass', data: serie.map(x => p(x.uniclass)), backgroundColor: '#F6D79B', stack: 'a', order: 1 },
            { type: 'bar', label: '% avance COBie', data: serie.map(x => p(x.cobie)), backgroundColor: '#C9D8C5', stack: 'a', order: 1 }
        ] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } }, tooltip: etiquetasPct },
                   scales: { x: { stacked: true }, y: { stacked: true, min: 0, ticks: { callback: v => v + ' %' } } } }
    });
}

// ---------------------------------------------------------------------
// Vista: Llenado de parámetros
// ---------------------------------------------------------------------
function ordenParametro(nombre) {
    const i = R.PARAMS_GESTION.findIndex(p => nombre === p.base || nombre.startsWith(p.base + '_') || nombre.startsWith(p.base + ' '));
    const suf = parseInt((nombre.match(/[_ ](\d{1,2})$/) || [])[1] || '0', 10);
    return (i < 0 ? 999 : i) * 100 + suf;
}

function agregarParametros(lista, campo) {
    const acc = new Map();
    lista.forEach(r => {
        Object.entries(r[campo] || {}).forEach(([k, arr]) => {
            const v = Array.isArray(arr) ? arr[0] : arr;
            if (v == null || isNaN(v)) return;
            const w = R.pesoElementos(r);
            const a = acc.get(k) || { s: 0, w: 0, grupo: Array.isArray(arr) ? arr[4] : null, nc: 0 };
            a.s += Number(v) * w; a.w += w; a.nc += Array.isArray(arr) ? (Number(arr[3]) || 0) : 0;
            if (!a.grupo && Array.isArray(arr)) a.grupo = arr[4];
            acc.set(k, a);
        });
    });
    return [...acc.entries()].map(([k, a]) => ({ nombre: k, pct: a.w ? a.s / a.w : null, grupo: a.grupo, nc: a.nc }));
}

function areaDeParametro(nombre, grupo) {
    if (grupo && R.AREAS.includes(grupo)) return grupo;
    const p = R.PARAMS_GESTION.find(x => nombre === x.base || nombre.startsWith(x.base + '_') || nombre.startsWith(x.base + ' '));
    return p ? p.area : 'BIM';
}

function htmlLlenado() {
    const actual = R.vigentes(resultadosFiltrados(), filtro.semana);
    const params = agregarParametros(actual, 'parametros');
    const cobie = agregarParametros(actual, 'cobie');
    const titulo = filtro.modelo ? escapeHtml(filtro.modelo) : (filtro.subcontrata ? escapeHtml(filtro.subcontrata) : 'Todos los modelos');
    const tarjetasArea = R.AREAS.map(a => [a, R.promedioPonderado(actual, r => r.areas?.[a])]);
    const tarjeta = (t, v, oscuro) => `<div class="rounded-lg border p-2 text-center ${oscuro ? 'bg-slate-800 text-white' : 'border-slate-300'}"><div class="text-lg font-bold">${pctTxt(v, 2)}</div><div class="text-[10px] ${oscuro ? 'text-slate-200' : 'text-slate-500'}">${t}</div></div>`;
    const bloqueArea = (a) => {
        const ps = params.filter(p => areaDeParametro(p.nombre, p.grupo) === a).sort((x, y) => ordenParametro(x.nombre) - ordenParametro(y.nombre));
        if (!ps.length) return '';
        return `<div class="card p-3"><h4 class="font-bold text-xs text-slate-800 mb-2 uppercase">Parámetros de gestión · ${R.NOMBRE_AREA[a]}</h4>${barrasHtml(ps.map(p => [p.nombre, p.pct, p.nc ? `N/C: ${p.nc}` : '']))}</div>`;
    };
    const grupoC = (g, t) => {
        const ps = cobie.filter(p => (p.grupo || R.grupoCobie(p.nombre)) === g);
        if (!ps.length) return '';
        return `<div class="card p-3"><h4 class="font-bold text-xs text-slate-800 mb-2 uppercase">${t}</h4>${barrasHtml(ps.map(p => [p.nombre.replace(/^COBie\.|^Classification\.Uniclass\./, ''), p.pct, p.nc ? `N/C: ${p.nc}` : '']))}</div>`;
    };
    if (!params.length && !cobie.length) return aviso('Los resultados elegidos no tienen detalle por parámetro.');
    return `
        <div class="card p-4 mb-4">
            <h4 class="font-bold text-sm text-slate-800 mb-3">Estatus de llenado de parámetros · ${titulo} · ${sem(filtro.semana)}</h4>
            <div class="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-2">
                ${tarjetasArea.map(([a, v]) => tarjeta('% P. ' + R.NOMBRE_AREA[a], v)).join('')}
                ${tarjeta('% COBie', R.promedioPonderado(actual, 'pct_cobie'))}
                ${tarjeta('% Uniclass', R.promedioPonderado(actual, 'pct_uniclass'))}
                ${tarjeta('% Avance parcial', R.promedioPonderado(actual, 'pct_gestion'), true)}
            </div>
            <p class="text-[10px] text-slate-500 mt-2">N/C = elementos cuya categoría no tiene el parámetro (no cuentan en el %).</p>
        </div>
        <div class="grid md:grid-cols-2 gap-4">
            ${R.AREAS.map(bloqueArea).join('')}
            ${grupoC('COBIE', 'COBie (Type y Component)')}
            ${grupoC('UNICLASS', 'Uniclass 2015 y Assembly')}
        </div>`;
}

// ---------------------------------------------------------------------
// Compresión de borradores (gzip + base64)
// ---------------------------------------------------------------------
async function comprimir(texto) {
    if (!window.CompressionStream) return { b64: btoa(unescape(encodeURIComponent(texto))), gz: false };
    const stream = new Blob([texto]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { b64: btoa(bin), gz: true };
}

async function descomprimir(a) {
    const bin = atob(a.b64);
    if (!a.gz) return decodeURIComponent(escape(bin));
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
}

// ---------------------------------------------------------------------
// Vista: Auditar
// ---------------------------------------------------------------------
function htmlAuditar() {
    if (!puedeAuditar()) return aviso('Solo administradores, coordinadores y supervisores pueden auditar.');
    if (!aud) return htmlInicioAuditoria();
    return htmlAuditoriaEnCurso();
}

function htmlInicioAuditoria() {
    const bs = cache.borradores || [];
    return `
        <div class="card p-4 mb-4">
            <h4 class="font-bold text-sm text-slate-800 mb-1">Nueva auditoría</h4>
            <p class="text-[11px] text-slate-500 mb-3">Sube el CSV de parámetros de gestión (Param-Gest-…), el de COBie (Param-COBie-…) o ambos del mismo modelo, o el <b>.glb</b> del modelo 3D (trae gestión y COBie juntos). La web reconoce cada uno por sus columnas; la fecha sale del nombre del CSV o de la exportación del .glb.</p>
            <div class="flex flex-wrap items-center gap-2">
                <label class="inline-flex items-center gap-2 px-4 py-2 bg-sky-600 text-white hover:bg-sky-700 rounded cursor-pointer text-xs">
                    <i class="fa-solid fa-file-csv"></i> Elegir CSV o .glb
                    <input type="file" accept=".csv,text/csv,.glb" multiple class="hidden" onchange="window.audSubirCSV(this.files)">
                </label>
                <button onclick="window.audVerNube(${nube.abierta ? 'false' : 'true'})" class="inline-flex items-center gap-2 px-4 py-2 border rounded hover:bg-slate-50 text-xs"><i class="fa-solid fa-cube"></i> ${nube.abierta ? 'Ocultar Modelos del proyecto' : 'Desde Modelos del proyecto (3D)'}</button>
                <span id="aud-cargando" class="text-xs text-slate-500"></span>
            </div>
            ${htmlNubeAuditar()}
            <p class="text-[10px] text-slate-500 mt-2">También puedes llevar un modelo abierto en el Visor 3D con el botón <i class="fa-solid fa-clipboard-check"></i> del árbol.</p>
        </div>
        <div class="card p-4">
            <h4 class="font-bold text-sm text-slate-800 mb-1">Auditorías en curso (borradores)</h4>
            <p class="text-[11px] text-slate-500 mb-3">El CSV queda guardado como borrador hasta que se valida. Los borradores con más de 7 días sin cambios se borran solos.</p>
            ${bs.length ? `<table class="w-full text-xs"><thead><tr class="text-left"><th class="p-2">Modelo</th><th class="p-2">Subcontrata</th><th class="p-2">Archivos</th><th class="p-2">Último cambio</th><th class="p-2"></th></tr></thead><tbody>
                ${bs.map(b => `<tr class="border-t"><td class="p-2">${escapeHtml(b.modelo || '–')}</td><td class="p-2">${escapeHtml(b.subcontrata || '–')}</td>
                    <td class="p-2">${escapeHtml((b.estado?.archivos || []).join(', '))}</td><td class="p-2">${fmtHora(b.actualizado_en)}</td>
                    <td class="p-2 text-right whitespace-nowrap"><button onclick="window.audContinuar(${b.id})" class="px-2 py-1 bg-sky-600 text-white hover:bg-sky-700 rounded">Continuar</button>
                    <button onclick="window.audDescartar(${b.id})" class="px-2 py-1 border rounded text-red-600 hover:bg-red-50">Descartar</button></td></tr>`).join('')}
                </tbody></table>` : '<p class="text-xs text-slate-400">No hay auditorías en curso.</p>'}
        </div>`;
}

async function leerArchivo(file) {
    const texto = await file.text();
    const csv = R.parseCSV(texto);
    const tipo = R.tipoCSV(csv.headers);
    return { tipo, nombre: file.name, fecha: R.fechaDeNombre(file.name), texto, csv };
}

window.audSubirCSV = async (files) => {
    if (!files?.length || ocupado) return;
    ocupado = true;
    const span = document.getElementById('aud-cargando');
    if (span) span.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Leyendo…';
    try {
        const nuevos = [];
        const glbs = [...files].filter(f => /\.glb$/i.test(f.name));
        if (glbs.length) {
            if (glbs.length > 1 || files.length > 1) toast('Sube un solo .glb a la vez (trae gestión y COBie juntos).');
            const f = glbs[0];
            const datos = GLB.elementosDeJson(GLB.leerJsonGlb(await f.arrayBuffer()));
            ocupado = false;
            await iniciarDesdeGlb(datos, f.name);
            return;
        }
        for (const f of files) {
            const a = await leerArchivo(f);
            if (!a.tipo) { toast(`${f.name}: no tiene columnas CSII_ ni COBie. No se usó.`); continue; }
            nuevos.push(a);
        }
        if (!nuevos.length) return;
        if (!aud) { await cargar(true); aud = nuevaAuditoria(); }
        if (aud.archivos.some(x => x.fuente)) aud.archivos = [];   // no se mezclan CSV con un .glb
        nuevos.forEach(a => { aud.archivos = aud.archivos.filter(x => x.tipo !== a.tipo); aud.archivos.push(a); });
        prepararModelo();
        await guardarBorrador(true);
        recalcular();
    } catch (e) {
        toast('No se pudo leer el CSV: ' + e.message);
    } finally {
        ocupado = false;
        dibujar();
    }
};

function nuevaAuditoria() {
    return { borradorId: null, archivos: [], modelo: '', subcontrata: '', subFiltro: null, especialidad: '', descripcion: '', plantilla: R.plantillaCompleta(), plantillaOrigen: 'Por defecto',
             manual: null, valorizado: null, observaciones: '', semanaOpcion: 'archivo', sel: null, gest: null, cobie: null, tablaTipo: 'gestion',
             addin: [], addinMarcas: {}, addinHermano: null, juntos: false, nombreJuntos: '' };
}

const archivo = (tipo) => aud?.archivos.find(a => a.tipo === tipo) || null;

// ---- Archivo con varios modelos (vínculos): auditar uno o todos juntos con un nombre ----
/** Modelo con el que se filtran las filas: '' = todas (todos los vínculos juntos). */
const modeloFiltro = () => (aud?.juntos ? '' : aud?.modelo || '');
/** Nombre por defecto para "todos juntos": el del .glb sin extensión. */
const nombreJuntosDefecto = () => String(aud?.archivos.find(a => a.fuente)?.fuente?.archivo || '').replace(/\.glb$/i, '').trim();
/** Elementos del archivo que entran en la auditoría (antes del filtro por subcontrata). */
function elementosAlcance() {
    if (aud.juntos) return Math.max(0, ...aud.archivos.map(a => a.csv.rows.length));
    return aud.modelosN?.get(aud.modelo) || 0;
}
/** Texto que deja claro si se audita 1 vínculo o todos juntos ('' si el archivo trae un solo modelo). */
function textoAlcance() {
    const n = aud?.modelos?.length || 0;
    if (n < 2) return '';
    const e = elementosAlcance().toLocaleString('es-PE');
    return aud.juntos ? `${n} modelos juntos · ${e} elementos` : `1 de ${n} modelos del archivo · ${e} elementos`;
}
function htmlElegirModelo() {
    if (aud.modelos.length < 2) return `<p><b>Modelo:</b> ${escapeHtml(aud.modelo)}</p>`;
    const n = (x) => Number(x || 0).toLocaleString('es-PE');
    const fuera = !aud.juntos;
    return `<div class="rounded border-2 border-amber-300 bg-amber-50 p-2 space-y-1.5">
        <p class="font-semibold text-amber-900"><i class="fa-solid fa-layer-group mr-1"></i>Este archivo trae ${aud.modelos.length} modelos (vínculos). ¿Qué quieres auditar?</p>
        <label class="flex items-start gap-2 cursor-pointer"><input type="radio" name="aud-alcance" class="mt-0.5" ${fuera ? 'checked' : ''} onchange="window.audModoModelo(false)">
            <span class="flex-1"><b>Un modelo</b> (solo los elementos de ese vínculo)
            <select ${fuera ? '' : 'disabled'} onchange="window.audCampo('modelo', this.value)" class="w-full border rounded px-2 py-1 mt-0.5 bg-white ${fuera ? '' : 'opacity-50'}">${aud.modelos.map(m => `<option value="${escapeHtml(m)}" ${fuera && m === aud.modelo ? 'selected' : ''}>${escapeHtml(m || '(sin nombre)')} · ${n(aud.modelosN?.get(m))} elementos</option>`).join('')}</select></span></label>
        <label class="flex items-start gap-2 cursor-pointer"><input type="radio" name="aud-alcance" class="mt-0.5" ${aud.juntos ? 'checked' : ''} onchange="window.audModoModelo(true)">
            <span class="flex-1"><b>Todos juntos como un solo modelo</b> (${n(Math.max(0, ...aud.archivos.map(a => a.csv.rows.length)))} elementos)
            <input ${aud.juntos ? '' : 'disabled'} value="${escapeHtml(aud.juntos ? aud.nombreJuntos : (aud.nombreJuntos || nombreJuntosDefecto()))}" placeholder="Escribe el nombre del modelo" onchange="window.audCampo('nombreJuntos', this.value)" class="w-full border rounded px-2 py-1 mt-0.5 bg-white ${aud.juntos ? '' : 'opacity-50'}"></span></label>
        ${aud.juntos && !aud.nombreJuntos ? '<p class="text-red-700"><i class="fa-solid fa-triangle-exclamation"></i> Escribe el nombre con el que se guardará.</p>' : ''}
    </div>`;
}
/** Al cambiar el modelo auditado se reinician los datos que dependen de él. */
function cambioDeModelo() {
    Object.keys(escribirDato).forEach(k => delete escribirDato[k]);
    aud.especialidad = ''; aud.descripcion = ''; aud.manual = null; aud.subcontrata = ''; aud.subFiltro = null; aud.addinMarcas = {}; aud.addinHermano = null;
    prepararModelo(); aplicarAddin();
}
window.audModoModelo = (juntos) => {
    if (!aud || !!aud.juntos === !!juntos) return;
    aud.juntos = !!juntos;
    if (aud.juntos) { if (!aud.nombreJuntos) aud.nombreJuntos = nombreJuntosDefecto(); aud.modelo = aud.nombreJuntos; }
    else aud.modelo = aud.modelos[0] || '';
    cambioDeModelo();
    recalcular();
    dibujar();
};

/** Modelo común de los CSV, datos del catálogo y plantilla. */
function prepararModelo() {
    const modelos = new Map();
    aud.archivos.forEach(a => R.modelosDe(a.csv).forEach(([m, n]) => modelos.set(m, Math.max(n, modelos.get(m) || 0))));
    aud.modelos = [...modelos.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]);
    aud.modelosN = modelos;
    if (aud.modelos.length < 2) aud.juntos = false;
    if (aud.juntos) aud.modelo = aud.nombreJuntos;
    else if (!aud.modelo || !aud.modelos.includes(aud.modelo)) aud.modelo = aud.modelos[0] || '';
    const subs = subcontratasAud();
    // Subcontrata con la que se guarda: la última auditada del modelo; si no hay, la más frecuente del CSV si ya existe en el historial.
    if (!aud.subcontrata) {
        const ult = ultimoResultado(aud.modelo, null);
        if (ult?.subcontrata) aud.subcontrata = ult.subcontrata;
        else { const h = subs.find(([x]) => x && subHistorial(x)); if (h) aud.subcontrata = subHistorial(h[0]); }
    }
    if (aud.subFiltro == null) aud.subFiltro = subEnCsv(aud.subcontrata) ?? (subs[0]?.[0] || '');
    completarDatosModelo();
}

function completarDatosModelo() {
    const info = modeloInfo(aud.modelo);
    const ult = ultimoResultado(aud.modelo, aud.subcontrata) || ultimoResultado(aud.modelo, null);
    if (!aud.especialidad) aud.especialidad = info?.especialidad || ult?.especialidad || '';
    if (!aud.descripcion) aud.descripcion = info?.descripcion || ult?.descripcion || '';
    const manualVacio = !aud.manualTocado && (aud.manual == null || !Object.keys(aud.manual).length);
    if (manualVacio && (aud.manual == null || ult?.manual)) {
        aud.manual = { ...(ult?.manual || {}) };
        aud.valorizado = ult?.pct_valorizado_acum ?? null;
        aud.manualOrigen = ult ? `copiado de ${sem(ult.semana)}` : '';
    }
    copiarAddinHermano();
    if (!aud.plantillaTocada) aplicarUltimaPlantilla();
}

// ---- JSON del add-in ModelConformanceChecker ----
/** Unión de los JSON cargados para el modelo auditado. */
const addinUnion = () => R.unirAddin((aud?.addin || []).map(a => a.json), aud?.modelo);

/** Escribe en el bloque manual los valores del JSON (el JSON manda: reemplaza lo escrito a mano). */
function aplicarAddin() {
    if (!aud) return;
    if (!aud.addinMarcas) aud.addinMarcas = {};
    // Las marcas de JSON anteriores se rehacen; los valores ya escritos se quedan.
    Object.keys(aud.addinMarcas).forEach(id => { if (!aud.addinMarcas[id].copiadoDe) delete aud.addinMarcas[id]; });
    if (!aud.addin?.length) return;
    const u = addinUnion();
    if (!u.encontrado) return;
    aud.addinMarcas = {};
    aud.addinHermano = null;
    if (!aud.manual) aud.manual = {};
    Object.entries(u.items).forEach(([id, it]) => {
        if (it.pct == null) { aud.addinMarcas[id] = { origen: 'sinDatos', clave: it.clave, tipo: it.tipo, fecha: it.fecha }; return; }
        aud.manual[id] = it.pct;
        aud.addinMarcas[id] = { origen: 'addin', clave: it.clave, tipo: it.tipo, fecha: it.fecha, conformes: it.conformes, total: it.total };
    });
}

/** Otra subcontrata del mismo modelo ya validada en la misma semana con datos del add-in: se copian (valen para todo el modelo). */
function copiarAddinHermano() {
    if (!aud?.modelo || aud.addin?.length) return;
    if (!aud.addinMarcas) aud.addinMarcas = {};
    if (Object.values(aud.addinMarcas).some(m => !m.copiadoDe)) return;
    const { semana } = semanaElegida();
    const h = cache.resultados
        .filter(r => r.modelo === aud.modelo && r.semana === semana && (r.subcontrata || '') !== (aud.subcontrata || '') && r.config?.addin?.items)
        .sort((a, b) => String(b.auditado_en).localeCompare(String(a.auditado_en)))[0];
    aud.addinMarcas = {};
    aud.addinHermano = null;
    if (!h) return;
    if (!aud.manual) aud.manual = {};
    Object.entries(h.config.addin.items).forEach(([id, m]) => {
        if (m.origen !== 'addin' || h.manual?.[id] == null) return;
        aud.manual[id] = Number(h.manual[id]);
        aud.addinMarcas[id] = { ...m, copiadoDe: h.subcontrata || 'sin subcontrata' };
    });
    if (Object.keys(aud.addinMarcas).length) aud.addinHermano = { subcontrata: h.subcontrata || '', semana: h.semana, archivos: h.config.addin.archivos || [], mc: h.config.addin.mc || null };
}

/** Lo que se guarda en config.addin del resultado (sin el archivo). */
function addinParaGuardar() {
    const items = {};
    Object.entries(aud.addinMarcas || {}).forEach(([id, m]) => { if (m.origen === 'addin' || m.origen === 'editado') items[id] = m; });
    if (!Object.keys(items).length) return null;
    if (aud.addin?.length) {
        const u = addinUnion();
        return {
            archivos: aud.addin.map(a => ({ nombre: a.nombre, tipo: a.json.tipo, fecha: a.json.fecha, version: a.json.addin?.version || '' })),
            items,
            ...(u.mc ? { mc: { conformes: u.mc.conformes, total: u.mc.total, pct: u.mc.pct, info: u.mc.info, noEjecutadas: u.mc.noEjecutadas, errores: u.mc.errores, configuracion: u.mc.configuracion,
                               secciones: u.mcSecciones.map(x => ({ clave: x.clave, nombre: x.nombre, conformes: x.conformes, total: x.total, pct: x.pct })) } } : {})
        };
    }
    return { archivos: aud.addinHermano?.archivos || [], items, ...(aud.addinHermano?.mc ? { mc: aud.addinHermano.mc } : {}), copiadoDe: aud.addinHermano?.subcontrata ?? '' };
}

const chipAddin = (m) => {
    if (!m) return '';
    const cuando = m.fecha ? fmtHora(m.fecha) : '';
    if (m.origen === 'addin') return `<span class="text-[9px] px-1 rounded bg-sky-100 text-sky-800" title="Del JSON del add-in (${escapeHtml(R.ADDIN_TIPOS[m.tipo] || m.tipo || '')} · ${cuando})${m.total != null ? ` · ${m.conformes} de ${m.total}` : ''}${m.copiadoDe != null ? ` · copiado de ${escapeHtml(m.copiadoDe)}` : ''}">add-in</span>`;
    if (m.origen === 'editado') return `<span class="text-[9px] px-1 rounded bg-amber-100 text-amber-800" title="Venía del add-in (${cuando}) y se cambió a mano">editado</span>`;
    if (m.origen === 'sinDatos') return `<span class="text-[9px] px-1 rounded bg-slate-200 text-slate-600" title="El JSON no trae datos (${cuando}): se dejó el valor anterior">sin datos</span>`;
    return '';
};

function htmlAddin() {
    const { semana } = semanaElegida();
    const avisos = [];
    let detalleMC = '';
    if (aud.addin?.length) {
        const u = addinUnion();
        if (!u.encontrado) {
            const mods = [...new Set(aud.addin.flatMap(a => a.json.modelos.map(m => R.codigoModelo(m.modelo))))];
            avisos.push(`<p class="text-red-700"><i class="fa-solid fa-triangle-exclamation"></i> Los JSON no traen el modelo <b>${escapeHtml(aud.modelo)}</b>${u.omitido ? `: el add-in lo omitió (${escapeHtml(u.omitido.motivo)})` : ''}. Modelos en los archivos: ${escapeHtml(mods.join(', ') || 'ninguno')}.</p>`);
        } else {
            u.archivos.forEach(a => {
                const s = R.semanaDeFecha(GLB.fechaLima(a.fecha));
                if (s !== semana) avisos.push(`<p class="text-orange-700"><i class="fa-solid fa-triangle-exclamation"></i> El JSON de ${R.ADDIN_TIPOS[a.tipo]} es de ${sem(s)} (${fmtHora(a.fecha)}) y la auditoría se guarda en ${sem(semana)}.</p>`);
            });
            u.avisos.forEach(t => avisos.push(`<p class="text-orange-700"><i class="fa-solid fa-circle-info"></i> Aviso del add-in · ${escapeHtml(t)}</p>`));
            const sd = Object.values(u.items).filter(it => it.pct == null);
            if (sd.length) avisos.push(`<p class="text-orange-700"><i class="fa-solid fa-circle-info"></i> Sin datos en el JSON: ${sd.map(it => escapeHtml(it.nombre)).join(', ')}. Se dejó el valor que había; revísalo.</p>`);
            if (u.mc) detalleMC = htmlDetalleMC({ ...u.mc, secciones: u.mcSecciones });
        }
    } else if (aud.addinHermano) {
        avisos.push(`<p class="text-sky-800"><i class="fa-solid fa-copy"></i> Valores del add-in copiados del resultado de <b>${escapeHtml(aud.addinHermano.subcontrata || 'sin subcontrata')}</b> (${sem(aud.addinHermano.semana)}) de este mismo modelo. Si cargas un JSON, manda el JSON.</p>`);
        if (aud.addinHermano.mc) detalleMC = htmlDetalleMC(aud.addinHermano.mc);
    }
    return `
        <div class="rounded-lg border border-sky-200 bg-sky-50/60 p-3 mb-3 text-xs space-y-1">
            <div class="flex flex-wrap items-center gap-2">
                <label class="px-3 py-1.5 bg-sky-600 text-white rounded font-semibold cursor-pointer hover:bg-sky-700"><i class="fa-solid fa-file-code mr-1"></i>Cargar JSON del add-in
                    <input type="file" accept=".json,application/json" multiple class="hidden" onchange="window.audCargarJson(this)"></label>
                <span class="text-[10px] text-slate-500">ModelConformanceChecker (Conformidad y/o Model Checker). Llena Views, Schedules, Sheets, Model Checker, Fase, Niveles PEB, No genéricos, Familia y Tipo; luego se pueden editar. Son valores del modelo completo, iguales para todas sus subcontratas. El archivo no se guarda.</span>
            </div>
            ${(aud.addin || []).map((a, i) => `<p class="text-slate-700"><i class="fa-solid fa-file-code text-sky-700"></i> ${escapeHtml(a.nombre)} · ${R.ADDIN_TIPOS[a.json.tipo]} · ${fmtHora(a.json.fecha)} · add-in ${escapeHtml(a.json.addin?.version || '?')}
                <button title="Quitar este JSON" onclick="window.audQuitarJson(${i})" class="ml-1 text-red-600 hover:text-red-800"><i class="fa-solid fa-xmark"></i></button></p>`).join('')}
            ${avisos.join('')}
            ${detalleMC}
        </div>`;
}

function htmlDetalleMC(mc) {
    const fila = (n, c, t, p) => `<tr class="border-t"><td class="pr-3 py-0.5">${escapeHtml(n)}</td><td class="pr-3 text-right">${c ?? '–'} / ${t ?? '–'}</td><td class="text-right">${pctTxt(p)}</td></tr>`;
    return `<details class="mt-1"><summary class="cursor-pointer text-sky-800">Model Checker por sección${mc.configuracion ? ` · ${escapeHtml(mc.configuracion)}` : ''}</summary>
        <p class="text-[10px] text-slate-500 mt-1">Info: ${mc.info ?? '–'} · No ejecutadas: ${mc.noEjecutadas ?? '–'} · Errores: ${mc.errores ?? '–'} (no cuentan en el %)</p>
        <table class="mt-1"><tbody>${fila('Total', mc.conformes, mc.total, mc.pct)}${(mc.secciones || []).map(x => fila(x.nombre, x.conformes, x.total, x.pct)).join('')}</tbody></table></details>`;
}

window.audCargarJson = async (input) => {
    const files = [...(input.files || [])];
    input.value = '';
    if (!aud || !files.length) return;
    const errores = [];
    for (const f of files) {
        try {
            const json = R.leerJsonAddin(await f.text());
            aud.addin = (aud.addin || []).filter(a => a.nombre !== f.name);
            aud.addin.push({ nombre: f.name, json });
        } catch (e) { errores.push(`${f.name}: ${e.message}`); }
    }
    if (errores.length) toast('No se pudo leer: ' + errores.join(' · '));
    aplicarAddin();
    const u = addinUnion();
    if (aud.addin.length && u.encontrado) toast(`Valores del add-in aplicados a ${aud.modelo}`);
    dibujar();
};

window.audQuitarJson = (i) => {
    if (!aud?.addin) return;
    aud.addin.splice(i, 1);
    aplicarAddin();
    if (!aud.addin.length) { aud.addinMarcas = {}; copiarAddinHermano(); }
    dibujar();
};

function ultimoResultado(modelo, sub) {
    return cache.resultados
        .filter(r => r.modelo === modelo && (sub == null || r.subcontrata === (sub || '')))
        .sort((a, b) => b.semana - a.semana || String(b.auditado_en).localeCompare(String(a.auditado_en)))[0] || null;
}

function aplicarUltimaPlantilla() {
    const ult = cache.resultados
        .filter(r => r.modelo === aud.modelo && r.subcontrata === (aud.subcontrata || '') && r.origen === 'csv' && r.config && Object.keys(r.config).length)
        .sort((a, b) => b.semana - a.semana)[0];
    if (ult) {
        aud.plantilla = R.plantillaCompleta(ult.config); aud.plantillaOrigen = `Última usada (${sem(ult.semana)})`;
        if (ult.config.sub_filtro != null && aud.plantilla.filtrar_subcontrata) aud.subFiltro = String(ult.config.sub_filtro);
    }
    else { aud.plantilla = R.plantillaCompleta(); aud.plantillaOrigen = 'Por defecto'; }
}

// Especialidad y descripción: lista con los valores ya usados (resultados + catálogo de modelos) y "Otra (escribir)…".
const valoresDato = (campo) => {
    const m = new Map();   // norm -> escritura
    [...cache.resultados, ...(cache.modelos || [])].forEach(r => { const v = String(r?.[campo] || '').trim(); const k = R.norm(v); if (k && !m.has(k)) m.set(k, v); });
    return [...m.values()].sort((a, b) => a.localeCompare(b, 'es'));
};
const datoExistente = (campo, v) => { const k = R.norm(v); return k ? (valoresDato(campo).find(x => R.norm(x) === k) ?? null) : null; };
const escribirDato = {};
function htmlListaDato(campo, titulo, buscador) {
    const actual = String(aud[campo] || '').trim();
    const lista = valoresDato(campo);
    const nueva = actual && !datoExistente(campo, actual);
    const escribir = escribirDato[campo] || nueva;
    const opts = [
        `<option value="" ${!actual && !escribir ? 'selected' : ''}>(elegir)</option>`,
        ...lista.map(x => `<option value="${escapeHtml(x)}" ${x === actual ? 'selected' : ''}>${escapeHtml(x)}</option>`),
        `<option value="__otra" ${escribir ? 'selected' : ''}>Otra (escribir)…</option>`
    ];
    return `<label class="block">${titulo}
            ${buscador && lista.length > 10 ? `<input type="search" placeholder="Buscar entre ${lista.length}…" oninput="window.audFiltrarLista('aud-sel-${campo}', this.value)" class="w-full border rounded px-2 py-0.5 mb-0.5 text-[11px]">` : ''}
            <select id="aud-sel-${campo}" onchange="window.audListaDato('${campo}', this.value)" class="w-full border rounded px-2 py-1">${opts.join('')}</select></label>
            ${escribir ? `<input id="aud-nuevo-${campo}" value="${escapeHtml(nueva ? actual : '')}" placeholder="Escribe ${titulo.toLowerCase()} nueva" onchange="window.audListaDato('${campo}', this.value, true)" class="w-full border rounded px-2 py-1">` : ''}`;
}
window.audListaDato = (campo, v, escrito = false) => {
    if (v === '__otra') { escribirDato[campo] = true; dibujar(); document.getElementById(`aud-nuevo-${campo}`)?.focus(); return; }
    const txt = String(v || '').trim();
    const ex = datoExistente(campo, txt);
    escribirDato[campo] = escrito && !ex && !!txt;
    window.audCampo(campo, ex ?? txt);
};
window.audFiltrarLista = (id, q) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    const k = R.norm(q);
    let primero = null;
    [...sel.options].forEach(o => {
        const ver = !k || !o.value || o.value === '__otra' || R.norm(o.value).includes(k);
        o.hidden = !ver;
        if (ver && k && o.value && o.value !== '__otra' && !primero) primero = o;
    });
    if (primero && sel.options.length) sel.size = Math.min(8, [...sel.options].filter(o => !o.hidden).length);
    if (!k) sel.size = 0;
};

// Subcontratas con auditorías guardadas (para el campo con el que se guarda el resultado).
const subsHistorial = () => [...new Set(cache.resultados.map(r => (r.subcontrata || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
// Nombre del historial que coincide (sin distinguir mayúsculas ni espacios), o null.
const subHistorial = (s) => { const k = R.norm(s); return k ? (subsHistorial().find(x => R.norm(x) === k) ?? null) : null; };
// Valor del CSV que coincide con un nombre (sin distinguir mayúsculas ni espacios), o null.
const subEnCsv = (s) => { const k = R.norm(s); return k ? (subcontratasAud().find(([x]) => x && R.norm(x) === k)?.[0] ?? null) : null; };

function htmlSubGuardar() {
    const actual = (aud.subcontrata || '').trim();
    const hist = subsHistorial();
    const nueva = actual && !subHistorial(actual);
    const escribir = aud.subEscribir || nueva;
    const opts = [
        `<option value="" ${!actual && !escribir ? 'selected' : ''}>(sin subcontrata)</option>`,
        ...hist.map(x => `<option value="${escapeHtml(x)}" ${x === actual ? 'selected' : ''}>${escapeHtml(x)}</option>`),
        `<option value="__otra" ${escribir ? 'selected' : ''}>Otra (escribir)…</option>`
    ];
    return `<label class="block">Subcontrata (con la que se guarda la auditoría)
            <select onchange="window.audSubGuardar(this.value)" class="w-full border rounded px-2 py-1">${opts.join('')}</select></label>
            ${escribir ? `<input id="aud-sub-nueva" value="${escapeHtml(nueva ? actual : '')}" placeholder="Escribe la subcontrata nueva" onchange="window.audCampo('subcontrata', this.value)" class="w-full border rounded px-2 py-1">` : ''}
            ${nueva ? `<p class="text-[11px] text-orange-700"><i class="fa-solid fa-circle-plus mr-1"></i>Subcontrata nueva: "${escapeHtml(actual)}" no tiene auditorías guardadas. Revisa que no sea otra ya existente escrita distinto.</p>` : ''}`;
}
window.audSubGuardar = (v) => {
    if (v === '__otra') { aud.subEscribir = true; dibujar(); document.getElementById('aud-sub-nueva')?.focus(); return; }
    aud.subEscribir = false;
    window.audCampo('subcontrata', v);
};

// Subcontratas del CSV (gestión y COBie) del modelo elegido: [[nombre, n]], vacíos al final como ['', n].
function subcontratasAud() {
    const m = new Map();   // norm -> [nombre, n]
    aud.archivos.forEach(a => R.subcontratasDe(a.csv, modeloFiltro()).forEach(([s, n]) => {
        const k = R.norm(s), prev = m.get(k);
        m.set(k, [prev ? prev[0] : s, Math.max(n, prev ? prev[1] : 0)]);
    }));
    const lista = [...m.values()];
    return [...lista.filter(x => x[0]).sort((a, b) => b[1] - a[1]), ...lista.filter(x => !x[0])];
}
const hayColSubcontrata = () => (aud?.archivos || []).some(a => a.csv.headers.some(x => /^CSII_SUBCONTRATISTA$/i.test(x)));

function htmlSelectorSubcontrata(subs) {
    if (!hayColSubcontrata()) {
        return `<p class="text-[10px] text-slate-500">El CSV no trae la columna CSII_SUBCONTRATISTA: no se puede filtrar por subcontrata (se audita todo el modelo).</p>`;
    }
    const on = !!aud.plantilla.filtrar_subcontrata;
    const actual = (aud.subFiltro || '').trim();
    const conN = subs.filter(([s]) => s);
    const vacios = subs.find(([s]) => !s)?.[1] || 0;
    const enCsv = !actual || conN.some(([s]) => R.norm(s) === R.norm(actual));
    const n = (x) => x.toLocaleString('es-PE');
    const opts = [
        ...conN.map(([s, c]) => `<option value="${escapeHtml(s)}" ${R.norm(s) === R.norm(actual) && actual ? 'selected' : ''}>${escapeHtml(s)} · ${n(c)} elem.</option>`),
        `<option value="" ${!actual ? 'selected' : ''}>(sin subcontrata) · ${n(vacios)} elem.</option>`,
        ...(enCsv ? [] : [`<option value="${escapeHtml(actual)}" selected>${escapeHtml(actual)} · 0 elem. (no está en el CSV)</option>`])
    ];
    return `<label class="flex items-center gap-2"><input type="checkbox" ${on ? 'checked' : ''} onchange="window.audPlantilla('filtrar_subcontrata', this.checked)"> Evaluar solo los elementos con CSII_SUBCONTRATISTA =</label>
            <select ${on ? '' : 'disabled'} onchange="window.audCampo('subFiltro', this.value)" class="w-full border rounded px-2 py-1 ${on ? '' : 'opacity-50'}" title="${on ? '' : 'Marca el check para filtrar; sin él se audita todo el modelo'}">${opts.join('')}</select>
            ${on && !enCsv ? `<p class="text-[11px] text-orange-700"><i class="fa-solid fa-triangle-exclamation mr-1"></i>"${escapeHtml(actual)}" no aparece en CSII_SUBCONTRATISTA de este CSV (viene de la plantilla o del borrador). Elige otra si no es la correcta.</p>` : ''}`;
}

function recalcular() {
    if (!aud) return;
    const listas = cache.config?.listas || {};
    const g = archivo('gestion'), c = archivo('cobie');
    const opts = { modelo: modeloFiltro(), subcontrata: aud.subFiltro || '', plantilla: aud.plantilla, listas };
    aud.gest = g ? R.evaluarGestion(g.csv, opts) : null;
    aud.cobie = c ? R.evaluarCobie(c.csv, opts) : null;
    aud.nc = R.resumenNC(aud.gest, aud.cobie);
    aud.matrizNC = {
        // Solo los parámetros marcados para evaluar en "3 · Revisar parámetros".
        gestion: g ? R.matrizNC(g.csv, 'gestion', { ...opts, soloCols: new Set(aud.gest.params.filter(p => p.evaluado).map(p => p.col)) }) : null,
        cobie: c ? R.matrizNC(c.csv, 'cobie', { ...opts, soloCols: new Set(aud.cobie.params.filter(p => p.evaluado).map(p => p.col)) }) : null
    };
}

function fechaArchivo() { return aud.archivos.map(a => a.fecha).filter(Boolean).sort().pop() || null; }

function semanaElegida() {
    const fa = fechaArchivo();
    const fecha = aud.semanaOpcion === 'hoy' || !fa ? hoyLima() : fa;
    return { fecha, semana: R.semanaDeFecha(fecha) };
}

function valoresManuales() {
    const m = {};
    R.ITEMS_MANUALES.forEach(it => { const v = aud.manual?.[it.id]; if (v != null && v !== '') m[it.id] = Number(v); });
    return m;
}

function htmlAuditoriaEnCurso() {
    const g = archivo('gestion'), c = archivo('cobie');
    const pesos = cache.config?.pesos || {};
    const tot = R.calcularTotales({ gestion: aud.gest?.pct ?? null, cobie: aud.cobie?.pctCobie ?? null, uniclass: aud.cobie?.pctUniclass ?? null, ...valoresManuales() }, pesos);
    const subs = subcontratasAud();
    const fa = fechaArchivo();
    const hoy = hoyLima();
    const { semana } = semanaElegida();
    const existe = cache.resultados.find(r => r.semana === semana && r.modelo === aud.modelo && r.subcontrata === (aud.subcontrata || ''));
    const maxSuf = g ? R.maxSufijo(g.csv.headers) : 0;
    const tarjeta = (t, v, oscuro) => `<div class="rounded-lg border p-2 text-center ${oscuro ? 'bg-slate-800 text-white' : 'border-slate-300'}"><div class="text-lg font-bold">${pctTxt(v)}</div><div class="text-[10px] ${oscuro ? 'text-slate-200' : 'text-slate-500'}">${t}</div></div>`;
    return `
        <div class="card p-4 mb-4">
            <div class="flex flex-wrap justify-between gap-2 items-start">
                <div>
                    <h4 class="font-bold text-sm text-slate-800">Auditoría en curso · ${escapeHtml(aud.modelo || 'sin modelo')}${textoAlcance() ? ` <span class="ml-1 align-middle px-2 py-0.5 rounded-full text-[10px] font-semibold ${aud.juntos ? 'bg-sky-100 text-sky-800' : 'bg-amber-100 text-amber-900'}"><i class="fa-solid fa-layer-group"></i> ${escapeHtml(textoAlcance())}</span>` : ''}</h4>
                    <p class="text-[11px] text-slate-500">${aud.archivos.map(a => `<i class="fa-solid ${a.fuente ? 'fa-cube' : 'fa-file-csv'}"></i> ${escapeHtml(a.nombre)} (${a.tipo === 'gestion' ? 'gestión' : 'COBie'}, ${a.csv.rows.length.toLocaleString('es-PE')} elementos)`).join(' · ')}</p>
                </div>
                <div class="flex flex-wrap gap-2 text-xs">
                    <label class="px-3 py-1.5 border rounded cursor-pointer hover:bg-slate-50"><i class="fa-solid fa-plus"></i> ${aud.archivos.some(a => a.fuente) ? 'Reemplazar (CSV o .glb)' : (g && c ? 'Reemplazar CSV' : (g ? 'Agregar CSV de COBie' : 'Agregar CSV de gestión'))}
                        <input type="file" accept=".csv,text/csv,.glb" multiple class="hidden" onchange="window.audSubirCSV(this.files)"></label>
                    <button onclick="window.audGuardarBorrador()" class="px-3 py-1.5 border rounded hover:bg-slate-50"><i class="fa-solid fa-floppy-disk"></i> Guardar borrador</button>
                    <button onclick="window.audSalir()" class="px-3 py-1.5 border rounded hover:bg-slate-50">Salir (queda el borrador)</button>
                    <button onclick="window.audDescartar(${aud.borradorId || 'null'})" class="px-3 py-1.5 border rounded text-red-600 hover:bg-red-50">Descartar</button>
                </div>
            </div>
            ${htmlAvisoGlb()}
        </div>

        <div class="grid lg:grid-cols-3 gap-4 mb-4">
            <div class="card p-4 text-xs space-y-2">
                <h4 class="font-bold text-sm text-slate-800">1 · Datos del modelo</h4>
                ${htmlElegirModelo()}
                ${htmlListaDato('especialidad', 'Especialidad', false)}
                ${htmlListaDato('descripcion', 'Descripción', true)}
                ${htmlSubGuardar()}
                <div class="pt-1 border-t space-y-1">${htmlSelectorSubcontrata(subs)}</div>
                <p class="text-[10px] text-slate-500"><b>${aud.archivos.some(a => a.fuente) ? 'Fecha de exportación del .glb' : 'Fecha del archivo'}:</b> ${fa ? `${fmtDate(fa)} → ${sem(R.semanaDeFecha(fa))}` : (aud.archivos.some(a => a.fuente) ? 'el .glb no trae fecha de exportación' : 'el nombre no trae fecha (aammdd)')}</p>
            </div>

            <div class="card p-4 text-xs space-y-2">
                <h4 class="font-bold text-sm text-slate-800">2 · Plantilla de auditoría</h4>
                <p><b>Aplicada:</b> ${escapeHtml(aud.plantillaOrigen)}</p>
                <div>
                    <p class="mb-1">Cargar otra</p>
                    <div class="flex flex-wrap gap-1 mb-1">
                        <button onclick="window.audCargarPlantilla('__ultima')" class="px-2 py-0.5 border rounded hover:bg-slate-50 text-[11px]">Última usada (modelo y subcontrata)</button>
                        <button onclick="window.audCargarPlantilla('__defecto')" class="px-2 py-0.5 border rounded hover:bg-slate-50 text-[11px]">Por defecto</button>
                    </div>
                    ${cache.plantillas.length ? `<div class="border rounded max-h-44 overflow-y-auto divide-y">
                        ${cache.plantillas.map(p => {
                            const activa = aud.plantillaOrigen === 'Plantilla: ' + p.nombre;
                            return `<div class="flex items-center gap-1 px-2 py-1 ${activa ? 'bg-amber-50' : ''}">
                                <span class="flex-1 truncate ${activa ? 'font-semibold' : ''}" title="${escapeHtml(p.nombre)}">${escapeHtml(p.nombre)}</span>
                                <button onclick="window.audCargarPlantilla(${p.id})" class="px-2 py-0.5 text-[11px] bg-sky-600 text-white hover:bg-sky-700 rounded" title="Aplicar esta plantilla">Aplicar</button>
                                <button onclick="window.audActualizarPlantilla(${p.id})" class="px-1.5 py-0.5 text-slate-600 hover:text-sky-700" title="Actualizar: guardar aquí la configuración actual"><i class="fa-solid fa-arrows-rotate"></i></button>
                                <button onclick="window.audEliminarPlantilla(${p.id})" class="px-1.5 py-0.5 text-red-600 hover:text-red-800" title="Eliminar plantilla"><i class="fa-solid fa-trash-can"></i></button>
                            </div>`;
                        }).join('')}
                    </div>` : '<p class="text-[10px] text-slate-400">Aún no hay plantillas guardadas.</p>'}
                </div>
                <label class="block">Evaluar sufijos hasta
                    <select onchange="window.audPlantilla('sufijos_max', this.value)" class="w-full border rounded px-2 py-1">
                        ${Array.from({ length: Math.max(maxSuf, aud.plantilla.sufijos_max) + 1 }, (_, i) => `<option value="${i}" ${i === aud.plantilla.sufijos_max ? 'selected' : ''}>${i === 0 ? '0 · solo el parámetro base' : `_${i}` + (i === 1 ? ' (base y _1)' : ` (base y _1 a _${i})`)}</option>`).join('')}
                    </select></label>
                <p class="text-[10px] text-slate-500">Sufijos = procesos no modelados del mismo elemento (instalación, pruebas, pintura…). Misma regla y área que el base; vacío no cumple. n/a, N/C, No aplica y el formato del código se configuran por parámetro en la columna Criterios.</p>
                <label class="flex items-center gap-2"><input type="checkbox" ${aud.plantilla.consistencia_wbs ? 'checked' : ''} onchange="window.audPlantilla('consistencia_wbs', this.checked)"> Consistencia código WBS → actividad <span class="text-[10px] text-slate-500">(solo alerta)</span></label>
                <div class="flex gap-1"><input id="aud-nombre-plantilla" placeholder="Nombre / etiqueta (p. ej. Arquitectura - acabados)" class="flex-1 border rounded px-2 py-1">
                    <button onclick="window.audGuardarPlantilla()" class="px-2 py-1 bg-amber-400 text-slate-900 rounded font-semibold">Guardar plantilla</button></div>
                <p class="text-[10px] text-slate-500">Al validar, la plantilla queda además como "última usada" de este modelo y subcontrata.</p>
            </div>

            <div class="card p-4 text-xs">
                <h4 class="font-bold text-sm text-slate-800 mb-2">Resultado</h4>
                <div class="grid grid-cols-2 gap-2">
                    ${tarjeta('Gestión (avance parcial)', aud.gest?.pct)}
                    ${tarjeta('COBie', aud.cobie?.pctCobie)}
                    ${tarjeta('Uniclass', aud.cobie?.pctUniclass)}
                    ${tarjeta('% Parámetros', tot.pct_parametros, true)}
                </div>
                <div class="grid grid-cols-5 gap-1 mt-2">${R.AREAS.map(a => `<div class="text-center rounded bg-slate-100 p-1"><div class="font-bold">${pctTxt(aud.gest?.areas?.[a], 0)}</div><div class="text-[9px] text-slate-500">${R.NOMBRE_AREA[a]}</div></div>`).join('')}</div>
                <p class="text-[10px] text-slate-500 mt-2">Elementos evaluados: gestión ${txtElementos(aud.gest)} · COBie ${txtElementos(aud.cobie)} · celdas N/C: ${aud.nc?.nc || 0}</p>
                ${htmlAvisoFiltroSub()}
                <p class="text-[10px] text-slate-500">% Total ponderado (con el bloque manual): <b>${pctTxt(tot.pct_total, 2)}</b></p>
                ${htmlTarjetaCorrelacion()}
            </div>
        </div>

        ${aud.verCorrelacion ? htmlAlertaCorrelacion() : ''}
        <div class="card p-4 mb-4">
            <div class="flex flex-wrap gap-2 items-center mb-2">
                <h4 class="font-bold text-sm text-slate-800 mr-2">3 · Revisar parámetros</h4>
                ${g ? `<button onclick="window.audTabla('gestion')" class="px-3 py-1 text-xs rounded-full ${aud.tablaTipo === 'gestion' ? 'bg-sky-600 text-white' : 'bg-slate-100'}">Gestión CSII</button>` : ''}
                ${c ? `<button onclick="window.audTabla('cobie')" class="px-3 py-1 text-xs rounded-full ${aud.tablaTipo === 'cobie' ? 'bg-sky-600 text-white' : 'bg-slate-100'}">COBie / Uniclass</button>` : ''}
                <span class="text-[10px] text-slate-500">Marca o desmarca qué se evalúa. Clic en un parámetro para ver los elementos que fallan.</span>
            </div>
            ${htmlTablaParametros()}
            <div id="aud-fallas">${htmlFallas()}</div>
        </div>
        <div class="card p-4 mb-4 text-xs">
            ${htmlMatrizNC(aud.matrizNC, { vivo: true })}
        </div>

        <div class="card p-4 mb-4">
            <h4 class="font-bold text-sm text-slate-800 mb-1">4 · Bloque manual</h4>
            <p class="text-[10px] text-slate-500 mb-3">En % (0 a 100). ${aud.manualOrigen ? `Valores ${escapeHtml(aud.manualOrigen)}: revísalos.` : ''} Los ítems "0 o 100" son cumple / no cumple.</p>
            ${htmlAddin()}
            <div class="grid md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                ${R.BLOQUES.filter(b => b.id !== 'parametros').map(b => `
                    <div><h5 class="font-semibold text-slate-700 mb-1">${escapeHtml(b.nombre)} <span class="text-slate-400 font-normal">${pctTxt(tot[b.campo])}</span></h5>
                    ${b.items.map(it => `<label class="flex items-center justify-between gap-2 mb-1"><span class="text-slate-600">${escapeHtml(it.nombre)}${it.binario ? ' <span class="text-slate-400">(0 o 100)</span>' : ''} ${chipAddin(aud.addinMarcas?.[it.id])}</span>
                        <input type="number" min="0" max="100" step="0.1" value="${aud.manual?.[it.id] == null ? '' : +(aud.manual[it.id] * 100).toFixed(2)}" onchange="window.audManual('${it.id}', this.value)" class="w-20 border rounded px-1 py-0.5 text-right"></label>
                        ${it.id === 'categorias_no_asignadas' && aud.nc?.total ? `<p class="text-[10px] text-slate-500 mb-1">Según N/C del CSV: ${pctTxt(aud.nc.sugerencia)} <button class="text-sky-700 underline" onclick="window.audManual('categorias_no_asignadas', ${(aud.nc.sugerencia * 100).toFixed(2)})">usar</button></p>` : ''}`).join('')}</div>`).join('')}
            </div>
            <div class="grid md:grid-cols-2 gap-4 mt-3 text-xs">
                <label class="flex items-center justify-between gap-2">% valorizado acumulado (punto rojo de la curva)
                    <input type="number" min="0" max="100" step="0.1" value="${aud.valorizado == null ? '' : +(aud.valorizado * 100).toFixed(2)}" onchange="window.audCampo('valorizado', this.value)" class="w-20 border rounded px-1 py-0.5 text-right"></label>
                <label class="block">Observaciones<textarea onchange="window.audCampo('observaciones', this.value)" class="w-full border rounded px-2 py-1" rows="2">${escapeHtml(aud.observaciones || '')}</textarea></label>
            </div>
        </div>

        <div class="card p-4 mb-4 text-xs">
            <h4 class="font-bold text-sm text-slate-800 mb-2">5 · Validar y guardar</h4>
            <label class="flex items-center gap-2 mb-1"><input type="radio" name="aud-sem" ${aud.semanaOpcion !== 'hoy' && fa ? 'checked' : ''} ${fa ? '' : 'disabled'} onchange="window.audCampo('semanaOpcion', 'archivo')"> Semana del archivo: <b>${fa ? `${sem(R.semanaDeFecha(fa))} (${fmtDate(fa)})` : 'sin fecha en el nombre'}</b></label>
            <label class="flex items-center gap-2 mb-2"><input type="radio" name="aud-sem" ${aud.semanaOpcion === 'hoy' || !fa ? 'checked' : ''} onchange="window.audCampo('semanaOpcion', 'hoy')"> Fecha actual: <b>${sem(R.semanaDeFecha(hoy))} (${fmtDate(hoy)})</b></label>
            ${filtraSub() && (aud.gest || aud.cobie) && !(aud.gest || aud.cobie).elementos ? `<p class="text-red-700 mb-2"><i class="fa-solid fa-triangle-exclamation"></i> El filtro por subcontrata ${nombreSub()} deja 0 elementos: revisa la subcontrata o desmarca el filtro antes de validar.</p>` : ''}
            ${['partida', 'protocolo', 'pcompleta'].map(k => { const r = CONSIST[k].datos()[1]; return r?.inconsistentes ? `<p class="text-orange-700 mb-2"><i class="fa-solid fa-triangle-exclamation"></i> ${CONSIST[k].titulo}: ${pctCorr(r.inconsistentes, r.total)} de elementos inconsistentes (no afecta el %). <button onclick="window.audVerCorrelacion('${k}')" class="underline">Ver detalle</button></p>` : ''; }).join('')}
            ${existe ? `<p class="text-amber-700 mb-2"><i class="fa-solid fa-triangle-exclamation"></i> Ya hay un resultado de este modelo y subcontrata en ${sem(semana)} (${fmtHora(existe.auditado_en)}): se reemplazará.</p>` : ''}
            <p class="text-slate-500 mb-3">Al validar se guarda solo el resultado (porcentajes por parámetro, área, bloque y total) y el CSV se borra.</p>
            <button onclick="window.audValidar()" class="px-6 py-3 text-sm bg-sky-600 text-white font-bold rounded-lg shadow-md hover:bg-sky-700 hover:shadow-lg ring-2 ring-sky-600/30 disabled:opacity-50 disabled:cursor-not-allowed" ${aud.gest || aud.cobie ? '' : 'disabled'}><i class="fa-solid fa-check"></i> Validar y guardar resultado</button>
        </div>`;
}

function filasTabla() {
    if (aud.tablaTipo === 'cobie') return aud.cobie?.params || [];
    return aud.gest?.params || [];
}

// Anchos de columna de "Revisar parámetros": se arrastran desde el borde de la cabecera
// y se recuerdan en este navegador (por tipo de tabla).
const ANCHOS_DEFECTO = [32, 64, 250, 100, 260, 170, 100, 230, 60, 64];
function anchosTabla(tipo) {
    try {
        const g = JSON.parse(localStorage.getItem('aud_anchos_' + tipo) || 'null');
        if (Array.isArray(g) && g.length === ANCHOS_DEFECTO.length) return g.map((w, i) => Math.max(40, Number(w) || ANCHOS_DEFECTO[i]));
    } catch (e) { /* sin almacenamiento: anchos por defecto */ }
    return [...ANCHOS_DEFECTO];
}
function guardarAnchos(tipo, anchos) {
    try { localStorage.setItem('aud_anchos_' + tipo, JSON.stringify(anchos)); } catch (e) { /* ignorar */ }
}
window.audAnchoInicio = (ev, i) => {
    ev.preventDefault(); ev.stopPropagation();
    const tabla = document.getElementById('aud-tabla-param');
    if (!tabla) return;
    const tipo = aud.tablaTipo;
    const anchos = anchosTabla(tipo);
    const cols = tabla.querySelectorAll('col');
    const x0 = ev.clientX, w0 = anchos[i];
    document.body.style.cursor = 'col-resize';
    const mover = (e) => {
        anchos[i] = Math.max(40, Math.round(w0 + e.clientX - x0));
        cols[i].style.width = anchos[i] + 'px';
        tabla.style.width = anchos.reduce((a, b) => a + b, 0) + 'px';
    };
    const soltar = () => {
        document.removeEventListener('mousemove', mover); document.removeEventListener('mouseup', soltar);
        document.body.style.cursor = '';
        guardarAnchos(tipo, anchos);
    };
    document.addEventListener('mousemove', mover); document.addEventListener('mouseup', soltar);
};
window.audAnchoReset = (i) => {
    const anchos = anchosTabla(aud.tablaTipo); anchos[i] = ANCHOS_DEFECTO[i];
    guardarAnchos(aud.tablaTipo, anchos); dibujar();
};

const nombreParam = (p) => p.col;
const esCodigo = (p) => p.regla === 'codigo';

function textoRegla(p, esG) {
    if (!esG) return R.TEXTO_REGLA.cobie;
    if (esCodigo(p)) return p.trato?.formato === 'estricto' ? R.TEXTO_REGLA.codigo_estricto : R.TEXTO_REGLA.codigo;
    return R.TEXTO_REGLA[p.regla] + (p.lista ? ` (${R.NOMBRE_LISTA[p.lista]})` : '');
}

// Columnas: 0 selección, 1 evaluar, 2 parámetro, 3 área, 4 regla, 5 cumple, 6 cumplen, 7 criterios, 8 fuera, 9 fallan
const COLS_ORDEN = [null, null, 'param', 'area', 'regla', 'pct', 'cumple', null, 'fuera', 'fallan'];
function valorOrden(p, k, esG) {
    switch (k) {
        case 'param': return nombreParam(p).toLowerCase();
        case 'area': return (esG ? R.NOMBRE_AREA[p.area] : p.grupo) || '';
        case 'regla': return (p.evaluado ? textoRegla(p, esG) : p.motivoNoEval).toLowerCase();
        case 'pct': return p.evaluado && p.pct != null ? p.pct : -1;
        case 'cumple': return p.evaluado ? p.cumple : -1;
        case 'fuera': return p.evaluado ? (p.excl || 0) : -1;
        case 'fallan': return p.evaluado ? p.nFallas : -1;
        default: return 0;
    }
}
window.audOrden = (i) => {
    const k = COLS_ORDEN[i];
    if (!k) return;
    const o = aud.orden;
    if (!o || o.k !== k) aud.orden = { k, dir: 1 };
    else if (o.dir === 1) aud.orden = { k, dir: -1 };
    else aud.orden = null;
    dibujar();
};

// ---- Criterios por parámetro (n/a, N/C, No aplica y formato del código) ----
const CORTO = { cumple: '✓', falla: '✗', fuera: '—' };
const marcarModificada = () => {
    aud.plantillaTocada = true;
    aud.plantillaOrigen = aud.plantillaOrigen.replace(/ \(modificada\)$/, '') + ' (modificada)';
};
function fijarCriterio(p, tipo, valor) {
    const pl = aud.plantilla;
    const def = { ...R.tratoDefecto({ grupo: p.grupo, sufijo: p.sufijo }), formato: pl.formato_codigo || 'flexible' };
    if (tipo === 'formato' && !esCodigo(p)) return false;
    const actual = { ...(pl.especiales[p.col] || {}) };
    if (valor === def[tipo]) delete actual[tipo]; else actual[tipo] = valor;
    if (Object.keys(actual).length) pl.especiales[p.col] = actual; else delete pl.especiales[p.col];
    return true;
}
window.audEspecial = (col, tipo, valor) => {
    col = decodeURIComponent(col);
    const p = filasTabla().find(x => x.col === col);
    if (!p || !fijarCriterio(p, tipo, valor)) return;
    marcarModificada(); recalcular(); dibujar();
};
window.audCriterioAbrir = (col) => {
    col = decodeURIComponent(col);
    aud.criterioAbierto = aud.criterioAbierto === col ? null : col;
    dibujar();
};
function resumenCriterios(p) {
    const t = p.trato || {};
    const txt = R.ESPECIALES.map(e => `${e.texto} ${CORTO[t[e.id]] || ''}`).join(' · ') + (esCodigo(p) ? ` · ${t.formato === 'estricto' ? 'Estricto' : 'Flexible'}` : '');
    const abierto = aud.criterioAbierto === p.col;
    const sel = (tipo, opciones) => `<select onchange="window.audEspecial('${encodeURIComponent(p.col)}', '${tipo}', this.value)" class="border rounded px-1 py-0.5 text-[11px] w-full">${opciones.map(([k, v]) => `<option value="${k}" ${t[tipo] === k ? 'selected' : ''}>${v}</option>`).join('')}</select>`;
    return `<button onclick="window.audCriterioAbrir('${encodeURIComponent(p.col)}')" class="w-full text-left text-[10px] px-1.5 py-0.5 border rounded hover:bg-slate-50 truncate ${abierto ? 'ring-2 ring-amber-400' : ''}" title="${escapeHtml(txt)} · clic para cambiar">${escapeHtml(txt)} <i class="fa-solid fa-pen text-[8px] text-slate-400"></i></button>
        ${abierto ? `<div class="mt-1 p-2 border rounded bg-white dark:bg-slate-800 shadow space-y-1 whitespace-normal">
            ${R.ESPECIALES.map(e => `<label class="flex items-center gap-2 text-[11px]"><span class="w-16">${e.texto}</span>${sel(e.id, Object.entries(R.TRATOS))}</label>`).join('')}
            ${esCodigo(p) ? `<label class="flex items-center gap-2 text-[11px]"><span class="w-16">Formato</span>${sel('formato', [['flexible', 'Flexible: 01.02.03, 1.2.3, 1.02.3'], ['estricto', 'Estricto: 01.02.03']])}</label>` : ''}
            <button onclick="window.audCriterioAbrir('${encodeURIComponent(p.col)}')" class="text-[11px] text-slate-500 underline">Cerrar</button>
        </div>` : ''}`;
}

// ---- Selección múltiple de filas ----
const selFilas = () => (aud.selFilas ||= new Set());
window.audSelFila = (col, on) => {
    col = decodeURIComponent(col);
    if (on) selFilas().add(col); else selFilas().delete(col);
    dibujar();
};
window.audSelTodas = (on) => {
    const s = selFilas();
    if (on) (aud.filasVisibles || []).forEach(c => s.add(c)); else s.clear();
    dibujar();
};
window.audAplicarCriterios = () => {
    const cambios = {};
    ['na', 'nc', 'noaplica', 'formato'].forEach(k => { const v = document.getElementById('aud-lote-' + k)?.value; if (v) cambios[k] = v; });
    if (!Object.keys(cambios).length) { toast('Elige al menos un criterio para aplicar.'); return; }
    let n = 0;
    filasTabla().filter(p => selFilas().has(p.col)).forEach(p => {
        let tocada = false;
        Object.entries(cambios).forEach(([k, v]) => { if (fijarCriterio(p, k, v)) tocada = true; });
        if (tocada) n++;
    });
    if (!n) { toast('Ninguna fila seleccionada admite ese criterio.'); return; }
    marcarModificada();
    toast(`Criterios aplicados a ${n} fila(s)`);
    recalcular(); dibujar();
};
function htmlBarraLote() {
    const n = filasTabla().filter(p => selFilas().has(p.col)).length;
    if (!n) return '';
    const opc = (id, etiqueta, pares) => `<label class="flex items-center gap-1">${etiqueta}<select id="aud-lote-${id}" class="border rounded px-1 py-0.5 text-[11px]"><option value="">— sin cambio —</option>${pares.map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>`;
    const tratos = Object.entries(R.TRATOS);
    const hayCodigo = filasTabla().some(p => selFilas().has(p.col) && esCodigo(p));
    return `<div class="flex flex-wrap items-center gap-3 mb-2 p-2 rounded border border-amber-300 bg-amber-50 text-xs">
        <b>Aplicar a ${n} fila(s):</b>
        ${R.ESPECIALES.map(e => opc(e.id, e.texto, tratos)).join('')}
        ${hayCodigo ? opc('formato', 'Formato código', [['flexible', 'Flexible'], ['estricto', 'Estricto']]) : ''}
        <button onclick="window.audAplicarCriterios()" class="px-3 py-1 bg-sky-600 text-white hover:bg-sky-700 rounded font-semibold">Aplicar</button>
        <button onclick="window.audSelTodas(false)" class="px-2 py-1 border rounded bg-white hover:bg-slate-50">Quitar selección</button>
    </div>`;
}

// ---- Elementos evaluados y aviso del filtro por subcontrata ----
const filtraSub = () => !!aud.plantilla?.filtrar_subcontrata && hayColSubcontrata();
const nombreSub = () => aud.subFiltro ? escapeHtml(aud.subFiltro) : '(sin subcontrata)';
function txtElementos(e) {
    if (!e) return '–';
    const n = e.elementos.toLocaleString('es-PE');
    return filtraSub() && e.elementosModelo != null && e.elementosModelo !== e.elementos ? `${n} de ${e.elementosModelo.toLocaleString('es-PE')}` : n;
}
function htmlAvisoFiltroSub() {
    if (!filtraSub() || !(aud.gest || aud.cobie)) return '';
    const e = aud.gest || aud.cobie;
    if (!e.elementos) return `<p class="mt-1 p-1.5 rounded border border-red-300 bg-red-50 text-[11px] text-red-700"><i class="fa-solid fa-triangle-exclamation mr-1"></i>Filtrado por subcontrata <b>${nombreSub()}</b>: ningún elemento del modelo tiene CSII_SUBCONTRATISTA = ${nombreSub()}. Desmarca el filtro en "1 · Datos del modelo" o elige otra subcontrata.</p>`;
    return `<p class="mt-1 text-[11px] text-orange-700"><i class="fa-solid fa-filter mr-1"></i>Filtrado por subcontrata <b>${nombreSub()}</b>: se evalúan ${e.elementos.toLocaleString('es-PE')} de ${(e.elementosModelo ?? e.elementos).toLocaleString('es-PE')} elementos del modelo.</p>`;
}

// ---- Alertas de consistencia (no afectan el %): código–nombre de partida y protocolo → link de calidad ----
const CONSIST = {
    partida: {
        titulo: 'Correlación código–nombre de partida',
        datos: () => [aud.gest?.correlacion || [], aud.gest?.correlacionResumen],
        par: (x) => x.sufijo ? `CSII_COD_PARTIDA_${x.sufijo}` : 'CSII_COD_PARTIDA (base)',
        colA: 'Código', colB: 'Nombre de partida', grupos: 'código(s) con más de un nombre', thGrupos: 'Códigos con +1 nombre',
        cuenta: 'con código y nombre de partida', archivo: 'correlacion_partidas',
        regla: 'Un mismo código (1.2.3 = 01.02.03) debería tener siempre el mismo nombre (se ignoran mayúsculas, tildes y espacios); en verde el nombre más repetido.'
    },
    protocolo: {
        titulo: 'Consistencia protocolo ↔ link de calidad',
        datos: () => [aud.gest?.protocolo || [], aud.gest?.protocoloResumen],
        par: (x) => `${x.colA} → ${x.colB}`,
        colA: 'Protocolo', colB: 'Link de calidad', grupos: 'protocolo(s) con problema (sin link, sin protocolo, No aplica o más de un link)', thGrupos: 'Protocolos con problema',
        cuenta: 'con protocolo o link', archivo: 'consistencia_protocolo_link',
        regla: 'Si hay protocolo debe haber link de calidad, y si hay link debe haber protocolo; un mismo protocolo siempre con el mismo link. Sin valor = vacío, n/a o N/C (si faltan los dos, el elemento no se revisa). "No aplica" es un valor incorrecto: siempre inconsistente. La comparación es exacta: mayúsculas, minúsculas y cualquier carácter cuentan (solo se ignoran los espacios al inicio y al final); en verde el link más repetido.'
    },
    pcompleta: {
        titulo: 'Partida completa',
        datos: () => [aud.gest?.partidaCompleta || [], aud.gest?.partidaCompletaResumen],
        cuenta: 'revisados', archivo: 'partida_completa',
        regla: 'Por cada sufijo (base hasta N), según COD_PARTIDA_n. Código con valor: NOMBRE_PARTIDA, COSTO, PLANIFICADO_F.INICIO y PLANIFICADO_F.FIN deben cumplir su regla; si además hay PROTOCOLO, también PROTOCOLO, EJECUTADO_F.INICIO, EJECUTADO_F.FIN, LIBERADO_FECHA, VALORIZADO_FECHA, NUMERO_VALORIZACION y LINK_CALIDAD. Con código válido ninguna puede ser n/a, N/C ni No aplica. Código n/a: NOMBRE_PARTIDA, PROTOCOLO, LINK_CALIDAD, NUMERO_VALORIZACION y las fechas deben ser n/a; COSTO debe estar vacío o en 0 (N/C = no definido en la categoría, se acepta). Código N/C: todas deben ser N/C (COSTO también puede ser 0). Código inválido (vacío o "No aplica", que nunca es válido): siempre inconsistente. Una columna que no está en el archivo no se revisa.',
        tarjeta: () => htmlTarjetaPartidaCompleta(),
        detalle: () => htmlDetallePartidaCompleta(),
        csv: () => csvPartidaCompleta()
    },
    wbs: {
        titulo: 'Consistencia código WBS → actividad',
        datos: () => [aud.gest?.wbs || [], aud.gest?.wbsResumen],
        par: (x) => `${x.colA} → ${x.colB}`,
        colA: 'Código WBS', colB: 'Actividad', grupos: 'código(s) WBS con más de una actividad', thGrupos: 'Códigos con +1 actividad',
        cuenta: 'con código WBS y actividad', archivo: 'consistencia_wbs_actividad',
        regla: 'Un mismo código WBS debería tener siempre la misma actividad (se ignoran mayúsculas, tildes y espacios); en verde la actividad más repetida. Vacíos, n/a, N/C y No aplica quedan fuera.'
    }
};
window.audVerCorrelacion = (on) => {
    const k = on === true ? 'partida' : (on || false);
    aud.verCorrelacion = k; dibujar();
    if (k) document.getElementById(`aud-consist-${k}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
};
const pctCorr = (a, b) => b ? `${(a / b * 100).toLocaleString('es-PE', { maximumFractionDigits: 1 })} %` : '—';
const nTxt = (n) => n.toLocaleString('es-PE');
function htmlBarraCorrelacion(r) {
    if (!r.total) return '';
    const pc = r.concordantes / r.total * 100;
    return `<div class="flex rounded overflow-hidden bg-slate-200 my-1" style="height:8px" title="${pctCorr(r.concordantes, r.total)} concordante · ${pctCorr(r.inconsistentes, r.total)} inconsistente">
        <div style="width:${pc}%" class="bg-emerald-500"></div><div style="width:${100 - pc}%" class="bg-red-500"></div></div>`;
}
const htmlSinPar = (r) => r?.sinPar?.length ? `<p class="text-[10px] text-slate-500">Sin columna par (no se revisan): ${r.sinPar.map(escapeHtml).join(', ')}.</p>` : '';
function htmlTarjetaConsist(k) {
    if (!aud.gest) return '';
    const d = CONSIST[k], [, r] = d.datos();
    if (d.tarjeta) return d.tarjeta();
    if (!r || !r.total) return `<p class="mt-2 text-[10px] text-slate-500"><i class="fa-solid fa-circle-info"></i> ${d.titulo}: sin elementos ${d.cuenta} para revisar.</p>${htmlSinPar(r)}`;
    if (!r.inconsistentes) return `<div class="mt-2 p-2 rounded border border-emerald-300 bg-emerald-50 text-xs text-emerald-800">
        <i class="fa-solid fa-circle-check mr-1"></i><b>${d.titulo}: 100 % concordante</b> (${nTxt(r.total)} elem.). La información es consistente.${htmlSinPar(r)}</div>`;
    const abierto = aud.verCorrelacion === k;
    return `<div class="mt-2 p-2 rounded border border-orange-300 bg-orange-50 text-xs">
        <div class="flex items-start justify-between gap-2">
            <div class="text-slate-800">
                <p class="font-semibold text-orange-800"><i class="fa-solid fa-triangle-exclamation mr-1"></i>${d.titulo}</p>
                <p><b class="text-emerald-700">${pctCorr(r.concordantes, r.total)} concordante</b> (${nTxt(r.concordantes)} elem.) · <b class="text-red-700">${pctCorr(r.inconsistentes, r.total)} inconsistente</b> (${nTxt(r.inconsistentes)} elem., ${nTxt(r.codigos)} ${d.grupos}). La información no es consistente.</p>
            </div>
            <button onclick="window.audVerCorrelacion(${abierto ? 'false' : `'${k}'`})" class="px-2 py-0.5 border rounded bg-white hover:bg-slate-50 whitespace-nowrap">${abierto ? 'Ocultar' : 'Ver detalle'}</button>
        </div>
        ${htmlBarraCorrelacion(r)}
        <p class="text-[10px] text-slate-500">No afecta el %. Se cuentan los elementos ${d.cuenta}${r.porSufijo.length > 1 ? ', por cada par base y sufijos' : ''}.</p>
        ${htmlSinPar(r)}
    </div>`;
}
const htmlTarjetaCorrelacion = () => htmlTarjetaConsist('partida') + htmlTarjetaConsist('protocolo') + htmlTarjetaConsist('pcompleta') + (aud.plantilla.consistencia_wbs ? htmlTarjetaConsist('wbs') : '');
function htmlAlertaCorrelacion() {
    const k = aud.verCorrelacion;
    if (!CONSIST[k]) return '';
    if (CONSIST[k].detalle) return CONSIST[k].detalle();
    const d = CONSIST[k], [al, r] = d.datos();
    if (!al.length || !r) return '';
    return `
        <div id="aud-consist-${k}" class="card mb-4 p-4 border border-orange-300 text-xs">
            <div class="flex flex-wrap justify-between items-center gap-2 mb-1">
                <h4 class="font-bold text-sm text-orange-800"><i class="fa-solid fa-triangle-exclamation mr-1"></i> ${d.titulo} · ${pctCorr(r.concordantes, r.total)} concordante · ${pctCorr(r.inconsistentes, r.total)} inconsistente</h4>
                <div class="flex gap-2">
                    <button onclick="window.audDescargarCorrelacion('${k}')" class="px-2 py-1 border rounded bg-white hover:bg-slate-50"><i class="fa-solid fa-file-csv text-emerald-700"></i> Descargar (CSV)</button>
                    <button onclick="window.audVerCorrelacion(false)" class="px-2 py-1 border rounded bg-white hover:bg-slate-50">Ocultar</button>
                </div>
            </div>
            <p class="text-[10px] text-slate-600 mb-2">Solo es una alerta de llenado: no afecta el %. ${d.regla}</p>
            <table class="mb-3 text-[11px]"><thead><tr class="text-slate-500"><th class="text-left pr-4">Par</th><th class="text-right pr-4">Elementos</th><th class="text-right pr-4">Concordante</th><th class="text-right pr-4">Inconsistente</th><th class="text-right">${d.thGrupos}</th></tr></thead>
                <tbody>${r.porSufijo.map(x => `<tr class="border-t"><td class="pr-4">${escapeHtml(d.par(x))}</td><td class="text-right pr-4">${nTxt(x.total)}</td><td class="text-right pr-4 text-emerald-700">${pctCorr(x.concordantes, x.total)} (${nTxt(x.concordantes)})</td><td class="text-right pr-4 ${x.inconsistentes ? 'text-red-700 font-semibold' : ''}">${pctCorr(x.inconsistentes, x.total)} (${nTxt(x.inconsistentes)})</td><td class="text-right">${nTxt(x.codigos)}</td></tr>`).join('')}</tbody></table>
            <div class="overflow-y-auto" style="max-height:15rem">${al.map(a => `<p class="py-1 border-t border-orange-200" style="overflow-wrap:anywhere"><b>${escapeHtml(a.codigo)}</b>${a.nombre ? ` · ${escapeHtml(a.nombre)}${a.otrosNombres ? ` <span class="text-slate-500">(+${a.otrosNombres} nombre${a.otrosNombres > 1 ? 's' : ''} más)</span>` : ''}` : ''}${a.sufijo ? ` <span class="text-slate-500">(sufijo _${a.sufijo})</span>` : ''}: ${a.nombres.map((x, i) => `<span class="${x.sin || i ? 'text-red-700' : 'text-emerald-700'}">${escapeHtml(x.nombre)} (${x.n})</span>`).join(' · ')}</p>`).join('')}</div>
        </div>`;
}
const descargarCsv = (filas, nombre) => {
    const blob = new Blob(['\ufeff' + filas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${nombre}_${aud.modelo || 'modelo'}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
// ---- Partida completa: tarjeta con 3 grupos, detalle y CSV ----
const GRUPOS_PC = Object.entries(R.PARTIDA_GRUPOS);
const topFaltas = (faltas, n = 3) => Object.entries(faltas || {}).sort((a, b) => b[1] - a[1]).slice(0, n);
function htmlFilasGruposPC(r) {
    return GRUPOS_PC.map(([g, t]) => {
        const x = r.grupos[g];
        if (!x.total) return `<tr class="border-t text-slate-400"><td class="pr-4">${t}</td><td class="text-right pr-4">0</td><td colspan="3"></td></tr>`;
        return `<tr class="border-t"><td class="pr-4">${t}</td><td class="text-right pr-4">${nTxt(x.total)}</td>
            <td class="text-right pr-4 text-emerald-700">${pctCorr(x.concordantes, x.total)} (${nTxt(x.concordantes)})</td>
            <td class="text-right pr-4 ${x.inconsistentes ? 'text-red-700 font-semibold' : ''}">${pctCorr(x.inconsistentes, x.total)} (${nTxt(x.inconsistentes)})</td>
            <td class="text-slate-600">${topFaltas(x.faltas).map(([p, n]) => `${escapeHtml(p)} (${nTxt(n)})`).join(' · ') || '—'}</td></tr>`;
    }).join('');
}
const theadPC = '<thead><tr class="text-slate-500"><th class="text-left pr-4">Grupo</th><th class="text-right pr-4">Elementos</th><th class="text-right pr-4">Concordante</th><th class="text-right pr-4">Inconsistente</th><th class="text-left">Faltas más comunes</th></tr></thead>';
function htmlTarjetaPartidaCompleta() {
    const d = CONSIST.pcompleta, [, r] = d.datos();
    if (!r || !r.total) return `<p class="mt-2 text-[10px] text-slate-500"><i class="fa-solid fa-circle-info"></i> ${d.titulo}: sin elementos para revisar.</p>`;
    const ok = !r.inconsistentes, abierto = aud.verCorrelacion === 'pcompleta';
    return `<div class="mt-2 p-2 rounded border ${ok ? 'border-emerald-300 bg-emerald-50' : 'border-orange-300 bg-orange-50'} text-xs">
        <div class="flex items-start justify-between gap-2">
            <div class="text-slate-800">
                <p class="font-semibold ${ok ? 'text-emerald-800' : 'text-orange-800'}"><i class="fa-solid ${ok ? 'fa-circle-check' : 'fa-triangle-exclamation'} mr-1"></i>${d.titulo}</p>
                <p><b class="text-emerald-700">${pctCorr(r.concordantes, r.total)} concordante</b> (${nTxt(r.concordantes)}) · <b class="${ok ? '' : 'text-red-700'}">${pctCorr(r.inconsistentes, r.total)} inconsistente</b> (${nTxt(r.inconsistentes)}) · elementos × sufijo revisados: ${nTxt(r.total)}</p>
            </div>
            ${ok ? '' : `<button onclick="window.audVerCorrelacion(${abierto ? 'false' : "'pcompleta'"})" class="px-2 py-0.5 border rounded bg-white hover:bg-slate-50 whitespace-nowrap">${abierto ? 'Ocultar' : 'Ver detalle'}</button>`}
        </div>
        ${htmlBarraCorrelacion(r)}
        <table class="mt-1 text-[11px]">${theadPC}<tbody>${htmlFilasGruposPC(r)}</tbody></table>
        <p class="text-[10px] text-slate-500 mt-1">No afecta el %. Cada elemento se cuenta una vez por sufijo revisado (base hasta ${aud.plantilla.sufijos_max || 0}).</p>
        ${r.sinPar.length ? `<p class="text-[10px] text-slate-500">No se revisan (no están en el archivo): ${[...new Set(r.sinPar)].map(escapeHtml).join(', ')}.</p>` : ''}
    </div>`;
}
function htmlDetallePartidaCompleta() {
    const d = CONSIST.pcompleta, [al, r] = d.datos();
    if (!al.length || !r) return '';
    const fila = (a) => `<p class="py-1 border-t border-orange-200" style="overflow-wrap:anywhere"><b>${escapeHtml(a.codigo)}</b>${a.nombre ? ` · ${escapeHtml(a.nombre)}${a.otrosNombres ? ` <span class="text-slate-500">(+${a.otrosNombres} nombre${a.otrosNombres > 1 ? 's' : ''} más)</span>` : ''}` : ''}${a.sufijo ? ` <span class="text-slate-500">(sufijo _${a.sufijo})</span>` : ''}:
        <span class="text-red-700">${nTxt(a.malos)} de ${nTxt(a.total)} incompletos</span> · ${a.faltas.map(f => `${escapeHtml(f.texto)} (${nTxt(f.n)})`).join(' · ')}</p>`;
    const bloques = GRUPOS_PC.map(([g, t]) => {
        const xs = al.filter(a => a.grupo === g);
        if (!xs.length) return '';
        const x = r.grupos[g];
        return `<div class="mb-3"><p class="font-semibold text-slate-800 mb-1">${t} · ${pctCorr(x.inconsistentes, x.total)} inconsistente (${nTxt(x.inconsistentes)} de ${nTxt(x.total)})</p>
            <p class="text-[10px] text-slate-600 mb-1">Faltas por parámetro: ${topFaltas(x.faltas, 20).map(([p, n]) => `<b>${escapeHtml(p)}</b> ${nTxt(n)}`).join(' · ')}</p>
            <div class="overflow-y-auto" style="max-height:15rem">${xs.map(fila).join('')}</div></div>`;
    }).join('');
    return `
        <div id="aud-consist-pcompleta" class="card mb-4 p-4 border border-orange-300 text-xs">
            <div class="flex flex-wrap justify-between items-center gap-2 mb-1">
                <h4 class="font-bold text-sm text-orange-800"><i class="fa-solid fa-triangle-exclamation mr-1"></i> ${d.titulo} · ${pctCorr(r.concordantes, r.total)} concordante · ${pctCorr(r.inconsistentes, r.total)} inconsistente</h4>
                <div class="flex gap-2">
                    <button onclick="window.audDescargarCorrelacion('pcompleta')" class="px-2 py-1 border rounded bg-white hover:bg-slate-50"><i class="fa-solid fa-file-csv text-emerald-700"></i> Descargar (CSV)</button>
                    <button onclick="window.audVerCorrelacion(false)" class="px-2 py-1 border rounded bg-white hover:bg-slate-50">Ocultar</button>
                </div>
            </div>
            <p class="text-[10px] text-slate-600 mb-2">Solo es una alerta de llenado: no afecta el %. ${d.regla}</p>
            ${bloques}
        </div>`;
}
function csvPartidaCompleta() {
    const [al] = CONSIST.pcompleta.datos();
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const filas = [['Grupo', 'Sufijo', 'Código de partida', 'Nombre de partida', 'Elementos', 'Incompletos', 'Falta', 'Elementos con esa falta'].map(q).join(',')];
    al.forEach(a => a.faltas.forEach(f => filas.push([R.PARTIDA_GRUPOS[a.grupo], a.sufijo || '', a.codigo, a.nombre, a.total, a.malos, f.texto, f.n].map(q).join(','))));
    descargarCsv(filas, CONSIST.pcompleta.archivo);
}
window.audDescargarCorrelacion = (k = 'partida') => {
    if (CONSIST[k].csv) return CONSIST[k].csv();
    const d = CONSIST[k], [al] = d.datos();
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const filas = [[d.colA, ...(d.colN ? [d.colN] : []), 'Sufijo', d.colB, 'Elementos', 'Más repetido'].map(q).join(',')];
    al.forEach(a => a.nombres.forEach((x, i) => filas.push([a.codigo, ...(d.colN ? [a.nombre || ''] : []), a.sufijo || '', x.nombre, x.n, i === 0 && !x.sin ? 'sí' : 'no'].map(q).join(','))));
    const blob = new Blob(['﻿' + filas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${d.archivo}_${aud.modelo || 'modelo'}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

function htmlTablaParametros() {
    const ps = filasTabla();
    if (!ps.length) return '<p class="text-xs text-slate-400">Sin datos.</p>';
    const esG = aud.tablaTipo !== 'cobie';
    let mostrar = esG ? ps.filter(p => p.evaluado || p.sufijo <= Math.max(aud.plantilla.sufijos_max, 0) || p.sufijo === 0 || p.sufijo === aud.plantilla.sufijos_max + 1) : [...ps];
    const o = aud.orden;
    if (o) mostrar = mostrar.map((p, i) => [p, i]).sort((a, b) => {
        const va = valorOrden(a[0], o.k, esG), vb = valorOrden(b[0], o.k, esG);
        const c = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), 'es', { numeric: true });
        return c * o.dir || a[1] - b[1];
    }).map(x => x[0]);
    aud.filasVisibles = mostrar.map(p => p.col);
    const sf = selFilas();
    const todas = mostrar.length && mostrar.every(p => sf.has(p.col));
    const anchos = anchosTabla(aud.tablaTipo);
    const cab = ['', 'Evaluar', 'Parámetro', esG ? 'Área' : 'Grupo', 'Regla', 'Cumple', 'Cumplen', 'Criterios', 'Fuera', 'Fallan'];
    const flecha = (i) => o && COLS_ORDEN[i] === o.k ? (o.dir === 1 ? ' ▲' : ' ▼') : '';
    const th = (t, i) => i === 0
        ? `<th class="p-1.5 relative"><input type="checkbox" title="Seleccionar todas" ${todas ? 'checked' : ''} onchange="window.audSelTodas(this.checked)"></th>`
        : `<th class="p-1.5 relative select-none ${i === 6 || i >= 8 ? 'text-right' : ''} ${COLS_ORDEN[i] ? 'cursor-pointer hover:text-sky-700' : ''}" ${COLS_ORDEN[i] ? `onclick="window.audOrden(${i})" title="Ordenar (clic: ascendente, otro clic: descendente, otro: original)"` : ''}>${t}${flecha(i)}<span class="aud-resizer" title="Arrastra para cambiar el ancho (doble clic: ancho por defecto)" onclick="event.stopPropagation()" onmousedown="window.audAnchoInicio(event, ${i})" ondblclick="window.audAnchoReset(${i})"></span></th>`;
    return `
        ${htmlBarraLote()}
        <div data-scroll-key="param-${aud.tablaTipo === 'cobie' ? 'cobie' : 'gest'}" class="overflow-x-auto max-h-[480px] overflow-y-auto border rounded">
        <table id="aud-tabla-param" class="text-xs" style="table-layout:fixed;width:${anchos.reduce((a, b) => a + b, 0)}px">
            <colgroup>${anchos.map(w => `<col style="width:${w}px">`).join('')}</colgroup>
            <thead class="sticky top-0 z-10 bg-white dark:bg-slate-800"><tr class="text-left">${cab.map(th).join('')}</tr></thead>
            <tbody>
            ${mostrar.map(p => {
                const sel = aud.sel && aud.sel.col === p.col && aud.sel.tipo === aud.tablaTipo;
                const regla = textoRegla(p, esG);
                const fuera = p.fuera ? R.ESPECIALES.filter(e => p.fuera[e.id]).map(e => `${e.texto}: ${p.fuera[e.id]}`).join(' · ') : '';
                const enc = encodeURIComponent(p.col);
                return `<tr class="border-t align-top ${sel ? 'bg-amber-50' : sf.has(p.col) ? 'bg-sky-50' : 'hover:bg-slate-50'} ${p.evaluado ? '' : 'text-slate-400'} cursor-pointer" onclick="window.audSel('${enc}')">
                    <td class="p-1.5" onclick="event.stopPropagation()"><input type="checkbox" title="Seleccionar para cambiar criterios" ${sf.has(p.col) ? 'checked' : ''} onchange="window.audSelFila('${enc}', this.checked)"></td>
                    <td class="p-1.5" onclick="event.stopPropagation()"><input type="checkbox" title="Evaluar" ${p.evaluado ? 'checked' : ''} onchange="window.audToggle('${enc}')"></td>
                    <td class="p-1.5 font-medium" title="${escapeHtml(p.col)}">${escapeHtml(nombreParam(p))}</td>
                    <td class="p-1.5">${escapeHtml(esG ? R.NOMBRE_AREA[p.area] : (p.grupo === 'COBIE' ? 'COBie' : 'Uniclass'))}</td>
                    <td class="p-1.5 text-[10px]" title="${escapeHtml(p.evaluado ? regla : p.motivoNoEval)}">${escapeHtml(p.evaluado ? regla : p.motivoNoEval)}</td>
                    <td class="p-1.5">${p.evaluado ? `<span class="inline-block w-24 h-2.5 bg-slate-100 rounded align-middle"><span class="block h-2.5 rounded" style="width:${((p.pct || 0) * 100).toFixed(1)}%;background:${colorTema('--chart-bar-1', '#0284c7')}"></span></span> ${pctTxt(p.pct)}` : '–'}</td>
                    <td class="p-1.5 text-right">${p.evaluado ? p.cumple.toLocaleString('es-PE') + ' / ' + p.total.toLocaleString('es-PE') : ''}</td>
                    <td class="p-1.5 aud-celda-criterios" onclick="event.stopPropagation()">${resumenCriterios(p)}</td>
                    <td class="p-1.5 text-right" title="${escapeHtml(fuera || 'Fuera del cálculo (no cuentan en el denominador)')}">${p.evaluado && p.excl ? p.excl.toLocaleString('es-PE') : ''}</td>
                    <td class="p-1.5 text-right ${p.nFallas ? 'text-red-600 font-semibold' : ''}">${p.evaluado ? p.nFallas.toLocaleString('es-PE') : ''}</td>
                </tr>`;
            }).join('')}
            </tbody>
        </table></div>`;
}

function htmlFallas() {
    if (!aud.sel) return '';
    const p = filasTabla().find(x => x.col === aud.sel.col);
    if (!p || !p.evaluado) return '';
    if (!p.nFallas) return `<p class="text-xs text-emerald-700 mt-3">✓ ${escapeHtml(nombreParam(p))}: todos los elementos evaluados cumplen.</p>`;
    const resumen = new Map();
    p.fallas.forEach(f => { const k = `${f.motivo} · ${f.valor || 'vacío'}`; resumen.set(k, (resumen.get(k) || 0) + 1); });
    return `
        <div class="mt-3">
            <div class="flex flex-wrap justify-between items-center gap-2 mb-1">
                <h5 class="font-semibold text-xs text-slate-800">Elementos que fallan · ${escapeHtml(nombreParam(p))} (${p.nFallas.toLocaleString('es-PE')})</h5>
                <button onclick="window.audDescargarFallas()" class="text-xs px-2 py-1 border rounded hover:bg-slate-50"><i class="fa-solid fa-file-csv text-emerald-700"></i> Descargar todas (CSV)</button>
            </div>
            <p class="text-[10px] text-slate-500 mb-1">Más frecuentes${p.fallas.length < p.nFallas ? ` (en los primeros ${p.fallas.length})` : ''}: ${[...resumen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${escapeHtml(k)} (${n})`).join(' · ')}</p>
            <div data-scroll-key="fallas" data-scroll-sig="${escapeHtml(p.col)}" class="overflow-x-auto max-h-64 overflow-y-auto border rounded">
            <table class="w-full text-xs"><thead class="sticky top-0"><tr class="text-left"><th class="p-1.5">ID</th><th class="p-1.5">Categoría</th><th class="p-1.5">Familia</th><th class="p-1.5">Tipo</th><th class="p-1.5">Valor</th><th class="p-1.5">Motivo</th></tr></thead>
            <tbody>${p.fallas.slice(0, 100).map(f => `<tr class="border-t"><td class="p-1.5">${escapeHtml(f.id)}</td><td class="p-1.5">${escapeHtml(f.categoria)}</td><td class="p-1.5">${escapeHtml(f.familia)}</td><td class="p-1.5">${escapeHtml(f.tipo)}</td><td class="p-1.5">${f.valor ? escapeHtml(f.valor) : '<i class="text-slate-400">vacío</i>'}</td><td class="p-1.5 text-red-600">${escapeHtml(f.motivo)}</td></tr>`).join('')}</tbody></table></div>
            ${p.nFallas > 100 ? `<p class="text-[10px] text-slate-500 mt-1">Se muestran 100; descarga el CSV para verlos todos.</p>` : ''}
        </div>`;
}

window.audTabla = (t) => { aud.tablaTipo = t; aud.sel = null; aud.orden = null; aud.criterioAbierto = null; selFilas().clear(); dibujar(); };
window.audSel = (col) => { col = decodeURIComponent(col); aud.sel = (aud.sel?.col === col && aud.sel?.tipo === aud.tablaTipo) ? null : { col, tipo: aud.tablaTipo }; dibujar(); };

window.audToggle = (col) => {
    col = decodeURIComponent(col);
    const p = filasTabla().find(x => x.col === col);
    if (!p) return;
    const pl = aud.plantilla;
    const quitar = (arr, v) => { const i = arr.indexOf(v); if (i >= 0) arr.splice(i, 1); };
    if (p.evaluado) {
        if (aud.tablaTipo !== 'cobie' && p.sufijo === 0 && pl.activar.includes(p.base)) quitar(pl.activar, p.base);
        else if (pl.forzar.includes(col)) quitar(pl.forzar, col);
        else pl.desactivar.push(col);
    } else if (p.motivoNoEval === 'desmarcado') quitar(pl.desactivar, col);
    else if (p.motivoNoEval === 'no se evalúa por defecto') pl.activar.push(p.base);
    else if (p.motivoNoEval.startsWith('sufijo mayor')) pl.sufijos_max = p.sufijo;
    else if (p.motivoNoEval.startsWith('columna vacía')) pl.forzar.push(col);
    aud.plantillaTocada = true;
    aud.plantillaOrigen = aud.plantillaOrigen.replace(/ \(modificada\)$/, '') + ' (modificada)';
    recalcular(); dibujar();
};

window.audPlantilla = (k, v) => {
    aud.plantilla[k] = k === 'sufijos_max' ? parseInt(v, 10) : v;
    aud.plantillaTocada = true;
    aud.plantillaOrigen = aud.plantillaOrigen.replace(/ \(modificada\)$/, '') + ' (modificada)';
    recalcular(); dibujar();
};

window.audCargarPlantilla = (v) => {
    if (!v) return;
    if (v === '__ultima') { aplicarUltimaPlantilla(); aud.plantillaTocada = false; }
    else if (v === '__defecto') { aud.plantilla = R.plantillaCompleta(); aud.plantillaOrigen = 'Por defecto'; aud.plantillaTocada = true; }
    else {
        const p = cache.plantillas.find(x => String(x.id) === String(v));
        if (p) {
            aud.plantilla = R.plantillaCompleta(p.config); aud.plantillaOrigen = 'Plantilla: ' + p.nombre; aud.plantillaTocada = true;
            // La plantilla también trae la subcontrata auditada (si se guardó con una).
            const sub = String(p.config?.subcontrata || '').trim();
            if (sub && sub !== aud.subcontrata) { aud.subcontrata = sub; completarDatosModelo(); }
            if (p.config?.sub_filtro != null) aud.subFiltro = String(p.config.sub_filtro);
            else if (sub) aud.subFiltro = subEnCsv(sub) ?? sub;   // plantillas anteriores: una sola subcontrata para todo
        }
    }
    recalcular(); dibujar();
};

// Lo que se guarda en una plantilla: las reglas + la subcontrata auditada (el bloque manual va en cada resultado).
const configPlantilla = () => ({ ...structuredClone(aud.plantilla), subcontrata: (aud.subcontrata || '').trim(), sub_filtro: (aud.subFiltro || '').trim() });

window.audGuardarPlantilla = async () => {
    const nombre = document.getElementById('aud-nombre-plantilla')?.value.trim();
    if (!nombre) { toast('Escribe un nombre o etiqueta para la plantilla.'); return; }
    const { error } = await supabaseClient.from('auditoria_plantillas')
        .upsert({ nombre, config: configPlantilla(), actualizado_en: new Date().toISOString() }, { onConflict: 'nombre' });
    if (error) { toast('No se pudo guardar la plantilla: ' + error.message); return; }
    const { data } = await supabaseClient.from('auditoria_plantillas').select('*').order('nombre');
    cache.plantillas = data || [];
    aud.plantillaOrigen = 'Plantilla: ' + nombre;
    toast('Plantilla guardada');
    dibujar();
};

window.audActualizarPlantilla = async (id) => {
    const p = cache.plantillas.find(x => x.id === id);
    if (!p || !aud) return;
    if (!confirm(`¿Actualizar la plantilla "${p.nombre}" con la configuración actual (subcontrata para guardar y para filtrar, sufijos, filtro, casillas y criterios)?`)) return;
    const config = configPlantilla();
    const { error } = await supabaseClient.from('auditoria_plantillas')
        .update({ config, actualizado_en: new Date().toISOString() }).eq('id', id);
    if (error) { toast('No se pudo actualizar la plantilla: ' + error.message); return; }
    p.config = config;
    aud.plantillaOrigen = 'Plantilla: ' + p.nombre;
    toast('Plantilla actualizada');
    dibujar();
};

window.audCampo = (k, v) => {
    if (k === 'valorizado') aud.valorizado = v === '' ? null : Math.max(0, Math.min(100, Number(v))) / 100;
    else aud[k] = v;
    if (k === 'nombreJuntos') { aud.nombreJuntos = R.codigoModelo(v); aud.modelo = aud.nombreJuntos; }
    if (k === 'modelo' || k === 'nombreJuntos') cambioDeModelo();
    if (k === 'subcontrata') {
        // Mismo nombre que uno del historial con otra escritura → se usa el del historial (evita duplicados).
        aud.subcontrata = subHistorial(v) ?? String(v || '').trim();
        if (!aud.subcontrata || subHistorial(aud.subcontrata)) aud.subEscribir = false;
        const enCsv = subEnCsv(aud.subcontrata);
        if (enCsv != null) aud.subFiltro = enCsv;
        if (!aud.addin?.length && aud.addinHermano) { aud.addinMarcas = {}; aud.addinHermano = null; }
        completarDatosModelo(); if (!aud.plantillaTocada) aplicarUltimaPlantilla();
    }
    if (k === 'semanaOpcion' && !aud.addin?.length && (aud.addinHermano || !Object.keys(aud.addinMarcas || {}).length)) { aud.addinMarcas = {}; copiarAddinHermano(); }
    if (['modelo', 'nombreJuntos', 'subcontrata', 'subFiltro'].includes(k)) recalcular();
    dibujar();
};

window.audManual = (id, v) => {
    if (!aud.manual) aud.manual = {};
    aud.manualTocado = true;
    const m = aud.addinMarcas?.[id];
    if (m?.origen === 'addin') aud.addinMarcas[id] = { ...m, origen: 'editado' };
    else if (m?.origen === 'sinDatos') delete aud.addinMarcas[id];
    if (v === '' || v == null) delete aud.manual[id];
    else aud.manual[id] = Math.max(0, Math.min(100, Number(v))) / 100;
    dibujar();
};

window.audDescargarFallas = () => {
    if (!aud.sel) return;
    const listas = cache.config?.listas || {};
    const opts = { modelo: modeloFiltro(), subcontrata: aud.subFiltro || '', plantilla: aud.plantilla, listas, maxFallas: Infinity };
    const ev = aud.sel.tipo === 'cobie' ? R.evaluarCobie(archivo('cobie').csv, opts) : R.evaluarGestion(archivo('gestion').csv, opts);
    const p = ev.params.find(x => x.col === aud.sel.col);
    if (!p) return;
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const csv = '﻿' + ['ID,Categoría,Familia,Tipo,Parámetro,Valor,Motivo', ...p.fallas.map(f => [f.id, f.categoria, f.familia, f.tipo, p.col, f.valor, f.motivo].map(q).join(','))].join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `Fallas_${idSeguro(aud.modelo)}_${idSeguro(p.col)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

// ---- Borradores ----
async function guardarBorrador(silencioso = false) {
    if (!aud) return;
    const archivos = [];
    for (const a of aud.archivos) {
        const z = await comprimir(a.texto);
        archivos.push({ tipo: a.tipo, nombre: a.nombre, fecha: a.fecha, b64: z.b64, gz: z.gz, ...(a.fuente ? { fuente: a.fuente } : {}) });
    }
    const estado = {
        archivos: aud.archivos.map(a => a.nombre), especialidad: aud.especialidad, descripcion: aud.descripcion, plantilla: aud.plantilla,
        plantillaOrigen: aud.plantillaOrigen, plantillaTocada: !!aud.plantillaTocada, manual: aud.manual, manualTocado: !!aud.manualTocado, manualOrigen: aud.manualOrigen,
        valorizado: aud.valorizado, observaciones: aud.observaciones, semanaOpcion: aud.semanaOpcion, subFiltro: aud.subFiltro ?? '',
        addin: aud.addin || [], addinMarcas: aud.addinMarcas || {}, addinHermano: aud.addinHermano || null,
        juntos: !!aud.juntos, nombreJuntos: aud.nombreJuntos || ''
    };
    const fila = { modelo: aud.modelo, subcontrata: aud.subcontrata, archivos, estado, actualizado_en: new Date().toISOString() };
    let res;
    if (aud.borradorId) res = await supabaseClient.from('auditoria_borradores').update(fila).eq('id', aud.borradorId).select('id').maybeSingle();
    else res = await supabaseClient.from('auditoria_borradores').insert(fila).select('id').maybeSingle();
    if (res.error) { toast('No se pudo guardar el borrador: ' + res.error.message); return false; }
    if (res.data?.id) aud.borradorId = res.data.id;
    await refrescarBorradores();
    if (!silencioso) toast('Borrador guardado');
    return true;
}

async function refrescarBorradores() {
    const { data } = await supabaseClient.from('auditoria_borradores')
        .select('id, modelo, subcontrata, estado, creado_por, creado_en, actualizado_en').order('actualizado_en', { ascending: false });
    cache.borradores = data || [];
}

window.audGuardarBorrador = async () => { await guardarBorrador(false); dibujar(); };
window.audSalir = async () => { await guardarBorrador(true); aud = null; dibujar(); };

window.audContinuar = async (id) => {
    if (ocupado) return;
    ocupado = true;
    try {
        const { data, error } = await supabaseClient.from('auditoria_borradores').select('*').eq('id', id).maybeSingle();
        if (error || !data) { toast('No se encontró el borrador.'); return; }
        await cargar(true);   // datos del modelo y última auditoría al día
        const a = nuevaAuditoria();
        a.borradorId = data.id;
        for (const f of data.archivos || []) {
            const texto = await descomprimir(f);
            a.archivos.push({ tipo: f.tipo, nombre: f.nombre, fecha: f.fecha, texto, csv: R.parseCSV(texto), ...(f.fuente ? { fuente: f.fuente } : {}) });
        }
        const e = data.estado || {};
        Object.assign(a, { modelo: data.modelo || '', subcontrata: data.subcontrata || '', especialidad: e.especialidad || '', descripcion: e.descripcion || '',
            plantilla: R.plantillaCompleta(e.plantilla), plantillaOrigen: e.plantillaOrigen || 'Por defecto', plantillaTocada: e.plantillaTocada ?? true,
            manual: e.manual ?? null, manualTocado: !!e.manualTocado, manualOrigen: e.manualOrigen || '', valorizado: e.valorizado ?? null, observaciones: e.observaciones || '', semanaOpcion: e.semanaOpcion || 'archivo',
            subFiltro: e.subFiltro ?? data.subcontrata ?? null, addin: e.addin || [], addinMarcas: e.addinMarcas || {}, addinHermano: e.addinHermano || null,
            juntos: !!e.juntos, nombreJuntos: e.nombreJuntos || '' });
        aud = a;
        prepararModelo();
        recalcular();
    } catch (err) {
        toast('No se pudo abrir el borrador: ' + err.message);
    } finally { ocupado = false; dibujar(); }
};

window.audDescartar = async (id) => {
    if (!confirm('¿Descartar esta auditoría? Se borra el CSV y no se guarda ningún resultado.')) return;
    if (id) {
        const { error } = await supabaseClient.from('auditoria_borradores').delete().eq('id', id);
        if (error) { toast('No se pudo descartar: ' + error.message); return; }
    }
    if (aud && (!id || aud.borradorId === id)) aud = null;
    await refrescarBorradores();
    dibujar();
};

window.audValidar = async () => {
    if (!aud || ocupado) return;
    if (!aud.modelo) { toast('Falta el modelo.'); return; }
    const { fecha, semana } = semanaElegida();
    const sub = (aud.subcontrata || '').trim();
    const existe = cache.resultados.find(r => r.semana === semana && r.modelo === aud.modelo && r.subcontrata === sub);
    if (!confirm(`Guardar el resultado de ${aud.modelo}${sub ? ' · ' + sub : ''} en ${sem(semana)}?${textoAlcance() ? `\nSe audita: ${textoAlcance()}${aud.juntos ? '' : ' (los otros vínculos NO entran)'}.` : ''}${existe ? '\nReemplaza el resultado que ya existe en esa semana.' : ''}\n${aud.archivos.some(a => a.fuente) ? 'La tabla del .glb' : 'El CSV'} se borrará.`)) return;
    ocupado = true;
    try {
        const base = R.armarResultado({ gest: aud.gest, cobie: aud.cobie, manual: valoresManuales(), pesos: cache.config?.pesos || {} });
        const fila = {
            ...base, semana, fecha, modelo: aud.modelo, subcontrata: sub,
            especialidad: aud.especialidad?.trim() || null, descripcion: aud.descripcion?.trim() || null,
            pct_valorizado_acum: aud.valorizado, config: { ...aud.plantilla, sub_filtro: (aud.subFiltro || '').trim(), ...(aud.archivos.find(a => a.fuente) ? { fuente: aud.archivos.find(a => a.fuente).fuente } : {}), ...(addinParaGuardar() ? { addin: addinParaGuardar() } : {}) }, observaciones: aud.observaciones?.trim() || null,
            origen: 'csv', auditado_por: state.currentUser?.id || null, auditado_en: new Date().toISOString()
        };
        const { error } = await supabaseClient.from('auditoria_resultados').upsert(fila, { onConflict: 'semana,modelo,subcontrata' });
        if (error) { toast('No se pudo guardar: ' + error.message); return; }
        if (aud.especialidad || aud.descripcion) {
            await supabaseClient.from('auditoria_modelos').upsert({ codigo: aud.modelo, especialidad: aud.especialidad?.trim() || null, descripcion: aud.descripcion?.trim() || null, actualizado_en: new Date().toISOString() }, { onConflict: 'codigo' });
        }
        // Tabla N/C por categoría: solo se conserva la última revisión de cada modelo + subcontrata.
        let avisoNC = '';
        if (aud.matrizNC && (aud.matrizNC.gestion || aud.matrizNC.cobie)) {
            const { data: okNC, error: eNC } = await supabaseClient.rpc('auditoria_guardar_nc', { p_modelo: aud.modelo, p_subcontrata: sub, p_semana: semana, p_fecha: fecha, p_matriz: matrizNCParaGuardar(aud.matrizNC) });
            if (eNC) avisoNC = ' (la tabla N/C no se guardó: falta ejecutar sql/025_auditoria_nc_categorias.sql)';
            else if (okNC === false) avisoNC = ' (la tabla N/C guardada es de una semana más nueva y se conserva)';
        }
        if (aud.borradorId) await supabaseClient.from('auditoria_borradores').delete().eq('id', aud.borradorId);
        toast(`Resultado guardado en ${sem(semana)}${avisoNC}`);
        filtro = { ...filtro, semana, modelo: aud.modelo, subcontrata: sub || '', especialidad: '' };
        aud = null;
        await cargar(true);
        filtro.semana = semana;
        vista = 'estatus';
    } finally { ocupado = false; dibujar(); }
};

// ---------------------------------------------------------------------
// Vista: Configuración
// ---------------------------------------------------------------------
// Configuración bloqueada por defecto: cada tarjeta se habilita con su lápiz.
let editandoCfg = { pesos: false, listas: false, modelos: false };
window.audEditarCfg = (k, on) => { editandoCfg[k] = on; dibujar(); };
const btnLapiz = (k, txt) => `<button onclick="window.audEditarCfg('${k}', true)" class="text-[11px] px-2 py-1 border rounded hover:bg-slate-50 whitespace-nowrap"><i class="fa-solid fa-pen mr-1"></i>${txt}</button>`;
const btnsGuardar = (k, fn) => `<div class="flex gap-2 mt-2"><button onclick="${fn}" class="px-4 py-1.5 bg-sky-600 text-white hover:bg-sky-700 rounded font-semibold"><i class="fa-solid fa-floppy-disk mr-1"></i>Guardar</button>
    <button onclick="window.audEditarCfg('${k}', false)" class="px-3 py-1.5 border rounded hover:bg-slate-50">Cancelar</button></div>`;
const cabCfg = (titulo, lapiz) => `<div class="flex items-start justify-between gap-2 mb-1"><h4 class="font-bold text-sm text-slate-800">${titulo}</h4>${lapiz || ''}</div>`;

function htmlFilaPlantillaCfg(p) {
    return `<tr class="border-t"><td class="p-1.5 font-medium">${escapeHtml(p.nombre)}</td>
        <td class="p-1.5 text-slate-500">${p.config?.subcontrata ? `${escapeHtml(p.config.subcontrata)} · ` : ''}${p.config?.filtrar_subcontrata && p.config?.sub_filtro != null ? `filtro: ${escapeHtml(p.config.sub_filtro || '(sin subcontrata)')} · ` : ''}sufijos hasta _${p.config?.sufijos_max || 0}${p.config?.filtrar_subcontrata ? ' · filtra subcontrata' : ''}${(p.config?.desactivar || []).length ? ` · ${(p.config.desactivar).length} desmarcados` : ''}${(p.config?.activar || []).length ? ` · +${p.config.activar.join(', ')}` : ''}</td>
        <td class="p-1.5 text-right">${puedeAuditar() ? `<button onclick="window.audEliminarPlantilla(${p.id})" class="text-red-600" title="Eliminar plantilla"><i class="fa-solid fa-trash-can"></i></button>` : ''}</td></tr>`;
}

function htmlConfig() {
    const pesos = cache.config?.pesos || {};
    const listas = cache.config?.listas || {};
    const puedePesos = esAdmin();
    const editar = puedePesos && editandoCfg.pesos;
    const editarL = puedePesos && editandoCfg.listas;
    const editarM = puedeAuditar() && editandoCfg.modelos;
    const suma = R.sumaPesos(pesos);
    return `
        <div class="grid lg:grid-cols-2 gap-4">
            <div class="card p-4 text-xs">
                ${cabCfg('Pesos del % ponderado', puedePesos && !editar ? btnLapiz('pesos', 'Editar pesos') : '')}
                <p class="text-[10px] text-slate-500 mb-2">Mismos pesos del Excel "Resumen general". ${editar ? 'Deben sumar 100 %.' : puedePesos ? 'Bloqueado: usa el lápiz para editar.' : 'Solo un administrador los edita.'}</p>
                ${R.BLOQUES.map(b => `<h5 class="font-semibold text-slate-700 mt-2">${escapeHtml(b.nombre)} <span class="text-slate-400 font-normal">${(b.items.reduce((a, it) => a + (Number(pesos[it.id]) || 0), 0) * 100).toFixed(0)} %</span></h5>
                    ${b.items.map(it => `<label class="flex items-center justify-between gap-2 mb-0.5"><span class="text-slate-600">${escapeHtml(it.nombre)}</span>
                        <input type="number" step="0.5" min="0" max="100" data-peso="${it.id}" value="${+((Number(pesos[it.id]) || 0) * 100).toFixed(2)}" ${editar ? '' : 'disabled'} class="w-20 border rounded px-1 py-0.5 text-right"></label>`).join('')}`).join('')}
                <p class="mt-2 font-semibold ${Math.abs(suma - 1) > 0.0001 ? 'text-red-600' : 'text-emerald-700'}">Suma actual: ${(suma * 100).toFixed(2)} %</p>
                ${editar ? `${btnsGuardar('pesos', 'window.audGuardarPesos()')}
                    <p class="text-[10px] text-slate-500 mt-1">Los resultados ya guardados no se recalculan.</p>` : ''}
            </div>
            <div class="card p-4 text-xs">
                ${cabCfg('Listas de validación', puedePesos && !editarL ? btnLapiz('listas', 'Editar parámetros de validación') : '')}
                <p class="text-[10px] text-slate-500 mb-2">Un valor por línea. Se compara sin distinguir mayúsculas ni espacios extra. ${editarL ? '' : puedePesos ? 'Bloqueado: usa el lápiz para editar.' : 'Solo un administrador las edita.'}</p>
                ${Object.keys(R.NOMBRE_LISTA).map(k => `<label class="block mb-2"><span class="font-semibold text-slate-700">${R.NOMBRE_LISTA[k]}</span> <span class="text-slate-400">(${(listas[k] || []).length})</span>
                    <textarea data-lista="${k}" rows="4" ${editarL ? '' : 'disabled'} class="w-full border rounded px-2 py-1 font-mono text-[11px]">${escapeHtml((listas[k] || []).join('\n'))}</textarea></label>`).join('')}
                ${editarL ? btnsGuardar('listas', 'window.audGuardarListas()') : ''}
            </div>
            <div class="card p-4 text-xs">
                <h4 class="font-bold text-sm text-slate-800 mb-1">Plantillas de auditoría</h4>
                <p class="text-[10px] text-slate-500 mb-2">Pasos guardados por etiqueta: parámetros evaluados, sufijos, filtro por subcontrata y criterios. Se crean y actualizan al auditar un CSV.</p>
                ${cache.plantillas.length ? `<table class="w-full"><tbody>${cache.plantillas.map(p => htmlFilaPlantillaCfg(p)).join('')}</tbody></table>` : '<p class="text-slate-400">Aún no hay plantillas guardadas.</p>'}
            </div>
            <div class="card p-4 text-xs">
                ${cabCfg('Modelos (especialidad y descripción)', puedeAuditar() && !editarM && cache.modelos.length ? btnLapiz('modelos', 'Editar modelos') : '')}
                <p class="text-[10px] text-slate-500 mb-2">Se llena al validar o al importar el historial. ${puedeAuditar() && !editarM ? 'Bloqueado: usa el lápiz para corregirlos.' : ''}</p>
                <div class="max-h-72 overflow-y-auto"><table class="w-full"><tbody>
                    ${cache.modelos.map(m => `<tr class="border-t"><td class="p-1 whitespace-nowrap">${escapeHtml(m.codigo)}</td>
                        <td class="p-1"><input data-mod-esp="${escapeHtml(m.codigo)}" value="${escapeHtml(m.especialidad || '')}" ${editarM ? '' : 'disabled'} class="w-28 border rounded px-1"></td>
                        <td class="p-1"><input data-mod-desc="${escapeHtml(m.codigo)}" value="${escapeHtml(m.descripcion || '')}" ${editarM ? '' : 'disabled'} class="w-full border rounded px-1"></td></tr>`).join('') || '<tr><td class="text-slate-400">Sin modelos aún.</td></tr>'}
                </tbody></table></div>
                ${editarM && cache.modelos.length ? btnsGuardar('modelos', 'window.audGuardarModelos()') : ''}
            </div>
            ${esAdmin() ? `<div class="card p-4 text-xs lg:col-span-2">
                <h4 class="font-bold text-sm text-slate-800 mb-1">Importar historial desde el Excel "Resumen general"</h4>
                <p class="text-[10px] text-slate-500 mb-2">Lee las hojas <b>ESTATUS FASE 05</b>, <b>Param-Gestión</b> y <b>COBie-Uniclass</b> y guarda cada fila (semana + modelo + subcontrata) con los porcentajes ya calculados en el Excel. También llena la especialidad y descripción de cada modelo. No reemplaza resultados auditados en la web.</p>
                <label class="inline-flex items-center gap-2 px-3 py-1.5 border rounded cursor-pointer hover:bg-slate-50"><i class="fa-solid fa-file-excel text-emerald-700"></i> Elegir Excel
                    <input type="file" accept=".xlsx,.xlsm" class="hidden" onchange="window.audLeerHistorial(this.files[0])"></label>
                <div id="aud-historial">${htmlHistorialPrevio()}</div>
            </div>` : ''}
        </div>`;
}

window.audGuardarPesos = async () => {
    const pesos = { ...(cache.config?.pesos || {}) };
    document.querySelectorAll('[data-peso]').forEach(i => { pesos[i.dataset.peso] = Math.max(0, Number(i.value) || 0) / 100; });
    const s = R.sumaPesos(pesos);
    if (Math.abs(s - 1) > 0.0001 && !confirm(`Los pesos suman ${(s * 100).toFixed(2)} % (deberían sumar 100 %). ¿Guardar igual?`)) return;
    const { error } = await supabaseClient.from('auditoria_config').update({ pesos, actualizado_en: new Date().toISOString(), actualizado_por: state.currentUser?.id || null }).eq('id', 1);
    if (error) { toast('No se pudo guardar: ' + error.message); return; }
    cache.config.pesos = pesos; editandoCfg.pesos = false; toast('Pesos guardados'); dibujar();
};

window.audGuardarListas = async () => {
    const listas = { ...(cache.config?.listas || {}) };
    document.querySelectorAll('[data-lista]').forEach(t => { listas[t.dataset.lista] = t.value.split('\n').map(x => x.trim()).filter(Boolean); });
    const { error } = await supabaseClient.from('auditoria_config').update({ listas, actualizado_en: new Date().toISOString(), actualizado_por: state.currentUser?.id || null }).eq('id', 1);
    if (error) { toast('No se pudo guardar: ' + error.message); return; }
    cache.config.listas = listas; editandoCfg.listas = false; toast('Listas guardadas'); dibujar();
};

window.audEliminarPlantilla = async (id) => {
    const p = cache.plantillas.find(x => x.id === id);
    if (!p || !confirm(`¿Eliminar la plantilla "${p.nombre}"?`)) return;
    const { error } = await supabaseClient.from('auditoria_plantillas').delete().eq('id', id);
    if (error) { toast('No se pudo eliminar: ' + error.message); return; }
    cache.plantillas = cache.plantillas.filter(x => x.id !== id);
    if (aud && aud.plantillaOrigen === 'Plantilla: ' + p.nombre) aud.plantillaOrigen += ' (eliminada)';
    dibujar();
};

window.audGuardarModelos = async () => {
    const filas = cache.modelos.map(m => ({
        codigo: m.codigo,
        especialidad: document.querySelector(`[data-mod-esp="${CSS.escape(m.codigo)}"]`)?.value.trim() || null,
        descripcion: document.querySelector(`[data-mod-desc="${CSS.escape(m.codigo)}"]`)?.value.trim() || null,
        actualizado_en: new Date().toISOString()
    })).filter(f => { const m = modeloInfo(f.codigo); return (m.especialidad || null) !== f.especialidad || (m.descripcion || null) !== f.descripcion; });
    if (!filas.length) { editandoCfg.modelos = false; toast('No hay cambios'); dibujar(); return; }
    const { error } = await supabaseClient.from('auditoria_modelos').upsert(filas, { onConflict: 'codigo' });
    if (error) { toast('No se pudo guardar: ' + error.message); return; }
    editandoCfg.modelos = false;
    toast(`${filas.length} modelo(s) actualizados`);
    await cargar(true); dibujar();
};

// ---- Historial (Excel Resumen general) ----
const colIdx = (letras) => letras.split('').reduce((a, c) => a * 26 + (c.charCodeAt(0) - 64), 0) - 1;
const numero = (v) => { if (v == null || v === '') return null; const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.')); return isNaN(n) ? null : n; };
const semanaDeTexto = (v) => { const m = String(v || '').match(/^S(\d+)$/i); return m ? parseInt(m[1], 10) : null; };
const fechaExcel = (v) => {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    const n = numero(v);
    if (n == null) return null;
    return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);
};
const AREA_EXCEL = { 'AREA DE COSTOS': 'COSTOS', 'AREA BIM': 'BIM', 'AREA DE PRODUCCION': 'PRODUCCIÓN', 'AREA DE PLANEAMIENTO': 'PLANEAMIENTO', 'AREA DE CALIDAD': 'CALIDAD' };

/** Lee el Excel y arma las filas a importar. Exportada para pruebas. */
export function leerResumenGeneral(wb) {
    const XLSX = window.XLSX;
    const hoja = (n) => wb.Sheets[n] ? XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: null }) : null;
    const est = hoja('ESTATUS FASE 05');
    if (!est) throw new Error('No se encontró la hoja "ESTATUS FASE 05".');
    const pg = hoja('Param-Gestión') || [];
    const cu = hoja('COBie-Uniclass') || [];

    // Param-Gestión: clave modelo + semana (como el XLOOKUP del Excel)
    const pgMap = new Map();
    if (pg.length > 4) {
        const enc = pg[3] || [], area = pg[2] || [];
        const iPar = enc.indexOf('% P. BIM');
        const iEl = enc.indexOf('TOTAL ELEMENTOS MODELADOS');
        for (let i = 4; i < pg.length; i++) {
            const f = pg[i]; if (!f) continue;
            const s = semanaDeTexto(f[0]); const mod = R.codigoModelo(f[4]);
            if (!s || !mod) continue;
            const k = mod + '|' + s;
            if (pgMap.has(k)) continue;
            const parametros = {};
            for (let c = 5; c < (iPar > 0 ? iPar : enc.length); c++) {
                const v = numero(f[c]); if (v == null || !enc[c]) continue;
                parametros[String(enc[c]).trim()] = [v, null, null, null, AREA_EXCEL[String(area[c] || '').trim()] || null];
            }
            const areas = {};
            [['BIM', 0], ['COSTOS', 1], ['PLANEAMIENTO', 2], ['PRODUCCIÓN', 3], ['CALIDAD', 4]].forEach(([a, d]) => { const v = numero(f[iPar + d]); if (iPar > 0 && v != null) areas[a] = v; });
            pgMap.set(k, { parametros, areas, elementos: iEl > 0 ? numero(f[iEl]) : null });
        }
    }
    const cuMap = new Map();
    if (cu.length > 4) {
        const enc = cu[3] || [];
        const iFin = enc.indexOf('%PROMEDIO COBIE PARCIAL');
        for (let i = 4; i < cu.length; i++) {
            const f = cu[i]; if (!f) continue;
            const s = semanaDeTexto(f[0]); const mod = R.codigoModelo(f[4]);
            if (!s || !mod) continue;
            const k = mod + '|' + s;
            if (cuMap.has(k)) continue;
            const cobie = {};
            for (let c = 6; c < (iFin > 0 ? iFin : enc.length); c++) {
                const v = numero(f[c]); if (v == null || !enc[c]) continue;
                cobie[String(enc[c]).trim()] = [v, null, null, null, R.grupoCobie(String(enc[c]))];
            }
            cuMap.set(k, { cobie, elementos: numero(f[5]) });
        }
    }

    const M = { ifc_project_info: 'N', hoja_cobie: 'O', rfc: 'P', views: 'R', schedules: 'S', sheets: 'T', opening_sheet: 'U',
                model_checker: 'W', matriz_interferencias: 'X', peb: 'Y', georreferenciacion: 'Z', categorias_no_asignadas: 'AA',
                fase_proyecto: 'AB', niveles_peb: 'AC', no_genericos: 'AD', familia: 'AF', tipo: 'AG', estandarizacion: 'AH' };
    const filas = new Map();
    for (let i = 6; i < est.length; i++) {
        const f = est[i]; if (!f) continue;
        const g = (l) => f[colIdx(l)];
        const semana = semanaDeTexto(g('A'));
        const modelo = R.codigoModelo(g('E'));
        if (!semana || !modelo) continue;
        const sub = String(g('D') ?? '').trim();
        const subcontrata = sub === '-' ? '' : sub;
        const manual = {};
        Object.entries(M).forEach(([id, l]) => { const v = numero(g(l)); if (v != null) manual[id] = v; });
        const k = modelo + '|' + semana;
        const det = pgMap.get(k) || {}, detC = cuMap.get(k) || {};
        const fila = {
            semana, fecha: fechaExcel(g('B')) || R.lunesDeSemanaN(semana), modelo, subcontrata,
            especialidad: g('C') ? String(g('C')).trim() : null, descripcion: g('F') ? String(g('F')).trim() : null,
            elementos_gestion: numero(g('AN')) ?? det.elementos ?? null, elementos_cobie: numero(g('AO')) ?? detC.elementos ?? null,
            pct_gestion: numero(g('I')), pct_uniclass: numero(g('J')), pct_cobie: numero(g('K')), pct_parametros: numero(g('L')),
            pct_presentaciones: numero(g('Q')), pct_browser: numero(g('V')), pct_qaqc: numero(g('AE')), pct_nomenclatura: numero(g('AI')),
            pct_total: numero(g('AJ')), pct_valorizado_acum: numero(g('AK')),
            areas: det.areas || {}, parametros: det.parametros || {}, cobie: detC.cobie || {}, manual,
            observaciones: g('M') && String(g('M')).trim() !== '-' ? String(g('M')).trim() : null, origen: 'historial'
        };
        const kk = `${semana}|${modelo}|${subcontrata}`;
        const prev = filas.get(kk);
        if (!prev || String(fila.fecha) >= String(prev.fecha)) filas.set(kk, fila);
    }
    return [...filas.values()];
}

function htmlHistorialPrevio() {
    if (!historialPrevio) return '';
    const { filas, nuevas, omitidas, modelos } = historialPrevio;
    const semanas = [...new Set(filas.map(f => f.semana))].sort((a, b) => a - b);
    return `<div class="mt-3 p-3 rounded bg-slate-50">
        <p>Encontré <b>${filas.length}</b> resultados (${semanas.length ? `${sem(semanas[0])} a ${sem(semanas[semanas.length - 1])}` : '–'}) de <b>${modelos}</b> modelos.
        ${omitidas ? `${omitidas} ya están auditados en la web y no se tocan.` : ''}</p>
        <button onclick="window.audImportarHistorial()" class="mt-2 px-3 py-1.5 bg-sky-600 text-white hover:bg-sky-700 rounded" ${nuevas.length ? '' : 'disabled'}>Importar ${nuevas.length} resultados</button>
        <button onclick="window.audCancelarHistorial()" class="mt-2 px-3 py-1.5 border rounded">Cancelar</button></div>`;
}

window.audLeerHistorial = async (file) => {
    if (!file) return;
    try {
        const wb = window.XLSX.read(await file.arrayBuffer(), { type: 'array' });
        const filas = leerResumenGeneral(wb);
        const csvKeys = new Set(cache.resultados.filter(r => r.origen === 'csv').map(r => `${r.semana}|${r.modelo}|${r.subcontrata}`));
        const nuevas = filas.filter(f => !csvKeys.has(`${f.semana}|${f.modelo}|${f.subcontrata}`));
        historialPrevio = { filas, nuevas, omitidas: filas.length - nuevas.length, modelos: new Set(filas.map(f => f.modelo)).size };
    } catch (e) {
        toast('No se pudo leer el Excel: ' + e.message);
        historialPrevio = null;
    }
    dibujar();
};
window.audCancelarHistorial = () => { historialPrevio = null; dibujar(); };

window.audImportarHistorial = async () => {
    if (!historialPrevio?.nuevas.length || ocupado) return;
    ocupado = true;
    try {
        const filas = historialPrevio.nuevas;
        for (let i = 0; i < filas.length; i += 100) {
            const { error } = await supabaseClient.from('auditoria_resultados').upsert(filas.slice(i, i + 100), { onConflict: 'semana,modelo,subcontrata' });
            if (error) { toast('Error al importar: ' + error.message); return; }
        }
        // Catálogo de modelos: especialidad y descripción de la fila más reciente
        const ult = new Map();
        filas.slice().sort((a, b) => a.semana - b.semana || String(a.fecha).localeCompare(String(b.fecha))).forEach(f => ult.set(f.modelo, f));
        const existentes = new Set(cache.modelos.filter(m => m.especialidad).map(m => m.codigo));
        const mods = [...ult.values()].filter(f => !existentes.has(f.modelo))
            .map(f => ({ codigo: f.modelo, especialidad: f.especialidad, descripcion: f.descripcion, actualizado_en: new Date().toISOString() }));
        if (mods.length) await supabaseClient.from('auditoria_modelos').upsert(mods, { onConflict: 'codigo' });
        toast(`${filas.length} resultados importados`);
        historialPrevio = null;
        await cargar(true);
        vista = 'resumen';
    } finally { ocupado = false; dibujar(); }
};

// ---------------------------------------------------------------------
// Tabla N/C: categorías vs parámetros no definidos
// ---------------------------------------------------------------------
// m = { gestion: {elementos, categorias, celdas, detalle?}, cobie: {...} } (en vivo o guardada)
let ncVista = { tipo: 'gestion', modo: 'n', buscar: '', orden: 'total', celda: null };

function datosMatrizNC(m) {
    const tipos = ['gestion', 'cobie'].filter(t => m?.[t]);
    if (!tipos.length) return null;
    const tipo = tipos.includes(ncVista.tipo) ? ncVista.tipo : tipos[0];
    const d = m[tipo];
    const totCol = {};
    Object.values(d.celdas || {}).forEach(c => Object.entries(c).forEach(([col, n]) => { totCol[col] = (totCol[col] || 0) + n; }));
    let cols = Object.keys(totCol).sort((a, b) => totCol[b] - totCol[a] || a.localeCompare(b));
    const q = ncVista.buscar.trim().toLowerCase();
    let cats = Object.keys(d.categorias || {}).filter(c => !q || c.toLowerCase().includes(q))
        .map(cat => ({ cat, n: d.categorias[cat], tot: cols.reduce((a, col) => a + (d.celdas?.[cat]?.[col] || 0), 0),
            todos: cols.filter(col => (d.celdas?.[cat]?.[col] || 0) === d.categorias[cat]).length }));
    cats = cats.filter(c => c.tot > 0);
    cats.sort(ncVista.orden === 'nombre' ? (a, b) => a.cat.localeCompare(b.cat, 'es') : (a, b) => b.tot - a.tot || a.cat.localeCompare(b.cat, 'es'));
    return { tipos, tipo, d, cols, cats };
}

function htmlMatrizNC(m, { vivo = false, info = '' } = {}) {
    const cab = `<div class="flex flex-wrap items-center gap-2 mb-1"><h4 class="font-bold text-sm text-slate-800 mr-2"><i class="fa-solid fa-table-cells mr-1"></i>Parámetros no definidos por categoría (N/C)</h4>${info}</div>`;
    const x = datosMatrizNC(m);
    if (!x) return cab + '<p class="text-slate-400">Sin datos.</p>';
    const { tipos, tipo, d, cols, cats } = x;
    const nTodos = cats.reduce((a, c) => a + c.todos, 0);
    const btn = (t, txt) => `<button onclick="window.audNC('tipo','${t}')" class="px-3 py-1 rounded-full ${tipo === t ? 'bg-sky-600 text-white' : 'bg-slate-100'}">${txt}</button>`;
    const controles = `<div class="flex flex-wrap items-center gap-2 mb-2">
        ${tipos.includes('gestion') ? btn('gestion', 'Gestión CSII') : ''}${tipos.includes('cobie') ? btn('cobie', 'COBie / Uniclass') : ''}
        <select onchange="window.audNC('modo', this.value)" class="border rounded px-1 py-0.5"><option value="n" ${ncVista.modo === 'n' ? 'selected' : ''}>Nº de elementos</option><option value="pct" ${ncVista.modo === 'pct' ? 'selected' : ''}>% de la categoría</option></select>
        <select onchange="window.audNC('orden', this.value)" class="border rounded px-1 py-0.5"><option value="total" ${ncVista.orden === 'total' ? 'selected' : ''}>Ordenar por total N/C</option><option value="nombre" ${ncVista.orden === 'nombre' ? 'selected' : ''}>Ordenar por categoría</option></select>
        <input value="${escapeHtml(ncVista.buscar)}" placeholder="Buscar categoría" onchange="window.audNC('buscar', this.value)" class="border rounded px-2 py-0.5 w-40">
        <button onclick="window.audDescargarNC(${vivo ? 'true' : 'false'})" class="px-2 py-1 border rounded bg-white hover:bg-slate-50 ml-auto"><i class="fa-solid fa-file-csv text-emerald-700"></i> Descargar (CSV)</button>
    </div>`;
    const resumen = `<p class="text-[11px] text-slate-600 mb-2">${cats.length ? `<b>${cats.length}</b> categoría(s) con N/C en <b>${cols.length}</b> parámetro(s) · <b class="text-red-700">${nTodos}</b> combinación(es) categoría–parámetro sin asignar en todos sus elementos (“Todos”).` : 'Ningún elemento tiene N/C en estos parámetros.'} N/C en los ${vivo && aud?.[tipo === 'cobie' ? 'cobie' : 'gest'] ? `${aud[tipo === 'cobie' ? 'cobie' : 'gest'].params.filter(p => p.evaluado).length} parámetros evaluados` : 'parámetros evaluados'}. Elementos evaluados: ${Number(d.elementos || 0).toLocaleString('es-PE')}.${vivo ? ' Clic en una celda para ver los elementos.' : ''}</p>`;
    if (!cats.length) return cab + controles + resumen;
    const celda = (c, col) => {
        const n = d.celdas?.[c.cat]?.[col] || 0;
        if (!n) return `<td class="p-1 text-center text-slate-300 border-l">·</td>`;
        const f = n / c.n, todos = n === c.n;
        const bg = todos ? 'background:rgba(220,38,38,.85);color:#fff' : `background:rgba(249,115,22,${(0.15 + 0.6 * f).toFixed(2)})`;
        const txt = todos ? 'Todos' : ncVista.modo === 'pct' ? `${(f * 100).toFixed(f < 0.1 ? 1 : 0)} %` : n.toLocaleString('es-PE');
        const sel = ncVista.celda && ncVista.celda.cat === c.cat && ncVista.celda.col === col;
        return `<td class="p-1 text-center border-l whitespace-nowrap ${vivo ? 'cursor-pointer hover:ring-2 hover:ring-sky-400' : ''} ${sel ? 'ring-2 ring-sky-600' : ''}" style="${bg}" title="${escapeHtml(c.cat)} · ${escapeHtml(col)}: ${n.toLocaleString('es-PE')} de ${c.n.toLocaleString('es-PE')} elementos con N/C"
            ${vivo ? `onclick="window.audNCCelda('${encodeURIComponent(c.cat)}','${encodeURIComponent(col)}')"` : ''}>${txt}</td>`;
    };
    const tabla = `<div data-scroll-key="nc-${tipo}" class="overflow-auto border rounded" style="max-height:480px">
        <table class="text-[11px] border-collapse">
            <thead class="sticky top-0 z-10 bg-white dark:bg-slate-800"><tr>
                <th class="p-1.5 text-left sticky left-0 z-20 bg-white dark:bg-slate-800 min-w-[200px]">Categoría</th>
                <th class="p-1.5 text-right">Elem.</th><th class="p-1.5 text-right">N/C</th>
                ${cols.map(col => `<th class="p-1 border-l align-bottom" title="${escapeHtml(col)}"><div style="writing-mode:vertical-rl;transform:rotate(180deg);max-height:160px" class="whitespace-nowrap overflow-hidden text-ellipsis font-medium">${escapeHtml(col)}</div></th>`).join('')}
            </tr></thead>
            <tbody>${cats.map(c => `<tr class="border-t">
                <td class="p-1.5 sticky left-0 bg-white dark:bg-slate-800 font-medium whitespace-nowrap">${escapeHtml(c.cat)}${c.todos ? ` <span class="text-[9px] text-red-700">(${c.todos} sin asignar)</span>` : ''}</td>
                <td class="p-1.5 text-right">${c.n.toLocaleString('es-PE')}</td><td class="p-1.5 text-right font-semibold">${c.tot.toLocaleString('es-PE')}</td>
                ${cols.map(col => celda(c, col)).join('')}</tr>`).join('')}</tbody>
        </table></div>`;
    return cab + controles + resumen + tabla + (vivo ? htmlDetalleNC(d) : '');
}

function htmlDetalleNC(d) {
    const s = ncVista.celda;
    if (!s) return '';
    const lista = d.detalle?.[s.cat + '\u0000' + s.col] || [];
    const n = d.celdas?.[s.cat]?.[s.col] || 0;
    return `<div class="mt-3"><div class="flex justify-between items-center mb-1"><h5 class="font-semibold">Elementos con N/C · ${escapeHtml(s.cat)} · ${escapeHtml(s.col)} (${n.toLocaleString('es-PE')})</h5>
        <button onclick="window.audNCCelda(null)" class="px-2 py-0.5 border rounded hover:bg-slate-50">Cerrar</button></div>
        <div class="overflow-auto border rounded" style="max-height:16rem"><table class="w-full"><thead class="sticky top-0 bg-white dark:bg-slate-800"><tr class="text-left"><th class="p-1.5">ID</th><th class="p-1.5">Familia</th><th class="p-1.5">Tipo</th></tr></thead>
        <tbody>${lista.map(f => `<tr class="border-t"><td class="p-1.5">${escapeHtml(f.id)}</td><td class="p-1.5">${escapeHtml(f.familia)}</td><td class="p-1.5">${escapeHtml(f.tipo)}</td></tr>`).join('')}</tbody></table></div>
        ${n > lista.length ? `<p class="text-[10px] text-slate-500 mt-1">Se muestran ${lista.length} de ${n.toLocaleString('es-PE')}.</p>` : ''}</div>`;
}

window.audNC = (k, v) => { ncVista[k] = v; if (k === 'tipo') ncVista.celda = null; dibujar(); };
window.audNCCelda = (cat, col) => { ncVista.celda = cat == null ? null : { cat: decodeURIComponent(cat), col: decodeURIComponent(col) }; dibujar(); };

// Matriz sin el detalle de elementos (lo que se guarda en la base).
const matrizNCParaGuardar = (m) => Object.fromEntries(['gestion', 'cobie'].filter(t => m?.[t]).map(t => [t, { elementos: m[t].elementos, categorias: m[t].categorias, celdas: m[t].celdas }]));

window.audDescargarNC = (vivo) => {
    const m = vivo ? aud?.matrizNC : ncGuardadaAbierta()?.matriz;
    const x = datosMatrizNC(m);
    if (!x) return;
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const filas = [['Categoría', 'Elementos', 'Total N/C', ...x.cols].map(q).join(',')];
    x.cats.forEach(c => filas.push([c.cat, c.n, c.tot, ...x.cols.map(col => x.d.celdas?.[c.cat]?.[col] || 0)].map(q).join(',')));
    const blob = new Blob(['﻿' + filas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const modelo = vivo ? aud?.modelo : ncGuardadaAbierta()?.modelo;
    a.href = URL.createObjectURL(blob); a.download = `NC_por_categoria_${x.tipo}_${modelo || 'modelo'}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

// ---- Tabla N/C guardada (última revisión por modelo + subcontrata) ----
let ncAbierta = null;   // clave modelo||subcontrata
const ncGuardadaAbierta = () => ncAbierta ? (cache.nc || []).find(n => `${n.modelo}||${n.subcontrata || ''}` === ncAbierta) : null;
window.audVerNC = (modelo, sub) => {
    const k = `${decodeURIComponent(modelo)}||${decodeURIComponent(sub)}`;
    ncAbierta = ncAbierta === k ? null : k; ncVista.celda = null; dibujar();
};
function htmlNCGuardada(r) {
    const n = (cache.nc || []).find(x => x.modelo === r.modelo && (x.subcontrata || '') === (r.subcontrata || ''));
    if (!n) return `<tr class="bg-slate-50"><td colspan="12" class="p-3 text-xs text-slate-500">No hay tabla N/C guardada para este modelo y subcontrata (se guarda al validar una auditoría con CSV).</td></tr>`;
    const info = `<span class="text-[11px] text-slate-500">Revisión ${sem(n.semana)} · ${fmtDate(n.fecha)} · última guardada</span>
        <button onclick="window.audVerNC('${encodeURIComponent(r.modelo)}','${encodeURIComponent(r.subcontrata || '')}')" class="px-2 py-0.5 border rounded hover:bg-slate-50 ml-2">Cerrar</button>`;
    return `<tr class="bg-slate-50"><td colspan="12" class="p-3 text-xs">${htmlMatrizNC(n.matriz, { vivo: false, info })}</td></tr>`;
}
