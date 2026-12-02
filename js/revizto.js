// =====================================================================
// ISSUES REVIZTO: pestaña de dashboards + tarjeta de conexión en Configuración
// Datos: tabla revizto_issues (sql/022 y 023), que llena la Edge Function
// "revizto" (supabase/functions/revizto/index.ts) una vez al día (11 pm Lima)
// o con el botón "Actualizar ahora" (solo admin).
//
// Definiciones (iguales a la plantilla Power BI de Revizto):
//  - Resuelto = estado Solved o Closed. Abierto = Open o In progress.
//  - Fecha de resolución = primera vez que pasó a Solved (historial); si nunca
//    pasó por Solved, la fecha de cierre.
//  - Fecha de cierre = último cambio de estado de un issue Closed.
//  - Sin fecha límite: Revizto la manda como 01/01/2000 y aquí queda vacía.
// =====================================================================
import { colorTema } from './tema.js';
import { supabaseClient, state } from './db.js';
import { escapeHtml, toast, hoyLima, sumarDias, lunesDeSemana, fmtDate, TZ_PROYECTO } from './utils.js';

const COLUMNAS = 'uuid,numero,titulo,estado,cerrado,prioridad,asignado,asignado_email,empresa_asignado,autor,autor_email,empresa_autor,sello,sello_nombre,subcontratas,tipos,especialista,zona,nivel,creado,vence,cerrado_en,resuelto_en,cambios_estado,enlace';
const SIN_SELLO = 'GENERAL (sin sello)';
const REGIONES = ['virginia', 'canada', 'ireland', 'frankfurt', 'london', 'sydney', 'tokyo', 'singapore', 'seoul', 'mumbai', 'saopaulo', 'dubai'];

const VISTAS = [
    ['resumen', 'Resumen gerencial', 'fa-gauge-high'],
    ['todos', 'Todos los issues', 'fa-list'],
    ['resueltos', 'Resueltos / Cerrados', 'fa-circle-check'],
    ['linea', 'Línea de tiempo', 'fa-chart-line'],
    ['empresa', 'Resolución por empresa', 'fa-building'],
    ['abiertos', 'Abiertos / En progreso', 'fa-folder-open']
];
const ESTADOS = ['Open', 'Closed', 'In progress', 'Solved'];   // orden de tarjetas, gráficas y filtro (Closed junto a Open)
const COLOR_ESTADO = { 'Open': '#dc2626', 'In progress': '#F59E0B', 'Solved': '#0284c7', 'Closed': '#059669' };
const PRIORIDADES = ['Blocker', 'Critical', 'Major', 'Minor', 'Trivial', 'Sin prioridad'];
const PALETA = ['#0284c7', '#F59E0B', '#059669', '#7c3aed', '#dc2626', '#db2777', '#0891b2', '#65a30d', '#ea580c', '#4f46e5', '#0d9488', '#a16207', '#9333ea', '#475569'];

let cache = { cargado: false, cfg: null, issues: [] };
const FILTRO_VACIO = { desde: '', hasta: '', sello: '', estado: '', prioridad: '', zona: '', nivel: '', empresa: '', asignado: '', subcontrata: '' };
let filtro = { ...FILTRO_VACIO };
let vista = 'resumen';
let opc = { semanas: 8, modoEvol: 'curva', comparar: null, verTabla: 200 };
const MAX_COMPARAR = 5;
let ocupado = false;

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------
const fmtFechaLima = new Intl.DateTimeFormat('en-CA', { timeZone: TZ_PROYECTO, year: 'numeric', month: '2-digit', day: '2-digit' });
const diaLima = (ts) => (ts ? fmtFechaLima.format(new Date(ts)) : null);
const fmtHora = (ts) => ts ? new Date(ts).toLocaleString('es-PE', { timeZone: TZ_PROYECTO, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
const diasEntre = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const selloDe = (i) => i.sello || i.sello_nombre || SIN_SELLO;
const asignadoDe = (i) => i.asignado || 'Sin asignar';
const empresaDe = (i) => i.empresa_asignado || 'Sin asignar';
const autorDe = (i) => i.autor || 'Sin reportador';
const empresaAutorDe = (i) => i.empresa_autor || 'Sin empresa';
const zonaDe = (i) => i.zona || 'Sin zona';
const nivelDe = (i) => i.nivel || 'Sin nivel';
const promedio = (xs) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
const pct = (a, b) => b ? Math.round(a * 1000 / b) / 10 : 0;

function contar(lista, clave) {
    const m = new Map();
    lista.forEach(i => {
        const ks = clave(i);
        (Array.isArray(ks) ? (ks.length ? ks : ['Sin definir']) : [ks]).forEach(k => m.set(k, (m.get(k) || 0) + 1));
    });
    return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'es'));
}

async function llamarFuncion(body) {
    const { data, error } = await supabaseClient.functions.invoke('revizto', { body });
    if (error) {
        let msg = error.message;
        try { const j = await error.context?.json?.(); if (j?.error) msg = j.error; } catch { /* sin cuerpo */ }
        if (/Failed to send|NetworkError|Failed to fetch/i.test(msg)) msg = 'No se encontró la función "revizto" en Supabase. Revisa que esté desplegada (ver guía).';
        throw new Error(msg);
    }
    if (data?.error) throw new Error(data.error);
    return data;
}

/** Campos calculados una sola vez por issue. */
function preparar(i) {
    i.resuelto = !!(i.cerrado || /^solved$|resuelt/i.test(i.estado || '') || i.resuelto_en);
    i.dCreado = diaLima(i.creado);
    i.dResuelto = i.resuelto ? diaLima(i.resuelto_en || i.cerrado_en) : null;
    i.dCerrado = i.cerrado ? diaLima(i.cerrado_en) : null;
    // Última vez que pasó a Solved (historial): base de "días para resolver" y "para cerrar"
    const solved = (Array.isArray(i.cambios_estado) ? i.cambios_estado : []).filter(c => c.a === 'solved').map(c => c.t).sort();
    i.dSolved = i.resuelto && solved.length ? diaLima(solved[solved.length - 1]) : (i.resuelto && !i.cerrado ? diaLima(i.resuelto_en) : null);
    delete i.cambios_estado;
    if (i.vence && i.vence < '2001-01-01') i.vence = null;   // por si quedan datos viejos
    return i;
}

