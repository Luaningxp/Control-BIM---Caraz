// =====================================================================
// ISSUES REVIZTO: pestaña de dashboard + tarjeta de conexión en Configuración
// Datos: tabla revizto_issues (sql/022_revizto_issues.sql), que llena la
// Edge Function "revizto" (supabase/functions/revizto/index.ts) una vez al
// día (11 pm Lima) o con el botón "Actualizar ahora" (solo admin).
// =====================================================================
import { colorTema } from './tema.js';
import { supabaseClient, state } from './db.js';
import { escapeHtml, toast, hoyLima, sumarDias, lunesDeSemana, fmtDate, nombreFormateado, TZ_PROYECTO } from './utils.js';

const COLUMNAS = 'uuid,numero,titulo,estado,cerrado,prioridad,asignado,autor,sello,sello_nombre,subcontratas,tipos,especialista,creado,vence,cerrado_en';
const SIN_SELLO = 'GENERAL (sin sello)';
const REGIONES = ['virginia', 'canada', 'ireland', 'frankfurt', 'london', 'sydney', 'tokyo', 'singapore', 'seoul', 'mumbai', 'saopaulo', 'dubai'];

let cache = { cargado: false, cfg: null, issues: [] };
let filtro = { semanas: 8, sello: '' };
let ocupado = false;

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------
const fmtFechaLima = new Intl.DateTimeFormat('en-CA', { timeZone: TZ_PROYECTO, year: 'numeric', month: '2-digit', day: '2-digit' });
const diaLima = (ts) => (ts ? fmtFechaLima.format(new Date(ts)) : null);
const fmtHora = (ts) => ts ? new Date(ts).toLocaleString('es-PE', { timeZone: TZ_PROYECTO, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
const diasEntre = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const selloDe = (i) => i.sello || i.sello_nombre || SIN_SELLO;

function nombrePersona(x) {
    if (!x) return 'Sin asignar';
    const p = (state.perfilesTodosCache || []).find(q => (q.email || '').toLowerCase() === String(x).toLowerCase());
    return p ? (nombreFormateado(p) || x) : x;
}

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

async function cargar(forzar = false) {
    if (cache.cargado && !forzar) return;
    const { data: cfg, error: e1 } = await supabaseClient.from('revizto_config').select('*').eq('id', 1).maybeSingle();
    if (e1) { cache = { cargado: true, cfg: null, issues: [], falta022: true }; return; }
    const issues = [];
    for (let desde = 0; desde < 50000; desde += 1000) {
        const { data, error } = await supabaseClient.from('revizto_issues').select(COLUMNAS).order('uuid').range(desde, desde + 999);
        if (error) break;
        issues.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    cache = { cargado: true, cfg, issues };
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

    if (cache.falta022) {
        container.innerHTML = aviso('Falta ejecutar el script <b>sql/022_revizto_issues.sql</b> en Supabase.');
        return;
    }
    if (!cfg?.proyecto_uuid) {
        container.innerHTML = aviso(state.isAdmin
            ? 'Revizto aún no está conectado. Conéctalo en <b>Configuración &gt; Revizto</b>.'
            : 'Revizto aún no está conectado. Un administrador debe conectarlo en Configuración.');
        return;
    }

    const sellos = [...new Set(issues.map(selloDe))].sort((a, b) => a.localeCompare(b, 'es'));
    const lista = filtro.sello ? issues.filter(i => selloDe(i) === filtro.sello) : issues;
    const hoy = hoyLima();
    const lunes = lunesDeSemana(hoy);
    const abiertos = lista.filter(i => !i.cerrado);
    const vencidos = abiertos.filter(i => i.vence && i.vence < hoy);
    const creadosSem = lista.filter(i => diaLima(i.creado) >= lunes);
    const cerradosSem = lista.filter(i => i.cerrado && diaLima(i.cerrado_en) >= lunes);
    const edades = abiertos.filter(i => i.creado).map(i => diasEntre(diaLima(i.creado), hoy));
    const edadProm = edades.length ? Math.round(edades.reduce((a, b) => a + b, 0) / edades.length) : 0;
    const conEspecialista = abiertos.filter(i => i.especialista === 'Sí').length;

    const tarjetas = [
        { label: 'Abiertos', value: abiertos.length, sub: `de ${lista.length} issues`, color: 'sky' },
        { label: 'Vencidos', value: vencidos.length, sub: 'abiertos con fecha límite pasada', color: 'red' },
        { label: 'Creados', value: creadosSem.length, sub: 'esta semana', color: 'amber' },
        { label: 'Cerrados', value: cerradosSem.length, sub: 'esta semana', color: 'emerald' },
        { label: 'Antigüedad', value: edadProm + ' d', sub: 'promedio de los abiertos', color: 'slate' },
        { label: 'Requieren especialista', value: conEspecialista, sub: 'abiertos con C-REQ. ESPECIALISTAS', color: 'violet' }
    ];

    const estadoSync = cfg.ultima_sync_estado === 'ok'
        ? `<span class="text-emerald-700">✓ Actualizado ${fmtHora(cfg.ultima_sync)}</span>`
        : cfg.ultima_sync_estado ? `<span class="text-red-600" title="${escapeHtml(cfg.ultima_sync_estado)}">⚠ Falló la última actualización (${fmtHora(cfg.ultima_sync)})</span>` : 'Sin actualizar aún';

    const caja = (id, titulo, sub, alto = 260) => `
        <div class="card p-4">
            <h4 class="font-bold text-sm text-slate-800">${titulo}</h4>
            <p class="text-[10px] text-slate-500 mb-2">${sub}</p>
            <div class="chart-box" style="height:${alto}px"><canvas id="${id}"></canvas></div>
        </div>`;

    container.innerHTML = `
        <div class="card p-4 mb-4">
            <div class="flex flex-wrap justify-between items-start gap-3">
                <div>
                    <h3 class="font-bold text-base text-slate-800">Issues de Revizto · ${escapeHtml(cfg.proyecto_nombre || '')}</h3>
                    <p class="text-[11px] text-slate-500">${estadoSync} · se actualiza solo cada día a las 11:00 pm (hora Lima)</p>
                </div>
                <div class="flex flex-wrap gap-2 items-center text-xs">
                    <label>Especialidad (sello)
                        <select class="inp text-xs ml-1" onchange="window.setFiltroRevizto('sello', this.value)">
                            <option value="">Todas</option>
                            ${sellos.map(s => `<option ${s === filtro.sello ? 'selected' : ''} value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
                        </select>
                    </label>
                    <label>Tendencia
                        <select class="inp text-xs ml-1" onchange="window.setFiltroRevizto('semanas', this.value)">
                            ${[[4, '4 semanas'], [8, '8 semanas'], [0, 'Todo']].map(([n, t]) => `<option value="${n}" ${n === filtro.semanas ? 'selected' : ''}>${t}</option>`).join('')}
                        </select>
                    </label>
                    ${state.isAdmin ? `<button onclick="window.sincronizarRevizto()" class="px-3 py-1.5 bg-sky-600 text-white rounded hover:bg-sky-700"><i class="fa-solid fa-rotate"></i> Actualizar ahora</button>` : ''}
                </div>
            </div>
            <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 mt-4">
                ${tarjetas.map(x => `
                    <div class="rounded-lg bg-${x.color}-50 border border-${x.color}-100 p-3">
                        <p class="text-[10px] font-semibold uppercase tracking-wider text-${x.color}-800">${x.label}</p>
                        <p class="text-3xl font-bold text-${x.color}-700 leading-tight">${x.value}</p>
                        <p class="text-[10px] text-slate-500">${x.sub}</p>
                    </div>`).join('')}
            </div>
        </div>

        ${caja('rvz-tendencia', 'Tendencia semanal', 'Creados y cerrados por semana (lunes a domingo) y abiertos al cierre de cada semana', 300)}
        <div class="grid lg:grid-cols-2 gap-4 mt-4">
            ${caja('rvz-sello', 'Abiertos por especialidad (sello)', 'Sin sello = GENERAL', alto(contar(abiertos, selloDe).length))}
            ${caja('rvz-especialista', '¿Requiere especialista? (etiquetas C-)', 'Abiertos por especialidad', alto(contar(abiertos, selloDe).length))}
            ${caja('rvz-estado', 'Abiertos por estado', 'Estado actual en Revizto', alto(contar(abiertos, i => i.estado).length))}
            ${caja('rvz-prioridad', 'Abiertos por prioridad', 'Prioridad en Revizto', alto(contar(abiertos, i => i.prioridad).length))}
            ${caja('rvz-subcontrata', 'Abiertos por subcontrata (etiquetas A-)', 'Un issue con dos subcontratas cuenta en ambas', alto(contar(abiertos, i => i.subcontratas).length))}
            ${caja('rvz-tipo', 'Abiertos por tipo (etiquetas B-)', 'Un issue con dos tipos cuenta en ambos', alto(contar(abiertos, i => i.tipos).length))}
            ${caja('rvz-asignado', 'Abiertos por asignado', 'Los 15 con más issues abiertos', alto(Math.min(15, contar(abiertos, i => nombrePersona(i.asignado)).length)))}
            ${caja('rvz-antiguedad', 'Antigüedad de los abiertos', 'Días desde que se creó el issue')}
        </div>
        ${renderVencidos(vencidos)}
    `;

    const c = {
        sky: colorTema('--chart-line', '#0F1D30'), acc: colorTema('--accent', '#F59E0B'),
        verde: '#059669', rojo: '#dc2626', gris: '#94a3b8', violeta: '#7c3aed', azul: '#0284c7'
    };
    barras('rvz-sello', contar(abiertos, selloDe), c.azul);
    barras('rvz-estado', contar(abiertos, i => i.estado), c.azul);
    barras('rvz-prioridad', contar(abiertos, i => i.prioridad), c.acc);
    barras('rvz-subcontrata', contar(abiertos, i => i.subcontratas), c.violeta);
    barras('rvz-tipo', contar(abiertos, i => i.tipos), c.azul);
    barras('rvz-asignado', contar(abiertos, i => nombrePersona(i.asignado)).slice(0, 15), c.acc);
    graficaEspecialista(abiertos, c);
    graficaAntiguedad(edades, c);
    graficaTendencia(lista, hoy, c);
}

const alto = (n) => Math.max(160, Math.min(60 + n * 26, 520));

function aviso(html) {
    return `<div class="card p-8 text-center text-sm text-slate-600"><i class="fa-solid fa-circle-info text-sky-600 mr-1"></i> ${html}</div>`;
}

function renderVencidos(vencidos) {
    if (!vencidos.length) return '';
    const filas = [...vencidos].sort((a, b) => a.vence.localeCompare(b.vence)).slice(0, 50);
    return `
        <div class="card p-4 mt-4">
            <h4 class="font-bold text-sm text-slate-800 mb-2">Issues vencidos (${vencidos.length})</h4>
            <div class="overflow-x-auto max-h-80">
                <table class="w-full text-left text-xs">
                    <thead class="text-slate-500"><tr><th class="py-1 pr-2">Nº</th><th class="pr-2">Título</th><th class="pr-2">Sello</th><th class="pr-2">Asignado</th><th class="pr-2">Estado</th><th>Fecha límite</th></tr></thead>
                    <tbody class="divide-y divide-slate-100">
                        ${filas.map(i => `<tr>
                            <td class="py-1 pr-2">${escapeHtml(i.numero ?? '')}</td>
                            <td class="pr-2">${escapeHtml(i.titulo || '')}</td>
                            <td class="pr-2">${escapeHtml(selloDe(i))}</td>
                            <td class="pr-2">${escapeHtml(nombrePersona(i.asignado))}</td>
                            <td class="pr-2">${escapeHtml(i.estado)}</td>
                            <td class="text-red-600 font-semibold">${fmtDate(i.vence)}</td></tr>`).join('')}
                    </tbody>
                </table>
            </div>
            ${vencidos.length > 50 ? `<p class="text-[10px] text-slate-400 mt-1">Se muestran los 50 más antiguos.</p>` : ''}
        </div>`;
}

function barras(id, pares, color) {
    const el = document.getElementById(id);
    if (!el) return;
    if (!pares.length) { el.parentElement.innerHTML = '<p class="text-[11px] text-slate-400 italic text-center py-6">Sin issues abiertos.</p>'; return; }
    state.charts[id.replace('-', '')] = new Chart(el, {
        type: 'bar',
        data: { labels: pares.map(p => p[0]), datasets: [{ data: pares.map(p => p[1]), backgroundColor: color, borderRadius: 3 }] },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: { x: { beginAtZero: true, ticks: { precision: 0, font: { size: 10 } } }, y: { ticks: { font: { size: 10 } } } }
        }
    });
}

function graficaEspecialista(abiertos, c) {
    const el = document.getElementById('rvz-especialista');
    if (!el) return;
    const filas = contar(abiertos, selloDe).map(p => p[0]);
    if (!filas.length) { el.parentElement.innerHTML = '<p class="text-[11px] text-slate-400 italic text-center py-6">Sin issues abiertos.</p>'; return; }
    const serie = (val) => filas.map(s => abiertos.filter(i => selloDe(i) === s && (i.especialista || null) === val).length);
    state.charts.rvzespecialista = new Chart(el, {
        type: 'bar',
        data: {
            labels: filas,
            datasets: [
                { label: 'Requiere especialista', data: serie('Sí'), backgroundColor: c.violeta },
                { label: 'No requiere', data: serie('No'), backgroundColor: c.verde },
                { label: 'Sin etiqueta C-', data: serie(null), backgroundColor: c.gris }
            ]
        },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } } },
            scales: { x: { stacked: true, beginAtZero: true, ticks: { precision: 0, font: { size: 10 } } }, y: { stacked: true, ticks: { font: { size: 10 } } } }
        }
    });
}

function graficaAntiguedad(edades, c) {
    const el = document.getElementById('rvz-antiguedad');
    if (!el) return;
    const rangos = [['0–7 d', 0, 7], ['8–30 d', 8, 30], ['31–90 d', 31, 90], ['Más de 90 d', 91, Infinity]];
    state.charts.rvzantiguedad = new Chart(el, {
        type: 'bar',
        data: {
            labels: rangos.map(r => r[0]),
            datasets: [{ data: rangos.map(([, a, b]) => edades.filter(e => e >= a && e <= b).length), backgroundColor: [c.verde, c.azul, c.acc, c.rojo], borderRadius: 3 }]
        },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } }
    });
}

function graficaTendencia(lista, hoy, c) {
    const el = document.getElementById('rvz-tendencia');
    if (!el) return;
    const lunesHoy = lunesDeSemana(hoy);
    let n = filtro.semanas;
    if (!n) {
        const primero = lista.map(i => diaLima(i.creado)).filter(Boolean).sort()[0];
        n = primero ? Math.min(Math.floor(diasEntre(lunesDeSemana(primero), lunesHoy) / 7) + 1, 156) : 8;
    }
    const semanas = Array.from({ length: n }, (_, k) => sumarDias(lunesHoy, -7 * (n - 1 - k)));
    const creados = [], cerrados = [], abiertosFin = [];
    semanas.forEach(l => {
        const dom = sumarDias(l, 6);
        creados.push(lista.filter(i => { const d = diaLima(i.creado); return d && d >= l && d <= dom; }).length);
        cerrados.push(lista.filter(i => { const d = i.cerrado && diaLima(i.cerrado_en); return d && d >= l && d <= dom; }).length);
        abiertosFin.push(lista.filter(i => {
            const cr = diaLima(i.creado);
            const ce = i.cerrado ? diaLima(i.cerrado_en) : null;
            return cr && cr <= dom && (!ce || ce > dom);
        }).length);
    });
    state.charts.rvztendencia = new Chart(el, {
        data: {
            labels: semanas.map(l => fmtDate(l)),
            datasets: [
                { type: 'bar', label: 'Creados', data: creados, backgroundColor: c.acc, order: 2 },
                { type: 'bar', label: 'Cerrados', data: cerrados, backgroundColor: c.verde, order: 2 },
                { type: 'line', label: 'Abiertos al cierre de la semana', data: abiertosFin, borderColor: c.sky, backgroundColor: c.sky, tension: .25, yAxisID: 'y2', order: 1 }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } }, tooltip: { callbacks: { title: it => 'Semana del ' + it[0].label } } },
            scales: {
                y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: 'Creados / cerrados', font: { size: 10 } } },
                y2: { beginAtZero: true, position: 'right', grid: { drawOnChartArea: false }, ticks: { precision: 0 }, title: { display: true, text: 'Abiertos', font: { size: 10 } } }
            }
        }
    });
}

window.setFiltroRevizto = function (clave, valor) {
    filtro[clave] = clave === 'semanas' ? Number(valor) : valor;
    const cont = document.getElementById('view-container');
    if (cont && state.currentTab === 'revizto') dibujar(cont);
};

window.sincronizarRevizto = async function () {
    if (ocupado) return;
    ocupado = true;
    toast('Actualizando issues de Revizto…');
    try {
        const r = await llamarFuncion({ accion: 'sincronizar' });
        toast(`Revizto actualizado: ${r.issues} issues.`);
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
                    ? `<span class="text-emerald-700">✓ ${escapeHtml(cfg.ultima_sync_detalle?.issues ?? 0)} issues (${escapeHtml(cfg.ultima_sync_detalle?.origen || '')})</span>`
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