async function cargar(forzar = false) {
    if (cache.cargado && !forzar) return;
    const { data: cfg, error: e1 } = await supabaseClient.from('revizto_config').select('*').eq('id', 1).maybeSingle();
    if (e1) { cache = { cargado: true, cfg: null, issues: [], falta022: true }; return; }
    const issues = [];
    for (let desde = 0; desde < 50000; desde += 1000) {
        const { data, error } = await supabaseClient.from('revizto_issues').select(COLUMNAS).order('uuid').range(desde, desde + 999);
        if (error) { cache = { cargado: true, cfg, issues: [], falta023: /column/i.test(error.message) }; return; }
        issues.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    cache = { cargado: true, cfg, issues: issues.map(preparar) };
}

// ---------------------------------------------------------------------
// Filtros (aplican a todas las sub-pestañas)
// ---------------------------------------------------------------------
const CAMPOS_FILTRO = [
    ['sello', 'Sello', selloDe],
    ['estado', 'Estado', i => i.estado],
    ['prioridad', 'Prioridad', i => i.prioridad || 'Sin prioridad'],
    ['zona', 'Zona', zonaDe],
    ['nivel', 'Nivel', nivelDe],
    ['empresa', 'Empresa asignada', empresaDe],
    ['asignado', 'Asignado', asignadoDe],
    ['subcontrata', 'Subcontrata (A-)', i => i.subcontratas]
];

function aplicarFiltros(issues, excepto = '') {
    return issues.filter(i => {
        if (filtro.desde && (!i.dCreado || i.dCreado < filtro.desde)) return false;
        if (filtro.hasta && (!i.dCreado || i.dCreado > filtro.hasta)) return false;
        for (const [k, , fn] of CAMPOS_FILTRO) {
            if (k === excepto || !filtro[k]) continue;
            const v = fn(i);
            if (Array.isArray(v) ? !v.includes(filtro[k]) : v !== filtro[k]) return false;
        }
        return true;
    });
}

function ordenarValores(clave, valores) {
    if (clave === 'estado') return [...valores].sort((a, b) => (ESTADOS.indexOf(a) + 1 || 99) - (ESTADOS.indexOf(b) + 1 || 99));
    if (clave === 'prioridad') return [...valores].sort((a, b) => (PRIORIDADES.indexOf(a) + 1 || 99) - (PRIORIDADES.indexOf(b) + 1 || 99));
    return [...valores].sort((a, b) => String(a).localeCompare(String(b), 'es', { numeric: true }));
}

function htmlFiltros(issues) {
    const selects = CAMPOS_FILTRO.map(([k, etiqueta, fn]) => {
        const vals = new Set();
        issues.forEach(i => { const v = fn(i); (Array.isArray(v) ? v : [v]).forEach(x => x && vals.add(x)); });
        if (filtro[k] && !vals.has(filtro[k])) vals.add(filtro[k]);
        return `<label class="flex flex-col text-[10px] text-slate-500">${etiqueta}
            <select class="inp text-xs max-w-[11rem] ${filtro[k] ? 'ring-2 ring-amber-400' : ''}" onchange="window.setFiltroRevizto('${k}', this.value)">
                <option value="">Todos</option>
                ${ordenarValores(k, vals).map(s => `<option ${s === filtro[k] ? 'selected' : ''} value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
            </select></label>`;
    }).join('');
    const activos = Object.keys(FILTRO_VACIO).filter(k => filtro[k]).length;
    return `
        <div class="flex flex-wrap gap-2 items-end rvz-filtros">
            <label class="flex flex-col text-[10px] text-slate-500">Creado desde
                <input type="date" class="inp text-xs ${filtro.desde ? 'ring-2 ring-amber-400' : ''}" value="${filtro.desde}" onchange="window.setFiltroRevizto('desde', this.value)"></label>
            <label class="flex flex-col text-[10px] text-slate-500">hasta
                <input type="date" class="inp text-xs ${filtro.hasta ? 'ring-2 ring-amber-400' : ''}" value="${filtro.hasta}" onchange="window.setFiltroRevizto('hasta', this.value)"></label>
            ${selects}
            ${activos ? `<button onclick="window.limpiarFiltrosRevizto()" class="px-2 py-1.5 text-xs text-red-600 border border-red-200 rounded hover:bg-red-50"><i class="fa-solid fa-filter-circle-xmark"></i> Quitar filtros (${activos})</button>` : ''}
        </div>`;
}

// ---------------------------------------------------------------------
// Pestaña "Issues Revizto"
// ---------------------------------------------------------------------
export async function renderRevizto(container) {
    container.innerHTML = '<p class="text-xs text-slate-400 p-6 text-center"><i class="fa-solid fa-spinner fa-spin"></i> Cargando issues de Revizto…</p>';
    await cargar();
    if (state.currentTab !== 'revizto') return;
    dibujar(container);
}

function dibujar(container) {
    Object.keys(state.charts).filter(k => k.startsWith('rvz')).forEach(k => { state.charts[k]?.destroy(); delete state.charts[k]; });
    const { cfg, issues } = cache;

    if (cache.falta022) { container.innerHTML = aviso('Falta ejecutar el script <b>sql/022_revizto_issues.sql</b> en Supabase.'); return; }
    if (cache.falta023) { container.innerHTML = aviso('Falta ejecutar el script <b>sql/023_revizto_empresas_historial.sql</b> en Supabase.'); return; }
    if (!cfg?.proyecto_uuid) {
        container.innerHTML = aviso(state.isAdmin
            ? 'Revizto aún no está conectado. Conéctalo en <b>Configuración &gt; Revizto</b>.'
            : 'Revizto aún no está conectado. Un administrador debe conectarlo en Configuración.');
        return;
    }

    const lista = aplicarFiltros(issues);
    const hoy = hoyLima();
    const pendHist = cfg.ultima_sync_detalle?.historial_pendientes;
    const estadoSync = cfg.ultima_sync_estado === 'ok'
        ? `<span class="text-emerald-700">✓ Actualizado ${fmtHora(cfg.ultima_sync)}</span>${pendHist ? ` <span class="text-amber-700">· faltan ${pendHist} historiales por leer (fechas de resolución provisionales)</span>` : ''}`
        : cfg.ultima_sync_estado ? `<span class="text-red-600" title="${escapeHtml(cfg.ultima_sync_estado)}">⚠ Falló la última actualización (${fmtHora(cfg.ultima_sync)})</span>` : 'Sin actualizar aún';

    container.innerHTML = `
        <div class="card p-4 mb-4 rvz-cabecera ${filtrosAbiertos ? 'filtros-abiertos' : ''}" id="rvz-cabecera">
            <div class="flex flex-wrap justify-between items-start gap-3">
                <div>
                    <h3 class="font-bold text-base text-slate-800 flex items-center gap-2"><img src="assets/revizto.png" alt="Revizto" class="h-6 w-auto rounded">Issues de Revizto · ${escapeHtml(cfg.proyecto_nombre || '')}</h3>
                    <p class="text-[11px] text-slate-500 rvz-solo-completa">${estadoSync} · se actualiza solo cada día a las 11:00 pm (hora Lima)</p>
                </div>
                <div class="flex gap-2 items-center text-xs">
                    <span class="text-slate-500"><b class="text-slate-800">${lista.length}</b> de ${issues.length} issues</span>
                    <button onclick="window.toggleFiltrosRevizto()" class="rvz-solo-compacta px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50 items-center gap-1" title="Mostrar u ocultar los filtros"><i class="fa-solid fa-filter"></i> Filtros${nFiltrosActivos() ? ` <span class="px-1.5 rounded-full bg-amber-400 text-slate-900">${nFiltrosActivos()}</span>` : ''} <i class="fa-solid fa-chevron-down text-[9px] rvz-chev"></i></button>
                    <button onclick="window.pdfInformeRevizto()" class="px-3 py-1.5 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-file-pdf text-red-600"></i> PDF del informe</button>
                    ${state.isAdmin ? `<button onclick="window.sincronizarRevizto()" class="px-3 py-1.5 bg-sky-600 text-white rounded hover:bg-sky-700"><i class="fa-solid fa-rotate"></i> Actualizar ahora</button>` : ''}
                </div>
            </div>
            <div class="flex gap-1 mt-3 mb-2 overflow-x-auto rvz-vistas">
                ${VISTAS.map(([id, txt, ic]) => `<button onclick="window.setVistaRevizto('${id}')" class="px-3 py-1.5 text-xs rounded-full whitespace-nowrap ${vista === id ? 'bg-sky-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"><i class="fa-solid ${ic} mr-1"></i>${txt}</button>`).join('')}
            </div>
            ${htmlFiltros(issues)}
        </div>
        <div id="rvz-vista">${htmlVista(lista, hoy, cfg)}</div>
    `;
    activarCabeceraFija();
    graficasVista(lista, hoy);
}

function htmlVista(lista, hoy, cfg) {
    if (!lista.length) return aviso('Ningún issue cumple los filtros elegidos.');
    if (vista === 'todos') return htmlTodos(lista);
    if (vista === 'resueltos') return htmlResueltos(lista);
    if (vista === 'linea') return htmlLinea();
    if (vista === 'empresa') return htmlEmpresa(lista);
    if (vista === 'abiertos') return htmlAbiertos(lista, hoy);
    const k = calcularKpis(lista, hoy);
    return htmlResumen(k, etiquetaFiltros());
}

function graficasVista(lista, hoy) {
    if (!lista.length) return;
    if (vista === 'todos') return graficasTodos(lista);
    if (vista === 'resueltos') return graficasResueltos(lista);
    if (vista === 'linea') return graficasLinea(lista, hoy);
    if (vista === 'empresa') return graficasEmpresa(lista, hoy);
    if (vista === 'abiertos') return graficasAbiertos(lista, hoy);
}

function etiquetaFiltros() {
    const p = [];
    if (filtro.desde || filtro.hasta) p.push(`creados ${filtro.desde ? 'desde ' + fmtDate(filtro.desde) : ''}${filtro.hasta ? ' hasta ' + fmtDate(filtro.hasta) : ''}`.trim());
    CAMPOS_FILTRO.forEach(([k]) => filtro[k] && p.push(filtro[k]));
    return p.join(' · ');
}

// ---------------------------------------------------------------------
// Piezas comunes
// ---------------------------------------------------------------------
const caja = (id, titulo, sub, alto = 260, extra = '') => `
    <div class="card p-4 ${extra}">
        <h4 class="font-bold text-sm text-slate-800">${titulo}</h4>
        <p class="text-[10px] text-slate-500 mb-2">${sub}</p>
        <div class="chart-box" style="height:${alto}px"><canvas id="${id}"></canvas></div>
    </div>`;
const altoBarras = (n) => Math.max(160, Math.min(60 + n * 24, 640));

function tarjetas(items) {
    const cols = { 3: 'md:grid-cols-3', 4: 'md:grid-cols-4', 5: 'md:grid-cols-5' }[Math.min(items.length, 5)] || 'md:grid-cols-3';
    return `<div class="grid grid-cols-2 ${cols} gap-3 mb-4">
        ${items.map(x => `
            <div class="card p-3 ${x.borde ? 'border-l-4' : ''}" style="${x.borde ? 'border-left-color:' + x.borde : ''}">
                <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">${x.t}</p>
                <p class="text-3xl font-bold leading-tight ${x.cls || 'text-slate-800'}">${x.v}</p>
                ${x.s ? `<p class="text-[10px] text-slate-500">${x.s}</p>` : ''}
            </div>`).join('')}
    </div>`;
}

function aviso(html) {
    return `<div class="card p-8 text-center text-sm text-slate-600"><i class="fa-solid fa-circle-info text-sky-600 mr-1"></i> ${html}</div>`;
}

function sinDatos(el, txt = 'Sin issues para mostrar.') {
    if (el) el.parentElement.innerHTML = `<p class="text-[11px] text-slate-400 italic text-center py-6">${txt}</p>`;
}

function grafica(id, config) {
    const el = document.getElementById(id);
    if (!el) return null;
    state.charts[id.replace(/-/g, '')] = new Chart(el, config);
    return el;
}

const leyenda = { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } };

/** Barras horizontales apiladas por estado, para una dimensión. */
function barrasPorEstado(id, lista, clave, max = 30) {
    const el = document.getElementById(id);
    if (!el) return;
    const filas = contar(lista, clave).slice(0, max).map(p => p[0]);
    if (!filas.length) { sinDatos(el); return; }
    const estados = ordenarValores('estado', new Set(lista.map(i => i.estado)));
    const val = (i) => { const v = clave(i); return Array.isArray(v) ? (v.length ? v : ['Sin definir']) : [v]; };
    grafica(id, {
        type: 'bar',
        data: {
            labels: filas,
            datasets: estados.map(e => ({
                label: e, backgroundColor: COLOR_ESTADO[e] || '#94a3b8',
                data: filas.map(f => lista.filter(i => i.estado === e && val(i).includes(f)).length)
            }))
        },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: leyenda },
            scales: { x: { stacked: true, beginAtZero: true, ticks: { precision: 0, font: { size: 10 } } }, y: { stacked: true, ticks: { font: { size: 10 }, autoSkip: false } } }
        }
    });
}

/** Barras horizontales con el promedio de días por grupo. */
function barrasPromedio(id, lista, clave, dias, color, max = 25, rojoNegativo = false) {
    const el = document.getElementById(id);
    if (!el) return;
    const g = new Map();
    lista.forEach(i => { const d = dias(i); if (d == null) return; const k = clave(i); (g.get(k) || g.set(k, []).get(k)).push(d); });
    const filas = [...g.entries()].map(([k, xs]) => [k, promedio(xs), xs.length])
        .sort((a, b) => rojoNegativo ? a[1] - b[1] : b[1] - a[1]).slice(0, max);
    if (!filas.length) { sinDatos(el); return; }
    grafica(id, {
        type: 'bar',
        data: { labels: filas.map(f => f[0]), datasets: [{ data: filas.map(f => f[1]), _n: filas.map(f => f[2]), backgroundColor: filas.map(f => rojoNegativo && f[1] < 0 ? '#dc2626' : color), borderRadius: 3 }] },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: ctx => `${ctx.parsed.x} días en promedio (${ctx.dataset._n[ctx.dataIndex]} issues)` } } },
            scales: { x: { ticks: { precision: 0, font: { size: 10 } }, title: { display: true, text: 'días', font: { size: 10 } } }, y: { ticks: { font: { size: 10 }, autoSkip: false } } }
        }
    });
}

function tabla(lista, columnas, titulo, nota = '') {
    if (opc.pdf) {
        // En el PDF solo va la tabla de abiertos, con los 25 más atrasados
        if (vista !== 'abiertos') return '';
        return `
        <div class="card p-4 mt-4">
            <h4 class="font-bold text-sm text-slate-800 mb-2">Los 25 issues abiertos más atrasados (de ${lista.length})</h4>
            <table class="w-full text-left text-[10px]">
                <thead class="text-slate-500"><tr>${columnas.map(c => `<th class="py-1 pr-2 ${c.num ? 'text-right' : ''}">${c.t}</th>`).join('')}</tr></thead>
                <tbody class="divide-y divide-slate-100">
                    ${lista.slice(0, 25).map(i => `<tr>${columnas.map(c => `<td class="py-0.5 pr-2 ${c.num ? 'text-right tabular-nums' : ''} ${c.cls ? c.cls(i) : ''}">${c.v(i)}</td>`).join('')}</tr>`).join('')}
                </tbody>
            </table>
        </div>`;
    }
    const n = opc.verTabla;
    const filas = lista.slice(0, n);
    return `
        <div class="card p-4 mt-4">
            <div class="flex flex-wrap justify-between items-baseline gap-2 mb-2">
                <h4 class="font-bold text-sm text-slate-800">${titulo} (${lista.length})</h4>
                <button onclick="window.csvRevizto()" class="text-xs px-2 py-1 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-file-csv text-emerald-700"></i> Descargar CSV</button>
            </div>
            ${nota ? `<p class="text-[10px] text-slate-500 mb-2">${nota}</p>` : ''}
            <div class="overflow-x-auto max-h-[28rem]">
                <table class="w-full text-left text-xs">
                    <thead class="text-slate-500 sticky top-0 bg-white"><tr>${columnas.map(c => `<th class="py-1 pr-3 whitespace-nowrap ${c.num ? 'text-right' : ''}">${c.t}</th>`).join('')}</tr></thead>
                    <tbody class="divide-y divide-slate-100">
                        ${filas.map(i => `<tr>${columnas.map(c => `<td class="py-1 pr-3 ${c.num ? 'text-right tabular-nums' : ''} ${c.cls ? c.cls(i) : ''}">${c.v(i)}</td>`).join('')}</tr>`).join('')}
                    </tbody>
                </table>
            </div>
            ${lista.length > n ? `<button onclick="window.masFilasRevizto()" class="mt-2 text-xs text-sky-700 hover:underline">Mostrar ${Math.min(200, lista.length - n)} más (se ven ${n} de ${lista.length})</button>` : ''}
        </div>`;
}
let ultimaTabla = { lista: [], columnas: [], nombre: 'issues' };
function registrarTabla(lista, columnas, nombre) { ultimaTabla = { lista, columnas, nombre }; }

const colNumero = { t: 'Nº', v: i => i.enlace ? `<a href="${escapeHtml(i.enlace)}" target="_blank" rel="noopener" class="text-sky-700 hover:underline">${escapeHtml(i.numero ?? '')}</a>` : escapeHtml(i.numero ?? ''), csv: i => i.numero ?? '' };
const colTexto = (t, fn) => ({ t, v: i => escapeHtml(fn(i) ?? ''), csv: fn });
const colFecha = (t, fn) => ({ t, v: i => fn(i) ? fmtDate(fn(i)) : '–', csv: i => fn(i) || '' });
const colEstado = { t: 'Estado', v: i => `<span class="inline-block w-2 h-2 rounded-full mr-1" style="background:${COLOR_ESTADO[i.estado] || '#94a3b8'}"></span>${escapeHtml(i.estado)}`, csv: i => i.estado };

// ---------------------------------------------------------------------
// RESUMEN GERENCIAL (KPIs con semáforo y variación contra la semana pasada)
// Foto a una fecha D: abierto = creado <= D y no resuelto hasta D.
// ---------------------------------------------------------------------
const UMBRAL = {
    vencidos:   { verde: 10, ambar: 25 },   // % de abiertos vencidos
    resolucion: { verde: 14, ambar: 30 },   // mediana de días creado → resuelto
    antiguos:   { verde: 20, ambar: 40 }    // % de abiertos con más de 30 días
};
const SEM = { verde: 'emerald', ambar: 'amber', rojo: 'red', neutro: 'slate' };
const semaforoMenor = (v, u) => v == null ? 'neutro' : v < u.verde ? 'verde' : v <= u.ambar ? 'ambar' : 'rojo';

function fotoA(lista, d) {
    const creados = lista.filter(i => i.dCreado && i.dCreado <= d);
    const abiertos = creados.filter(i => !(i.dResuelto && i.dResuelto <= d));
    const vencidos = abiertos.filter(i => i.vence && i.vence < d);
    const antiguos = abiertos.filter(i => diasEntre(i.dCreado, d) > 30);
    return {
        total: creados.length, abiertos: abiertos.length,
        avance: pct(creados.length - abiertos.length, creados.length),
        pctVencidos: pct(vencidos.length, abiertos.length),
        pctAntiguos: pct(antiguos.length, abiertos.length),
        vencidos, abiertosLista: abiertos
    };
}

function mediana(xs) {
    if (!xs.length) return null;
    const a = [...xs].sort((x, y) => x - y), m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

export function calcularKpis(lista, hoy) {
    const lunes = lunesDeSemana(hoy);
    const domPasado = sumarDias(lunes, -1);
    const ahora = fotoA(lista, hoy);
    const antes = fotoA(lista, domPasado);

    // Ritmo neto: 4 semanas COMPLETAS (sin la semana en curso)
    let neto = 0;
    for (let w = 1; w <= 4; w++) {
        const l = sumarDias(lunes, -7 * w), dm = sumarDias(l, 6);
        const cr = lista.filter(i => i.dCreado && i.dCreado >= l && i.dCreado <= dm).length;
        const re = lista.filter(i => i.dResuelto && i.dResuelto >= l && i.dResuelto <= dm).length;
        neto += re - cr;
    }
    const ritmo = Math.round(neto / 4 * 10) / 10;
    const semanasVaciar = ritmo > 0 ? Math.ceil(ahora.abiertos / ritmo) : null;

    // Tiempo de resolución: resueltos en las últimas 8 semanas (incluye la en curso)
    const desde8 = sumarDias(lunes, -49);
    const desde8Ant = sumarDias(desde8, -7);
    const dias = (desde, hasta) => lista
        .filter(i => i.dResuelto && i.dResuelto >= desde && i.dResuelto <= hasta && i.dCreado)
        .map(i => Math.max(0, diasEntre(i.dCreado, i.dResuelto)));
    const resol = mediana(dias(desde8, hoy));
    const resolAnt = mediana(dias(desde8Ant, domPasado));

    const sinFecha = ahora.abiertosLista.filter(i => !i.vence).length;
    const porVerificar = lista.filter(i => i.resuelto && !i.cerrado).length;
    const especialista = ahora.abiertosLista.filter(i => i.especialista === 'Sí').length;

    const top = (pares) => pares.filter(p => !['Sin definir', 'Sin asignar'].includes(p[0])).slice(0, 3);
    return {
        hoy, domPasado, ahora, antes, ritmo, semanasVaciar, resol, resolAnt,
        sinFecha, pctSinFecha: pct(sinFecha, ahora.abiertos), porVerificar, especialista,
        focos: {
            sellos: contar(ahora.vencidos, selloDe).slice(0, 3),
            empresas: top(contar(ahora.abiertosLista, empresaDe)),
            subcontratas: top(contar(ahora.abiertosLista, i => i.subcontratas)),
            responsables: top(contar(ahora.vencidos, i => i.asignado ? `${i.asignado} (${empresaDe(i)})` : 'Sin asignar'))
        }
    };
}

function variacion(actual, previo, menosEsMejor, sufijo = '') {
    if (previo == null || actual == null) return '<span class="text-slate-400">sin dato anterior</span>';
    const d = Math.round((actual - previo) * 10) / 10;
    if (!d) return '<span class="text-slate-500">= igual que la semana pasada</span>';
    const bueno = menosEsMejor ? d < 0 : d > 0;
    return `<span class="${bueno ? 'text-emerald-700' : 'text-red-600'}">${d > 0 ? '▲' : '▼'} ${Math.abs(d)}${sufijo} vs. semana pasada</span>`;
}

function htmlResumen(k, etiquetaFiltro) {
    const { ahora: a, antes: b } = k;
    const kpis = [
        { t: 'Avance de resolución', v: a.avance + '%', s: `${a.total - a.abiertos} de ${a.total} resueltos (Solved o Closed)`, sem: 'neutro', d: variacion(a.avance, b.avance, false, ' pts') },
        { t: 'Backlog abierto', v: a.abiertos, s: 'Open + In progress hoy', sem: a.abiertos > b.abiertos ? 'ambar' : 'verde', d: variacion(a.abiertos, b.abiertos, true) },
        { t: 'Ritmo neto (4 sem)', v: (k.ritmo > 0 ? '+' : '') + k.ritmo + '/sem', s: k.semanasVaciar ? `≈ ${k.semanasVaciar} semanas para vaciar el backlog` : 'entra más de lo que se resuelve', sem: k.ritmo > 0 ? 'verde' : k.ritmo === 0 ? 'ambar' : 'rojo', d: '<span class="text-slate-500">resueltos − creados por semana</span>' },
        { t: 'Vencidos', v: a.pctVencidos + '%', s: `${a.vencidos.length} abiertos vencidos · ${k.pctSinFecha}% sin fecha límite`, sem: semaforoMenor(a.pctVencidos, UMBRAL.vencidos), d: variacion(a.pctVencidos, b.pctVencidos, true, ' pts') },
        { t: 'Tiempo de resolución', v: k.resol == null ? '–' : k.resol + ' d', s: 'mediana creado → resuelto (8 sem)', sem: semaforoMenor(k.resol, UMBRAL.resolucion), d: variacion(k.resol, k.resolAnt, true, ' d') },
        { t: 'Antigüedad > 30 d', v: a.pctAntiguos + '%', s: 'de los abiertos', sem: semaforoMenor(a.pctAntiguos, UMBRAL.antiguos), d: variacion(a.pctAntiguos, b.pctAntiguos, true, ' pts') },
        { t: 'Por verificar', v: k.porVerificar, s: 'en "Solved", falta cerrarlos', sem: 'neutro', d: '' },
        { t: 'Requieren especialista', v: k.especialista, s: 'abiertos con C-REQ. ESPECIALISTAS', sem: 'neutro', d: '' }
    ];
    const foco = (titulo, pares, unidad) => `
        <div>
            <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-1">${titulo}</p>
            ${pares.length ? `<ol class="text-xs space-y-0.5">${pares.map(([n, c], i) => `<li><b>${i + 1}.</b> ${escapeHtml(n)} <span class="text-slate-500">· ${c} ${unidad}</span></li>`).join('')}</ol>`
                           : '<p class="text-xs text-slate-400 italic">Nada que destacar.</p>'}
        </div>`;
    return `
        <div class="card p-4 mb-4" id="rvz-resumen">
            <div class="flex flex-wrap justify-between items-start gap-2 mb-3">
                <div>
                    <h4 class="font-bold text-sm text-slate-800">Resumen gerencial${etiquetaFiltro ? ' · ' + escapeHtml(etiquetaFiltro) : ''}</h4>
                    <p class="text-[10px] text-slate-500">Al ${fmtDate(k.hoy)} · variación contra el domingo ${fmtDate(k.domPasado)} · semáforo: verde bien, ámbar atención, rojo actuar</p>
                </div>
            </div>
            <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
                ${kpis.map(x => `
                    <div class="rounded-lg bg-${SEM[x.sem]}-50 border border-${SEM[x.sem]}-200 p-3">
                        <p class="text-[10px] font-semibold uppercase tracking-wider text-${SEM[x.sem]}-800">${x.sem !== 'neutro' ? '● ' : ''}${x.t}</p>
                        <p class="text-3xl font-bold text-${SEM[x.sem]}-700 leading-tight">${x.v}</p>
                        <p class="text-[10px] text-slate-600">${x.s}</p>
                        <p class="text-[10px] mt-1">${x.d}</p>
                    </div>`).join('')}
            </div>
            <div class="mt-4 pt-3 border-t border-slate-200">
                <p class="text-xs font-bold text-slate-800 mb-2"><i class="fa-solid fa-crosshairs text-red-600"></i> Dónde actuar</p>
                <div class="grid md:grid-cols-4 gap-4">
                    ${foco('Sellos con más vencidos', k.focos.sellos, 'vencidos')}
                    ${foco('Empresas con más abiertos', k.focos.empresas, 'abiertos')}
                    ${foco('Subcontratas (A-) con más abiertos', k.focos.subcontratas, 'abiertos')}
                    ${foco('Responsables con más vencidos', k.focos.responsables, 'vencidos')}
                </div>
            </div>
        </div>`;
}

// ---------------------------------------------------------------------
// PDF DEL INFORME: una sección por sub-pestaña, con los filtros aplicados.
// Dibuja cada sub-pestaña en la página (tapada por un aviso), la fotografía
// por bloques (fila a fila en las cuadrículas) y la acomoda en hojas A4.
// ---------------------------------------------------------------------
let generandoPdf = false;

async function fotografiar(el) {
    const fondo = getComputedStyle(document.body).backgroundColor || '#ffffff';
    return await html2canvas(el, { scale: 2, backgroundColor: fondo, logging: false, ignoreElements: n => n.hasAttribute?.('data-no-pdf') });
}

/**
 * Bloques de una sub-pestaña para el PDF. Cada bloque es una fila: un elemento
 * suelto (ancho completo) o una fila de tarjetas de una cuadrícula, cada una
 * fotografiada aparte y ubicada en su misma columna.
 */
async function bloquesDeVista(cont, pxPorMm) {
    const base = cont.getBoundingClientRect().left;
    const bloques = [];
    for (const hijo of [...cont.children]) {
        if (hijo.hasAttribute('data-no-pdf') || !hijo.offsetHeight) continue;
        if (getComputedStyle(hijo).display !== 'grid') {
            bloques.push([{ canvas: await fotografiar(hijo), x: 0, w: hijo.offsetWidth / pxPorMm }]);
            continue;
        }
        const filas = new Map();
        [...hijo.children].forEach(c => {
            if (!c.offsetHeight) return;
            const y = Math.round(c.getBoundingClientRect().top);
            (filas.get(y) || filas.set(y, []).get(y)).push(c);
        });
        for (const y of [...filas.keys()].sort((a, b) => a - b)) {
            const fila = [];
            for (const c of filas.get(y)) {
                const r = c.getBoundingClientRect();
                fila.push({ canvas: await fotografiar(c), x: (r.left - base) / pxPorMm, w: r.width / pxPorMm });
            }
            bloques.push(fila);
        }
    }
    return bloques;
}

window.pdfInformeRevizto = async function () {
    if (generandoPdf) return;
    if (!window.html2canvas || !window.jspdf) { toast('No se pudo preparar el PDF.'); return; }
    const cont = document.getElementById('rvz-vista');
    if (!cont) return;
    generandoPdf = true;
    const vistaAntes = vista, yAntes = window.scrollY;
    const aviso = document.createElement('div');
    aviso.setAttribute('data-no-pdf', '');
    aviso.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(15,29,48,.55);display:flex;align-items:center;justify-content:center';
    aviso.innerHTML = '<div style="background:#fff;padding:18px 26px;border-radius:10px;font-size:14px;color:#0F1D30"><i class="fa-solid fa-spinner fa-spin"></i> <span id="rvz-pdf-paso">Generando PDF…</span></div>';
    document.body.appendChild(aviso);
    const animacion = Chart.defaults.animation;
    Chart.defaults.animation = false;
    opc.pdf = true;
    try {
        const { jsPDF } = window.jspdf;
        const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
        const W = pdf.internal.pageSize.getWidth(), H = pdf.internal.pageSize.getHeight(), m = 10, cab = 16;
        const anchoUtil = W - 2 * m, altoUtil = H - m - (m + cab);
        const lista = aplicarFiltros(cache.issues);
        const hoy = hoyLima();
        const filtros = etiquetaFiltros();
        const generado = fmtHora(new Date().toISOString());
        const encabezado = (titulo, pagina) => {
            if (pagina > 1) pdf.addPage();
            pdf.setFontSize(13); pdf.setFont(undefined, 'bold'); pdf.setTextColor(15, 29, 48);
            pdf.text(`Issues Revizto · ${cache.cfg?.proyecto_nombre || ''} · ${titulo}`, m, m + 4);
            pdf.setFontSize(8); pdf.setFont(undefined, 'normal'); pdf.setTextColor(100, 116, 139);
            pdf.text(`${lista.length} de ${cache.issues.length} issues${filtros ? ' · filtros: ' + filtros : ' · sin filtros'} · generado ${generado} (hora Lima)`, m, m + 10, { maxWidth: anchoUtil });
        };
        let pagina = 0;
        for (const [id, titulo] of VISTAS) {
            document.getElementById('rvz-pdf-paso').textContent = `Generando PDF… ${titulo}`;
            vista = id;
            Object.keys(state.charts).filter(k => k.startsWith('rvz')).forEach(k => { state.charts[k]?.destroy(); delete state.charts[k]; });
            cont.innerHTML = htmlVista(lista, hoy, cache.cfg);
            graficasVista(lista, hoy);
            await new Promise(r => requestAnimationFrame(() => setTimeout(r, 60)));
            const pxPorMm = cont.offsetWidth / anchoUtil;
            const bloques = await bloquesDeVista(cont, pxPorMm);
            encabezado(titulo, ++pagina);
            let y = m + cab;
            for (const fila of bloques) {
                // Alto de la fila; si no entra en una hoja, se reduce toda la fila
                let alto = Math.max(...fila.map(f => f.canvas.height * f.w / f.canvas.width));
                const k = alto > altoUtil ? altoUtil / alto : 1;
                alto *= k;
                if (y + alto > H - m + 0.5) { encabezado(titulo + ' (cont.)', ++pagina); y = m + cab; }
                for (const f of fila) {
                    const w = f.w * k, h = f.canvas.height * w / f.canvas.width;
                    pdf.addImage(f.canvas.toDataURL('image/jpeg', 0.9), 'JPEG', m + f.x * k, y, w, h);
                }
                y += alto + 3;
            }
        }
        pdf.save(`informe-issues-revizto-${hoy}.pdf`);
    } catch (e) {
        toast('No se pudo generar el PDF: ' + e.message);
    } finally {
        opc.pdf = false;
        Chart.defaults.animation = animacion;
        vista = vistaAntes;
        aviso.remove();
        generandoPdf = false;
        const c = document.getElementById('view-container');
        if (c && state.currentTab === 'revizto') { dibujar(c); window.scrollTo(0, yAntes); }
    }
};

// ---------------------------------------------------------------------
// TODOS LOS ISSUES
// ---------------------------------------------------------------------
function htmlTodos(lista) {
    const n = (e) => lista.filter(i => i.estado === e).length;
    const dims = [contar(lista, empresaDe).length, contar(lista, selloDe).length, contar(lista, zonaDe).length, contar(lista, nivelDe).length];
    const cols = [colNumero, colTexto('Título', i => i.titulo), colEstado, colTexto('Prioridad', i => i.prioridad), colTexto('Sello', selloDe),
        colTexto('Asignado', asignadoDe), colTexto('Empresa', empresaDe), colTexto('Zona', zonaDe), colTexto('Nivel', nivelDe),
        colFecha('Creado', i => i.dCreado), colFecha('Fecha límite', i => i.vence)];
    const orden = [...lista].sort((a, b) => (b.numero || 0) - (a.numero || 0));
    registrarTabla(orden, cols, 'issues');
    return `
        ${tarjetas([
            { t: 'Issues', v: lista.length },
            ...ESTADOS.map(e => ({ t: e, v: n(e), s: pct(n(e), lista.length) + '%', borde: COLOR_ESTADO[e] }))
        ])}
        <div class="grid lg:grid-cols-3 gap-4">
            ${caja('rvz-dona', 'Issues por estado', 'Estado actual en Revizto', 280)}
            ${caja('rvz-t-empresa', 'Por empresa asignada', 'Empresa del asignado (miembros del proyecto en Revizto)', 280, 'lg:col-span-2')}
        </div>
        <div class="grid lg:grid-cols-2 gap-4 mt-4">
            ${caja('rvz-t-sello', 'Por sello (especialidad)', 'Sin sello = GENERAL', altoBarras(dims[1]))}
            ${caja('rvz-t-prioridad', 'Por prioridad', 'Prioridad en Revizto', altoBarras(6))}
            ${caja('rvz-t-zona', 'Por zona', 'Zona de la ubicación del issue', altoBarras(Math.min(30, dims[2])))}
            ${caja('rvz-t-nivel', 'Por nivel', 'Nivel de la ubicación del issue', altoBarras(Math.min(30, dims[3])))}
            ${caja('rvz-t-sub', 'Por subcontrata (etiquetas A-)', 'Un issue con dos subcontratas cuenta en ambas', altoBarras(Math.min(30, contar(lista, i => i.subcontratas).length)))}
            ${caja('rvz-t-tipo', 'Por tipo (etiquetas B-)', 'Un issue con dos tipos cuenta en ambos', altoBarras(Math.min(30, contar(lista, i => i.tipos).length)))}
            ${caja('rvz-t-esp', '¿Requiere especialista? (etiquetas C-)', 'Por estado', altoBarras(3))}
        </div>
        ${tabla(orden, cols, 'Lista de issues', 'Ordenados del más nuevo al más antiguo. El número abre el issue en Revizto.')}`;
}

function graficasTodos(lista) {
    const estados = ordenarValores('estado', new Set(lista.map(i => i.estado)));
    grafica('rvz-dona', {
        type: 'doughnut',
        data: { labels: estados, datasets: [{ data: estados.map(e => lista.filter(i => i.estado === e).length), backgroundColor: estados.map(e => COLOR_ESTADO[e] || '#94a3b8') }] },
        options: { responsive: true, maintainAspectRatio: false, cutout: '55%', plugins: { legend: leyenda } }
    });
    barrasPorEstado('rvz-t-empresa', lista, empresaDe);
    barrasPorEstado('rvz-t-sello', lista, selloDe);
    barrasPorEstado('rvz-t-prioridad', lista, i => i.prioridad || 'Sin prioridad');
    barrasPorEstado('rvz-t-zona', lista, zonaDe);
    barrasPorEstado('rvz-t-nivel', lista, nivelDe);
    barrasPorEstado('rvz-t-sub', lista, i => i.subcontratas);
    barrasPorEstado('rvz-t-tipo', lista, i => i.tipos);
    barrasPorEstado('rvz-t-esp', lista, i => i.especialista === 'Sí' ? 'Requiere especialista' : i.especialista === 'No' ? 'No requiere' : 'Sin etiqueta C-');
}

// ---------------------------------------------------------------------
// RESUELTOS / CERRADOS
// ---------------------------------------------------------------------
// Igual que Power BI de Revizto:
//  días para resolver = creado → última vez en Solved (solo issues que pasaron por Solved)
//  días para cerrar   = última vez en Solved (o creado, si nunca pasó por Solved) → Closed
const diasResolver = (i) => (i.dSolved && i.dCreado) ? Math.max(0, diasEntre(i.dCreado, i.dSolved)) : null;
const diasCerrar = (i) => (i.dCerrado && i.dCreado) ? Math.max(0, diasEntre(i.dSolved && i.dSolved <= i.dCerrado ? i.dSolved : i.dCreado, i.dCerrado)) : null;

function htmlResueltos(todos) {
    const lista = todos.filter(i => i.resuelto);
    if (!lista.length) return aviso('No hay issues resueltos con estos filtros.');
    const pr = promedio(lista.map(diasResolver).filter(x => x != null));
    const pc = promedio(lista.map(diasCerrar).filter(x => x != null));
    const nEmp = contar(lista, empresaDe).length, nAut = contar(lista, empresaAutorDe).length;
    const cols = [colNumero, colTexto('Título', i => i.titulo), colEstado, colTexto('Asignado', asignadoDe), colTexto('Empresa', empresaDe),
        colTexto('Reportó', autorDe), colFecha('Creado', i => i.dCreado), colFecha('Resuelto', i => i.dResuelto), colFecha('Último Solved', i => i.dSolved), colFecha('Cerrado', i => i.dCerrado),
        { t: 'Días resolver', num: true, v: i => diasResolver(i) ?? '–', csv: diasResolver },
        { t: 'Días cerrar', num: true, v: i => diasCerrar(i) ?? '–', csv: diasCerrar }];
    const orden = [...lista].sort((a, b) => String(b.dResuelto || '').localeCompare(String(a.dResuelto || '')));
    registrarTabla(orden, cols, 'issues-resueltos');
    return `
        ${tarjetas([
            { t: 'Issues resueltos', v: lista.length, s: `${lista.filter(i => i.cerrado).length} Closed · ${lista.filter(i => !i.cerrado).length} Solved` },
            { t: 'Días promedio para resolver', v: pr ?? '–', s: `creado → Solved (${lista.filter(i => diasResolver(i) != null).length} issues que pasaron por Solved)` },
            { t: 'Días promedio para cerrar', v: pc ?? '–', s: 'Solved → Closed (o creado → Closed si no pasó por Solved)' }
        ])}
        <div class="grid lg:grid-cols-2 gap-4">
            ${caja('rvz-r-asig', 'Días promedio para resolver por asignado', 'Los 25 más lentos', altoBarras(Math.min(25, contar(lista, asignadoDe).length)))}
            ${caja('rvz-r-emp', 'Días promedio para resolver por empresa asignada', 'Empresa del asignado', altoBarras(nEmp))}
            ${caja('rvz-r-aut', 'Días promedio para cerrar por reportador', 'Quien reportó el issue (los 25 más lentos)', altoBarras(Math.min(25, contar(lista.filter(i => i.cerrado), autorDe).length)))}
            ${caja('rvz-r-empaut', 'Días promedio para cerrar por empresa del reportador', 'Empresa de quien reportó', altoBarras(nAut))}
        </div>
        ${tabla(orden, cols, 'Issues resueltos', 'Del resuelto más reciente al más antiguo.')}`;
}

function graficasResueltos(todos) {
    const lista = todos.filter(i => i.resuelto);
    const azul = '#0284c7', verde = '#059669';
    barrasPromedio('rvz-r-asig', lista, asignadoDe, diasResolver, azul);
    barrasPromedio('rvz-r-emp', lista, empresaDe, diasResolver, azul);
    barrasPromedio('rvz-r-aut', lista, autorDe, diasCerrar, verde);
    barrasPromedio('rvz-r-empaut', lista, empresaAutorDe, diasCerrar, verde);
}

// ---------------------------------------------------------------------
// LÍNEA DE TIEMPO (acumulados semanales)
// ---------------------------------------------------------------------
/** Lunes de cada semana desde la primera creación hasta la semana en curso (máx. 3 años). */
function semanasDesde(lista, hoy) {
    const lunesHoy = lunesDeSemana(hoy);
    const primero = lista.map(i => i.dCreado).filter(Boolean).sort()[0];
    if (!primero) return [];
    const n = Math.min(Math.floor(diasEntre(lunesDeSemana(primero), lunesHoy) / 7) + 1, 156);
    return Array.from({ length: n }, (_, k) => sumarDias(lunesHoy, -7 * (n - 1 - k)));
}
const corteSemana = (l, hoy) => (sumarDias(l, 6) > hoy ? hoy : sumarDias(l, 6));
function contarHasta(fechas, cortes) {
    const a = fechas.filter(Boolean).sort();
    let k = 0;
    return cortes.map(c => { while (k < a.length && a[k] <= c) k++; return k; });
}

function htmlLinea() {
    return `
        ${caja('rvz-l-acum', 'Acumulado: creados, con vencimiento, resueltos, cerrados y abiertos', 'Por semana (al domingo). Con vencimiento = issues cuya fecha límite ya llegó. Abiertos = creados − resueltos.', 340)}
        <div class="mt-4">${caja('rvz-l-avance', 'Avance de resolución', '% de issues resueltos (Solved o Closed) vs. abiertos (Open o In progress) al cierre de cada semana', 260)}</div>
        <div class="card p-4 mt-4">
            <div class="flex flex-wrap justify-between items-start gap-2">
                <div>
                    <h4 class="font-bold text-sm text-slate-800">Tendencia semanal</h4>
                    <p class="text-[10px] text-slate-500 mb-2">Creados y resueltos por semana (lunes a domingo) y abiertos al cierre de cada semana</p>
                </div>
                <select class="inp text-xs w-auto" data-no-pdf onchange="window.setOpcRevizto('semanas', Number(this.value))">
                    ${[[4, '4 semanas'], [8, '8 semanas'], [26, '26 semanas'], [0, 'Todo']].map(([n, t]) => `<option value="${n}" ${n === opc.semanas ? 'selected' : ''}>${t}</option>`).join('')}
                </select>
            </div>
            <div class="chart-box" style="height:300px"><canvas id="rvz-l-tendencia"></canvas></div>
        </div>`;
}

function graficasLinea(lista, hoy) {
    const c = { sky: colorTema('--chart-line', '#0F1D30'), acc: colorTema('--accent', '#F59E0B') };
    const semanas = semanasDesde(lista, hoy);
    const el = document.getElementById('rvz-l-acum');
    if (!semanas.length) { sinDatos(el); return; }
    const cortes = semanas.map(l => corteSemana(l, hoy));
    const creados = contarHasta(lista.map(i => i.dCreado), cortes);
    const vencen = contarHasta(lista.map(i => i.vence), cortes);
    const resueltos = contarHasta(lista.map(i => i.dResuelto), cortes);
    const cerrados = contarHasta(lista.map(i => i.dCerrado), cortes);
    const abiertos = creados.map((x, k) => x - resueltos[k]);
    const labels = semanas.map(l => fmtDate(l));
    const linea = (label, data, color, extra = {}) => ({ label, data, borderColor: color, backgroundColor: color, pointRadius: 0, tension: .2, borderWidth: 2, ...extra });
    grafica('rvz-l-acum', {
        type: 'line',
        data: { labels, datasets: [
            linea('Creados', creados, '#334155'),
            linea('Con vencimiento', vencen, '#94a3b8', { borderDash: [4, 3] }),
            linea('Resueltos', resueltos, '#34d399'),
            linea('Cerrados', cerrados, '#047857'),
            linea('Abiertos (Open + In progress)', abiertos, '#db2777')
        ] },
        options: {
            responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
            plugins: { legend: leyenda, tooltip: { callbacks: { title: it => 'Semana del ' + it[0].label } } },
            scales: { x: { ticks: { maxTicksLimit: 14, font: { size: 10 } } }, y: { beginAtZero: true, ticks: { precision: 0 } } }
        }
    });
    const pRes = creados.map((x, k) => x ? Math.round(resueltos[k] * 1000 / x) / 10 : null);
    grafica('rvz-l-avance', {
        type: 'line',
        data: { labels, datasets: [
            { label: '% resueltos', data: pRes, borderColor: '#047857', backgroundColor: 'rgba(5,150,105,.45)', fill: 'origin', pointRadius: 0, tension: .2 },
            { label: '% abiertos', data: pRes.map(x => x == null ? null : 100), borderColor: '#dc2626', backgroundColor: 'rgba(220,38,38,.25)', fill: '-1', pointRadius: 0, borderWidth: 1 }
        ] },
        options: {
            responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
            plugins: { legend: leyenda, tooltip: { callbacks: {
                title: it => 'Semana del ' + it[0].label,
                label: ctx => ctx.datasetIndex === 0 ? `Resueltos: ${ctx.parsed.y}%` : `Abiertos: ${Math.round((100 - pRes[ctx.dataIndex]) * 10) / 10}%`
            } } },
            scales: { x: { ticks: { maxTicksLimit: 14, font: { size: 10 } } }, y: { min: 0, max: 100, ticks: { callback: v => v + '%' } } }
        }
    });
    graficaTendencia(lista, hoy, c);
}

function graficaTendencia(lista, hoy, c) {
    const el = document.getElementById('rvz-l-tendencia');
    if (!el) return;
    const lunesHoy = lunesDeSemana(hoy);
    let n = opc.semanas;
    if (!n) {
        const primero = lista.map(i => i.dCreado).filter(Boolean).sort()[0];
        n = primero ? Math.min(Math.floor(diasEntre(lunesDeSemana(primero), lunesHoy) / 7) + 1, 156) : 8;
    }
    const semanas = Array.from({ length: n }, (_, k) => sumarDias(lunesHoy, -7 * (n - 1 - k)));
    const enSemana = (d, l) => d && d >= l && d <= sumarDias(l, 6);
    const creados = semanas.map(l => lista.filter(i => enSemana(i.dCreado, l)).length);
    const resueltos = semanas.map(l => lista.filter(i => enSemana(i.dResuelto, l)).length);
    const abiertosFin = semanas.map(l => { const dom = sumarDias(l, 6); return lista.filter(i => i.dCreado && i.dCreado <= dom && !(i.dResuelto && i.dResuelto <= dom)).length; });
    grafica('rvz-l-tendencia', {
        data: {
            labels: semanas.map(l => fmtDate(l)),
            datasets: [
                { type: 'bar', label: 'Creados', data: creados, backgroundColor: c.acc, order: 2 },
                { type: 'bar', label: 'Resueltos', data: resueltos, backgroundColor: '#059669', order: 2 },
                { type: 'line', label: 'Abiertos al cierre de la semana', data: abiertosFin, borderColor: c.sky, backgroundColor: c.sky, tension: .25, yAxisID: 'y2', order: 1 }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            plugins: { legend: leyenda, tooltip: { callbacks: { title: it => 'Semana del ' + it[0].label } } },
            scales: {
                y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: 'Creados / resueltos', font: { size: 10 } } },
                y2: { beginAtZero: true, position: 'right', grid: { drawOnChartArea: false }, ticks: { precision: 0 }, title: { display: true, text: 'Abiertos', font: { size: 10 } } }
            }
        }
    });
}

// ---------------------------------------------------------------------
// RESOLUCIÓN POR EMPRESA + evolución por subcontrata (A-)
// ---------------------------------------------------------------------
function htmlEmpresa(lista) {
    const subs = contar(aplicarFiltros(cache.issues, 'subcontrata'), i => i.subcontratas).map(p => p[0]).filter(x => x !== 'Sin definir');
    if (opc.comparar === null) opc.comparar = subs.slice(0, MAX_COMPARAR);
    opc.comparar = opc.comparar.filter(x => subs.includes(x));
    const boton = (modo, txt) => `<button onclick="window.setOpcRevizto('modoEvol','${modo}')" class="px-2 py-1 ${opc.modoEvol === modo ? 'bg-sky-600 text-white' : 'border border-slate-300 hover:bg-slate-50'}">${txt}</button>`;
    const titulo = opc.modoEvol === 'comparar'
        ? 'Comparar avance entre subcontratas (A-)'
        : `Evolución ${filtro.subcontrata ? 'de ' + escapeHtml(filtro.subcontrata) : '(todas las subcontratas)'}`;
    const sub = opc.modoEvol === 'comparar'
        ? `% de avance acumulado por semana (resueltos ÷ reportados hasta ese domingo). Marca hasta ${MAX_COMPARAR}. No usa el filtro de subcontrata.`
        : 'Reportados vs. resueltos acumulados por semana: el espacio entre las curvas es lo pendiente.';
    const resumenEmp = contar(lista.filter(i => i.resuelto), empresaDe);
    return `
        ${caja('rvz-e-acum', 'Resueltos acumulados por empresa asignada', `Por semana, según la fecha de resolución. ${resumenEmp.slice(0, 4).map(([e, n]) => `${escapeHtml(e)}: ${n}`).join(' · ')}`, 380)}
        <div class="card p-4 mt-4">
            <div class="flex flex-wrap justify-between items-start gap-2">
                <div>
                    <h4 class="font-bold text-sm text-slate-800">${titulo}</h4>
                    <p class="text-[10px] text-slate-500 mb-2">${sub}</p>
                </div>
                <div class="flex text-xs rounded overflow-hidden" data-no-pdf>${boton('curva', 'Curva')}${boton('comparar', 'Comparar')}</div>
            </div>
            ${opc.modoEvol === 'comparar' ? `
                <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] mb-2 max-h-24 overflow-y-auto">
                    ${subs.map(s => {
                        const on = opc.comparar.includes(s);
                        const lleno = !on && opc.comparar.length >= MAX_COMPARAR;
                        return `<label class="${lleno ? 'text-slate-400' : ''}"><input type="checkbox" ${on ? 'checked' : ''} ${lleno ? 'disabled' : ''} data-sub="${escapeHtml(s)}" onchange="window.toggleCompararRevizto(this.dataset.sub, this.checked)"> ${escapeHtml(s)}</label>`;
                    }).join('') || '<span class="text-slate-400 italic">Sin etiquetas A-.</span>'}
                </div>` : ''}
            <div class="chart-box" style="height:320px"><canvas id="rvz-evolucion"></canvas></div>
        </div>`;
}

function graficasEmpresa(lista, hoy) {
    const c = { acc: colorTema('--accent', '#F59E0B') };
    const res = lista.filter(i => i.resuelto && i.dResuelto);
    const el = document.getElementById('rvz-e-acum');
    const semanas = semanasDesde(lista, hoy);
    if (!res.length || !semanas.length) sinDatos(el, 'Sin issues resueltos.');
    else {
        const cortes = semanas.map(l => corteSemana(l, hoy));
        const empresas = contar(res, empresaDe).map(p => p[0]);
        grafica('rvz-e-acum', {
            type: 'line',
            data: {
                labels: semanas.map(l => fmtDate(l)),
                datasets: empresas.map((e, k) => {
                    const col = PALETA[k % PALETA.length];
                    return { label: e, data: contarHasta(res.filter(i => empresaDe(i) === e).map(i => i.dResuelto), cortes), borderColor: col, backgroundColor: col + 'B3', fill: k === 0 ? 'origin' : '-1', pointRadius: 0, tension: .2, borderWidth: 1 };
                })
            },
            options: {
                responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
                plugins: { legend: { ...leyenda, position: 'right' }, tooltip: { itemSort: (a, b) => b.parsed.y - a.parsed.y, filter: it => it.parsed.y > 0, callbacks: { title: it => 'Semana del ' + it[0].label } } },
                scales: { x: { ticks: { maxTicksLimit: 14, font: { size: 10 } } }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: 'Resueltos acumulados', font: { size: 10 } } } }
            }
        });
    }
    if (opc.modoEvol === 'comparar') graficaComparar(aplicarFiltros(cache.issues, 'subcontrata'), hoy);
    else graficaBurnup(lista, hoy, c);
}

function acumulado(lista, semanas, hoy) {
    const cortes = semanas.map(l => corteSemana(l, hoy));
    const r = contarHasta(lista.map(i => i.dCreado), cortes);
    const c = contarHasta(lista.map(i => i.dResuelto), cortes);
    return r.map((x, k) => ({ r: x, c: c[k], pct: x ? Math.round(c[k] * 1000 / x) / 10 : null }));
}

function graficaBurnup(lista, hoy, c) {
    const el = document.getElementById('rvz-evolucion');
    if (!el) return;
    const semanas = semanasDesde(lista, hoy);
    if (!semanas.length) { sinDatos(el); return; }
    const acc = acumulado(lista, semanas, hoy);
    grafica('rvz-evolucion', {
        type: 'line',
        data: {
            labels: semanas.map(l => fmtDate(l)),
            datasets: [
                { label: 'Reportados (acumulado)', data: acc.map(x => x.r), borderColor: '#94a3b8', backgroundColor: 'rgba(148,163,184,.25)', fill: 'origin', pointRadius: 0, tension: .2, order: 3 },
                { label: 'Resueltos (acumulado)', data: acc.map(x => x.c), borderColor: '#059669', backgroundColor: 'rgba(5,150,105,.35)', fill: 'origin', pointRadius: 0, tension: .2, order: 2 },
                { label: '% de avance', data: acc.map(x => x.pct), borderColor: c.acc, backgroundColor: c.acc, borderWidth: 2, borderDash: [5, 3], pointRadius: 0, tension: .2, yAxisID: 'y2', order: 1 }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: leyenda,
                tooltip: { callbacks: {
                    title: it => 'Semana del ' + it[0].label,
                    label: ctx => ctx.dataset.yAxisID === 'y2' ? `% de avance: ${ctx.parsed.y ?? '–'}%` : `${ctx.dataset.label}: ${ctx.parsed.y}`,
                    afterBody: it => { const x = acc[it[0].dataIndex]; return `Pendientes: ${x.r - x.c}`; }
                } }
            },
            scales: {
                x: { ticks: { maxTicksLimit: 14, font: { size: 10 } } },
                y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: 'Issues', font: { size: 10 } } },
                y2: { beginAtZero: true, max: 100, position: 'right', grid: { drawOnChartArea: false }, ticks: { callback: v => v + '%' } }
            }
        }
    });
}

function graficaComparar(base, hoy) {
    const el = document.getElementById('rvz-evolucion');
    if (!el) return;
    const elegidas = opc.comparar || [];
    if (!elegidas.length) { sinDatos(el, 'Marca al menos una subcontrata.'); return; }
    const listas = elegidas.map(s => base.filter(i => (i.subcontratas || []).includes(s)));
    const semanas = semanasDesde(listas.flat(), hoy);
    if (!semanas.length) { sinDatos(el); return; }
    const series = listas.map(l => acumulado(l, semanas, hoy));
    grafica('rvz-evolucion', {
        type: 'line',
        data: {
            labels: semanas.map(l => fmtDate(l)),
            datasets: elegidas.map((s, k) => ({
                label: s, data: series[k].map(x => x.pct), _acc: series[k],
                borderColor: PALETA[k], backgroundColor: PALETA[k], borderWidth: 2, pointRadius: 0, tension: .2, spanGaps: false
            }))
        },
        options: {
            responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: leyenda,
                tooltip: { callbacks: {
                    title: it => 'Semana del ' + it[0].label,
                    label: ctx => { const x = ctx.dataset._acc[ctx.dataIndex]; return `${ctx.dataset.label}: ${ctx.parsed.y ?? '–'}% (${x.c} de ${x.r})`; }
                } }
            },
            scales: {
                x: { ticks: { maxTicksLimit: 14, font: { size: 10 } } },
                y: { beginAtZero: true, max: 100, ticks: { callback: v => v + '%' }, title: { display: true, text: '% de avance acumulado', font: { size: 10 } } }
            }
        }
    });
}

// ---------------------------------------------------------------------
// ABIERTOS / EN PROGRESO
// ---------------------------------------------------------------------
const hoyCache = () => hoyLima();
const asigEmpDe = (i) => i.asignado ? `${i.asignado} · ${empresaDe(i)}` : 'Sin asignar';
const diasParaVencer = (i) => i.vence ? diasEntre(hoyCache(), i.vence) : null;

function htmlAbiertos(todos, hoy) {
    const lista = todos.filter(i => !i.resuelto);
    if (!lista.length) return aviso('No hay issues abiertos con estos filtros.');
    const vencidos = lista.filter(i => i.vence && i.vence < hoy);
    const conFecha = lista.filter(i => i.vence);
    const pv = promedio(conFecha.map(diasParaVencer));
    const cols = [colNumero, colTexto('Título', i => i.titulo), colEstado, colTexto('Prioridad', i => i.prioridad), colTexto('Sello', selloDe),
        colTexto('Asignado', asignadoDe), colTexto('Empresa', empresaDe), colFecha('Creado', i => i.dCreado),
        { t: 'Días transcurridos', num: true, v: i => i.dCreado ? diasEntre(i.dCreado, hoy) : '–', csv: i => i.dCreado ? diasEntre(i.dCreado, hoy) : '' },
        colFecha('Fecha límite', i => i.vence),
        { t: 'Días para vencer', num: true, v: i => diasParaVencer(i) ?? '–', csv: diasParaVencer, cls: i => (diasParaVencer(i) ?? 1) < 0 ? 'text-red-600 font-semibold' : '' }];
    const orden = [...lista].sort((a, b) => (diasParaVencer(a) ?? 1e9) - (diasParaVencer(b) ?? 1e9) || (a.numero || 0) - (b.numero || 0));
    registrarTabla(orden, cols, 'issues-abiertos');
    const nAsig = new Set(conFecha.map(asigEmpDe)).size;
    return `
        ${tarjetas([
            { t: 'Abiertos', v: lista.length, s: `${lista.filter(i => i.estado === 'Open').length} Open · ${lista.filter(i => i.estado === 'In progress').length} In progress` },
            { t: 'Vencidos', v: vencidos.length, s: pct(vencidos.length, lista.length) + '% de los abiertos', cls: vencidos.length ? 'text-red-600' : 'text-slate-800', borde: '#dc2626' },
            { t: 'Días promedio para vencer', v: pv ?? '–', s: 'negativo = ya vencido (solo con fecha límite)', cls: (pv ?? 0) < 0 ? 'text-red-600' : 'text-slate-800' },
            { t: 'Sin fecha límite', v: lista.length - conFecha.length, s: pct(lista.length - conFecha.length, lista.length) + '% de los abiertos' }
        ])}
        <div class="grid lg:grid-cols-2 gap-4">
            ${caja('rvz-a-asig', 'Días promedio para vencer por asignado', 'Los 25 más atrasados · rojo = vencido', altoBarras(Math.min(25, nAsig)))}
            ${caja('rvz-a-emp', 'Días promedio para vencer por empresa', 'Empresa del asignado · rojo = vencido', altoBarras(new Set(conFecha.map(empresaDe)).size))}
            ${caja('rvz-a-prio', 'Días promedio para vencer por prioridad', 'Rojo = vencido', altoBarras(6))}
            ${caja('rvz-a-cant', 'Abiertos por empresa', 'Por estado', altoBarras(contar(lista, empresaDe).length))}
            ${caja('rvz-a-edad', 'Antigüedad de los abiertos', 'Días desde que se creó el issue')}
        </div>
        ${tabla(orden, cols, 'Issues abiertos', 'Ordenados por días para vencer (los más atrasados primero; sin fecha límite al final).')}`;
}

function graficasAbiertos(todos, hoy) {
    const lista = todos.filter(i => !i.resuelto);
    const azul = '#0284c7';
    barrasPromedio('rvz-a-asig', lista, asigEmpDe, diasParaVencer, azul, 25, true);
    barrasPromedio('rvz-a-emp', lista, empresaDe, diasParaVencer, azul, 30, true);
    barrasPromedio('rvz-a-prio', lista, i => i.prioridad || 'Sin prioridad', diasParaVencer, azul, 10, true);
    barrasPorEstado('rvz-a-cant', lista, empresaDe);
    const edades = lista.filter(i => i.dCreado).map(i => diasEntre(i.dCreado, hoy));
    const rangos = [['0–7 d', 0, 7], ['8–30 d', 8, 30], ['31–90 d', 31, 90], ['Más de 90 d', 91, Infinity]];
    grafica('rvz-a-edad', {
        type: 'bar',
        data: { labels: rangos.map(r => r[0]), datasets: [{ data: rangos.map(([, a, b]) => edades.filter(e => e >= a && e <= b).length), backgroundColor: ['#059669', '#0284c7', '#F59E0B', '#dc2626'], borderRadius: 3 }] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } }
    });
}

// ---------------------------------------------------------------------
// Cabecera fija: queda pegada bajo la cabecera de la app al bajar y se compacta.
// ---------------------------------------------------------------------
let escuchandoScroll = false;
// Al bajar, los filtros se ocultan y queda un botón "Filtros" para abrirlos sin subir.
let filtrosAbiertos = false;
const nFiltrosActivos = () => (filtro.desde || filtro.hasta ? 1 : 0) + CAMPOS_FILTRO.filter(([k]) => filtro[k]).length;
window.toggleFiltrosRevizto = function () {
    filtrosAbiertos = !filtrosAbiertos;
    document.getElementById('rvz-cabecera')?.classList.toggle('filtros-abiertos', filtrosAbiertos);
};
function ajustarCabecera() {
    const cab = document.getElementById('rvz-cabecera');
    if (!cab) return;
    // Queda pegada bajo la cabecera de la app (el menú ahora es lateral).
    const barra = document.querySelector('#app-screen header');
    const top = barra ? Math.max(0, Math.round(barra.getBoundingClientRect().bottom)) : 0;
    cab.style.top = top + 'px';
    // Con margen (histéresis): al compactarse cambia el alto de la cabecera y el
    // navegador mueve un poco el scroll; sin margen, cerca del tope parpadea.
    const marca = document.getElementById('rvz-cabecera-marca');
    if (!marca) return;
    const pasado = top - marca.getBoundingClientRect().top;
    const compacta = cab.classList.contains('compacta');
    if (!compacta && pasado > 40) cab.classList.add('compacta');
    else if (compacta && pasado <= 0) {
        cab.classList.remove('compacta');
        filtrosAbiertos = false; cab.classList.remove('filtros-abiertos');
    }
}
function activarCabeceraFija() {
    const cab = document.getElementById('rvz-cabecera');
    if (cab && !document.getElementById('rvz-cabecera-marca')) {
        cab.insertAdjacentHTML('beforebegin', '<div id="rvz-cabecera-marca" style="height:0"></div>');
    }
    if (!escuchandoScroll) {
        escuchandoScroll = true;
        window.addEventListener('scroll', ajustarCabecera, { passive: true });
        window.addEventListener('resize', ajustarCabecera);
    }
    ajustarCabecera();
}

function redibujarConservandoScroll() {
    const cont = document.getElementById('view-container');
    if (!cont || state.currentTab !== 'revizto') return;
    const y = window.scrollY;
    cont.style.minHeight = cont.offsetHeight + 'px';   // evita el salto mientras se redibuja
    dibujar(cont);
    window.scrollTo(0, y);
    requestAnimationFrame(() => { cont.style.minHeight = ''; window.scrollTo(0, y); });
}

window.setFiltroRevizto = function (clave, valor) {
    filtro[clave] = valor;
    opc.verTabla = 200;
    if (clave === 'sello') opc.comparar = null;
    redibujarConservandoScroll();
};
window.limpiarFiltrosRevizto = function () {
    filtro = { ...FILTRO_VACIO };
    opc.comparar = null;
    redibujarConservandoScroll();
};
window.setVistaRevizto = function (v) {
    vista = v;
    opc.verTabla = 200;
    const cont = document.getElementById('view-container');
    if (!cont) return;
    const marca = document.getElementById('rvz-cabecera-marca');
    const arriba = marca ? marca.getBoundingClientRect().top + window.scrollY : 0;
    const pegada = document.getElementById('rvz-cabecera')?.classList.contains('compacta');
    dibujar(cont);
    if (pegada) window.scrollTo(0, arriba);   // al cambiar de vista, empieza desde arriba de la vista
};
window.setOpcRevizto = function (clave, valor) {
    opc[clave] = valor;
    redibujarConservandoScroll();
};
window.toggleCompararRevizto = function (sub, on) {
    const set = new Set(opc.comparar || []);
    if (on && set.size < MAX_COMPARAR) set.add(sub); else set.delete(sub);
    opc.comparar = [...set];
    redibujarConservandoScroll();
};
window.masFilasRevizto = function () {
    opc.verTabla += 200;
    redibujarConservandoScroll();
};
window.csvRevizto = function () {
    const { lista, columnas, nombre } = ultimaTabla;
    const cel = (x) => { const s = String(x ?? ''); return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const filas = [columnas.map(c => c.t), ...lista.map(i => columnas.map(c => (c.csv ? c.csv(i) : '')))];
    const blob = new Blob(['﻿' + filas.map(f => f.map(cel).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${nombre}-revizto-${hoyLima()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

window.sincronizarRevizto = async function () {
    if (ocupado) return;
    ocupado = true;
    toast('Actualizando issues de Revizto… (puede tardar hasta 2 minutos)');
    try {
        const r = await llamarFuncion({ accion: 'sincronizar' });
        toast(`Revizto actualizado: ${r.issues} issues.${r.historial_pendientes ? ` Faltan ${r.historial_pendientes} historiales: vuelve a pulsar para seguir.` : ''}`);
    } catch (e) {
        toast('No se pudo actualizar: ' + e.message);
    } finally {
        ocupado = false;
        await cargar(true);
        window.renderView();
    }
};

// ---------------------------------------------------------------------
// Configuración > Revizto (solo admin)
// ---------------------------------------------------------------------
let proyectosDisponibles = [];

export function renderTarjetaRevizto() {
    if (!state.isAdmin) return '';
    return `<div class="card p-4 mb-4" id="revizto-config-card"><p class="text-xs text-slate-400">Cargando conexión con Revizto…</p></div>`;
}

export async function cargarTarjetaRevizto() {
    const el = document.getElementById('revizto-config-card');
    if (!el) return;
    await cargar(true);
    const cfg = cache.cfg;
    const encabezado = `
        <h3 class="font-bold text-sm text-slate-800">Revizto (dashboard de issues)</h3>
        <p class="text-[10px] text-slate-500 mb-3">Copia los issues del proyecto a la pestaña <b>Issues Revizto</b> cada día a las 11:00 pm (hora Lima). Los tokens quedan guardados en Supabase y la app no puede leerlos.</p>`;

    if (cache.falta022) {
        el.innerHTML = encabezado + `<p class="text-xs text-red-600">Falta ejecutar <b>sql/022_revizto_issues.sql</b>.</p>`;
        return;
    }
    const conectado = !!cfg?.conectado_en;
    const regionActual = cfg?.region || 'virginia';
    el.innerHTML = encabezado + `
        <div class="grid md:grid-cols-2 gap-4 text-xs">
            <div class="space-y-2">
                <p class="font-semibold text-slate-700">1. Conectar</p>
                ${conectado
                    ? `<p class="text-emerald-700">✓ Conectado (región <b>${escapeHtml(cfg.region)}</b>) desde ${fmtHora(cfg.conectado_en)}</p>`
                    : `<p class="text-slate-500">Sin conectar.</p>`}
                <label class="block">Región de la cuenta Revizto
                    <input id="rvz-region" list="rvz-regiones" class="inp text-xs w-full mt-1" value="${escapeHtml(regionActual)}">
                    <datalist id="rvz-regiones">${REGIONES.map(r => `<option value="${r}">`).join('')}</datalist>
                </label>
                <p class="text-[10px] text-slate-500">Abre Revizto con la cuenta del BIM Manager, genera el código de acceso y pégalo aquí (vence en pocos minutos).</p>
                <a href="https://ws.revizto.com/login?request=accessCode" target="_blank" rel="noopener" class="inline-block px-2 py-1 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-arrow-up-right-from-square"></i> Obtener código de acceso</a>
                <div class="flex gap-2">
                    <input id="rvz-codigo" class="inp text-xs flex-1" placeholder="Código de acceso de Revizto" autocomplete="off">
                    <button onclick="window.conectarRevizto()" class="px-3 py-1 bg-sky-600 text-white rounded hover:bg-sky-700">Conectar</button>
                </div>
                ${conectado ? `<button onclick="window.desconectarRevizto()" class="text-red-600 hover:underline text-[11px]">Desconectar</button>` : ''}
            </div>
            <div class="space-y-2">
                <p class="font-semibold text-slate-700">2. Proyecto</p>
                <p>${cfg?.proyecto_uuid ? `Proyecto: <b>${escapeHtml(cfg.proyecto_nombre || cfg.proyecto_uuid)}</b>` : '<span class="text-slate-500">Sin proyecto elegido.</span>'}</p>
                <div class="flex gap-2">
                    <select id="rvz-proyecto" class="inp text-xs flex-1" ${conectado ? '' : 'disabled'}>
                        ${proyectosDisponibles.length
                            ? proyectosDisponibles.map(p => `<option value="${escapeHtml(p.uuid)}" ${p.uuid === cfg?.proyecto_uuid ? 'selected' : ''}>${escapeHtml(p.nombre)}${p.licencia ? ' · ' + escapeHtml(p.licencia) : ''}</option>`).join('')
                            : '<option value="">Pulsa “Ver proyectos”</option>'}
                    </select>
                    <button onclick="window.verProyectosRevizto()" class="px-2 py-1 border border-slate-300 rounded hover:bg-slate-50" ${conectado ? '' : 'disabled'}>Ver proyectos</button>
                    <button onclick="window.elegirProyectoRevizto()" class="px-2 py-1 bg-sky-600 text-white rounded hover:bg-sky-700" ${proyectosDisponibles.length ? '' : 'disabled'}>Usar</button>
                </div>
                <p class="font-semibold text-slate-700 pt-2">3. Última actualización</p>
                <p>${cfg?.ultima_sync ? `${fmtHora(cfg.ultima_sync)} · ${cfg.ultima_sync_estado === 'ok'
                    ? `<span class="text-emerald-700">✓ ${escapeHtml(cfg.ultima_sync_detalle?.issues ?? 0)} issues, ${escapeHtml(cfg.ultima_sync_detalle?.miembros ?? 0)} miembros (${escapeHtml(cfg.ultima_sync_detalle?.origen || '')})</span>${cfg.ultima_sync_detalle?.historial_pendientes ? ` <span class="text-amber-700">· faltan ${escapeHtml(cfg.ultima_sync_detalle.historial_pendientes)} historiales</span>` : ''}`
                    : `<span class="text-red-600">${escapeHtml(cfg.ultima_sync_estado)}</span>`}` : 'Todavía no se actualiza.'}</p>
                ${cfg?.proyecto_uuid ? `<button onclick="window.sincronizarRevizto()" class="px-2 py-1 bg-sky-600 text-white rounded hover:bg-sky-700"><i class="fa-solid fa-rotate"></i> Actualizar ahora</button>` : ''}
                ${cfg?.ultima_sync_detalle?.campos_ejemplo?.length ? `<details class="text-[10px] text-slate-500"><summary class="cursor-pointer">Campos que envía Revizto (diagnóstico)</summary>${escapeHtml(cfg.ultima_sync_detalle.campos_ejemplo.join(', '))}</details>` : ''}
            </div>
        </div>`;
}

async function conBoton(fn, msgOk) {
    if (ocupado) return;
    ocupado = true;
    try {
        await fn();
        if (msgOk) toast(msgOk);
    } catch (e) {
        toast(e.message);
    } finally {
        ocupado = false;
        await cargarTarjetaRevizto();
    }
}

window.conectarRevizto = () => conBoton(async () => {
    const region = document.getElementById('rvz-region')?.value.trim().toLowerCase();
    const codigo = document.getElementById('rvz-codigo')?.value.trim();
    if (!codigo) throw new Error('Pega primero el código de acceso.');
    toast('Conectando con Revizto…');
    const r = await llamarFuncion({ accion: 'conectar', region, codigo });
    proyectosDisponibles = r.proyectos || [];
}, 'Conectado. Elige el proyecto y pulsa “Usar”.');

window.verProyectosRevizto = () => conBoton(async () => {
    const r = await llamarFuncion({ accion: 'proyectos' });
    proyectosDisponibles = r.proyectos || [];
    if (!proyectosDisponibles.length) throw new Error('Esta cuenta no ve proyectos en Revizto.');
});

window.elegirProyectoRevizto = () => conBoton(async () => {
    const sel = document.getElementById('rvz-proyecto');
    const p = proyectosDisponibles.find(x => x.uuid === sel?.value);
    if (!p) throw new Error('Elige un proyecto.');
    toast('Guardando y copiando issues…');
    const r = await llamarFuncion({ accion: 'elegir_proyecto', uuid: p.uuid, nombre: p.nombre });
    toast(`Listo: ${r.issues} issues copiados.`);
});

window.desconectarRevizto = () => {
    if (!confirm('¿Desconectar Revizto? Los issues ya copiados se quedan; la actualización diaria se detiene hasta volver a conectar.')) return;
    conBoton(() => llamarFuncion({ accion: 'desconectar' }), 'Revizto desconectado.');
};
