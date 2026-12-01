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
let filtro = { semanas: 8, sello: '', subcontrata: '', modoEvol: 'curva', comparar: null };
const MAX_COMPARAR = 5;
const COLORES_COMPARAR = ['#0284c7', '#F59E0B', '#059669', '#7c3aed', '#dc2626'];
let ocupado = false;
let ultimoResumen = null;   // para el PDF del resumen gerencial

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
    const porSello = filtro.sello ? issues.filter(i => selloDe(i) === filtro.sello) : issues;
    const subcontratas = contar(porSello, i => i.subcontratas).map(p => p[0]).filter(x => x !== 'Sin definir');
    if (filtro.subcontrata && !subcontratas.includes(filtro.subcontrata)) filtro.subcontrata = '';
    const lista = filtro.subcontrata ? porSello.filter(i => (i.subcontratas || []).includes(filtro.subcontrata)) : porSello;
    const etiquetaFiltro = [filtro.sello, filtro.subcontrata].filter(Boolean).join(' · ');
    const hoy = hoyLima();
    const abiertos = lista.filter(i => !i.cerrado);
    const vencidos = abiertos.filter(i => i.vence && i.vence < hoy);
    const edades = abiertos.filter(i => i.creado).map(i => diasEntre(diaLima(i.creado), hoy));
    const k = calcularKpis(lista, hoy);
    ultimoResumen = { k, proyecto: cfg.proyecto_nombre || '', filtro: etiquetaFiltro };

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
        <div class="card p-4 mb-4 rvz-cabecera" id="rvz-cabecera">
            <div class="flex flex-wrap justify-between items-start gap-3">
                <div>
                    <h3 class="font-bold text-base text-slate-800 flex items-center gap-2"><img src="assets/revizto.png" alt="Revizto" class="h-6 w-auto rounded">Issues de Revizto · ${escapeHtml(cfg.proyecto_nombre || '')}</h3>
                    <p class="text-[11px] text-slate-500 rvz-solo-completa">${estadoSync} · se actualiza solo cada día a las 11:00 pm (hora Lima)</p>
                </div>
                <div class="flex flex-wrap gap-2 items-center text-xs rvz-filtros">
                    <label>Especialidad (sello)
                        <select class="inp text-xs ml-1" onchange="window.setFiltroRevizto('sello', this.value)">
                            <option value="">Todas</option>
                            ${sellos.map(s => `<option ${s === filtro.sello ? 'selected' : ''} value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
                        </select>
                    </label>
                    <label>Subcontrata (A-)
                        <select class="inp text-xs ml-1" onchange="window.setFiltroRevizto('subcontrata', this.value)">
                            <option value="">Todas</option>
                            ${subcontratas.map(s => `<option ${s === filtro.subcontrata ? 'selected' : ''} value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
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
        </div>

        ${htmlResumen(k, etiquetaFiltro)}

        ${htmlEvolucion(subcontratas)}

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
    activarCabeceraFija();
    graficaTendencia(lista, hoy, c);
    if (filtro.modoEvol === 'comparar') graficaComparar(porSello, subcontratas, hoy);
    else graficaBurnup(lista, hoy, c);
}

// ---------------------------------------------------------------------
// RESUMEN GERENCIAL (KPIs con semáforo y variación contra la semana pasada)
// Foto a una fecha D: abierto = creado <= D y (no cerrado o cerrado después de D).
// ---------------------------------------------------------------------
const UMBRAL = {
    vencidos:   { verde: 10, ambar: 25 },   // % de abiertos vencidos
    resolucion: { verde: 14, ambar: 30 },   // mediana de días creado → cerrado
    antiguos:   { verde: 20, ambar: 40 }    // % de abiertos con más de 30 días
};
const SEM = { verde: 'emerald', ambar: 'amber', rojo: 'red', neutro: 'slate' };
const semaforoMenor = (v, u) => v == null ? 'neutro' : v < u.verde ? 'verde' : v <= u.ambar ? 'ambar' : 'rojo';
const pct = (a, b) => b ? Math.round(a * 1000 / b) / 10 : 0;

function fotoA(lista, d) {
    const creados = lista.filter(i => { const c = diaLima(i.creado); return c && c <= d; });
    const abiertos = creados.filter(i => !(i.cerrado && diaLima(i.cerrado_en) <= d));
    const vencidos = abiertos.filter(i => i.vence && i.vence < d);
    const antiguos = abiertos.filter(i => diasEntre(diaLima(i.creado), d) > 30);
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
        const cr = lista.filter(i => { const c = diaLima(i.creado); return c && c >= l && c <= dm; }).length;
        const ce = lista.filter(i => { const c = i.cerrado && diaLima(i.cerrado_en); return c && c >= l && c <= dm; }).length;
        neto += ce - cr;
    }
    const ritmo = Math.round(neto / 4 * 10) / 10;
    const semanasVaciar = ritmo > 0 ? Math.ceil(ahora.abiertos / ritmo) : null;

    // Tiempo de resolución: cerrados en las últimas 8 semanas (incluye la en curso)
    const desde8 = sumarDias(lunes, -49);
    const desde8Ant = sumarDias(desde8, -7);
    const dias = (desde, hasta) => lista
        .filter(i => { const c = i.cerrado && diaLima(i.cerrado_en); return c && c >= desde && c <= hasta && i.creado; })
        .map(i => Math.max(0, diasEntre(diaLima(i.creado), diaLima(i.cerrado_en))));
    const resol = mediana(dias(desde8, hoy));
    const resolAnt = mediana(dias(desde8Ant, domPasado));

    const sinFecha = ahora.abiertosLista.filter(i => !i.vence).length;
    const porVerificar = ahora.abiertosLista.filter(i => /solved|resuelt/i.test(i.estado || '')).length;
    const especialista = ahora.abiertosLista.filter(i => i.especialista === 'Sí').length;

    const top = (pares) => pares.filter(p => p[0] !== 'Sin definir' && p[0] !== 'Sin asignar').slice(0, 3);
    return {
        hoy, domPasado, ahora, antes, ritmo, semanasVaciar, resol, resolAnt,
        sinFecha, pctSinFecha: pct(sinFecha, ahora.abiertos), porVerificar, especialista,
        focos: {
            sellos: contar(ahora.vencidos, selloDe).slice(0, 3),
            subcontratas: top(contar(ahora.abiertosLista, i => i.subcontratas)),
            responsables: top(contar(ahora.vencidos, i => nombrePersona(i.asignado)))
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
        { t: 'Avance de resolución', v: a.avance + '%', s: `${a.total - a.abiertos} de ${a.total} cerrados`, sem: 'neutro', d: variacion(a.avance, b.avance, false, ' pts') },
        { t: 'Backlog abierto', v: a.abiertos, s: 'issues abiertos hoy', sem: a.abiertos > b.abiertos ? 'ambar' : 'verde', d: variacion(a.abiertos, b.abiertos, true) },
        { t: 'Ritmo neto (4 sem)', v: (k.ritmo > 0 ? '+' : '') + k.ritmo + '/sem', s: k.semanasVaciar ? `≈ ${k.semanasVaciar} semanas para vaciar el backlog` : 'entra más de lo que se cierra', sem: k.ritmo > 0 ? 'verde' : k.ritmo === 0 ? 'ambar' : 'rojo', d: '<span class="text-slate-500">cerrados − creados por semana</span>' },
        { t: 'Vencidos', v: a.pctVencidos + '%', s: `${a.vencidos.length} abiertos vencidos · ${k.pctSinFecha}% sin fecha límite`, sem: semaforoMenor(a.pctVencidos, UMBRAL.vencidos), d: variacion(a.pctVencidos, b.pctVencidos, true, ' pts') },
        { t: 'Tiempo de resolución', v: k.resol == null ? '–' : k.resol + ' d', s: 'mediana creado → cerrado (8 sem)', sem: semaforoMenor(k.resol, UMBRAL.resolucion), d: variacion(k.resol, k.resolAnt, true, ' d') },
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
                <button onclick="window.pdfResumenRevizto()" data-no-pdf class="px-3 py-1.5 text-xs border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-file-pdf text-red-600"></i> PDF del resumen</button>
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
                <div class="grid md:grid-cols-3 gap-4">
                    ${foco('Especialidades con más vencidos', k.focos.sellos, 'vencidos')}
                    ${foco('Subcontratas con más abiertos', k.focos.subcontratas, 'abiertos')}
                    ${foco('Responsables con más vencidos', k.focos.responsables, 'vencidos')}
                </div>
            </div>
        </div>`;
}

window.pdfResumenRevizto = async function () {
    const el = document.getElementById('rvz-resumen');
    if (!el || !window.html2canvas || !window.jspdf) { toast('No se pudo preparar el PDF.'); return; }
    toast('Generando PDF…');
    try {
        const fondo = getComputedStyle(el).backgroundColor || '#ffffff';
        const canvas = await html2canvas(el, { scale: 2, backgroundColor: fondo, ignoreElements: n => n.hasAttribute?.('data-no-pdf') });
        const { jsPDF } = window.jspdf;
        const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
        const W = pdf.internal.pageSize.getWidth(), H = pdf.internal.pageSize.getHeight(), m = 10;
        pdf.setFontSize(14); pdf.setFont(undefined, 'bold');
        pdf.text(`Issues Revizto · ${ultimoResumen?.proyecto || ''}`, m, m + 4);
        pdf.setFontSize(9); pdf.setFont(undefined, 'normal');
        pdf.text(`Resumen gerencial${ultimoResumen?.filtro ? ' · ' + ultimoResumen.filtro : ''} · generado ${fmtHora(new Date().toISOString())} (hora Lima)`, m, m + 10);
        const anchoMax = W - 2 * m, altoMax = H - m - (m + 14);
        let w = anchoMax, h = canvas.height * w / canvas.width;
        if (h > altoMax) { h = altoMax; w = canvas.width * h / canvas.height; }
        pdf.addImage(canvas.toDataURL('image/png'), 'PNG', m, m + 14, w, h);
        pdf.save(`resumen-issues-revizto-${hoyLima()}.pdf`);
    } catch (e) {
        toast('No se pudo generar el PDF: ' + e.message);
    }
};

// ---------------------------------------------------------------------
// EVOLUCIÓN POR SUBCONTRATA
// Curva: reportados acumulados vs. cerrados acumulados por semana (burn-up)
//        + % de avance. Usa la lista ya filtrada (sello + subcontrata).
// Comparar: % de avance acumulado de hasta 5 subcontratas (solo filtro de sello).
// ---------------------------------------------------------------------
function htmlEvolucion(subcontratas) {
    if (filtro.comparar === null) filtro.comparar = subcontratas.slice(0, MAX_COMPARAR);
    filtro.comparar = filtro.comparar.filter(x => subcontratas.includes(x));
    const boton = (modo, txt) => `<button onclick="window.setFiltroRevizto('modoEvol','${modo}')" class="px-2 py-1 ${filtro.modoEvol === modo ? 'bg-sky-600 text-white' : 'border border-slate-300 hover:bg-slate-50'}">${txt}</button>`;
    const titulo = filtro.modoEvol === 'comparar'
        ? 'Comparar avance entre subcontratas'
        : `Evolución ${filtro.subcontrata ? 'de ' + escapeHtml(filtro.subcontrata) : '(todas las subcontratas)'}`;
    const sub = filtro.modoEvol === 'comparar'
        ? `% de avance acumulado por semana (cerrados ÷ reportados hasta ese domingo). Marca hasta ${MAX_COMPARAR}.`
        : 'Reportados vs. cerrados acumulados por semana: el espacio entre las curvas es lo pendiente.';
    return `
        <div class="card p-4 mb-4">
            <div class="flex flex-wrap justify-between items-start gap-2">
                <div>
                    <h4 class="font-bold text-sm text-slate-800">${titulo}</h4>
                    <p class="text-[10px] text-slate-500 mb-2">${sub}</p>
                </div>
                <div class="flex text-xs rounded overflow-hidden">${boton('curva', 'Curva')}${boton('comparar', 'Comparar')}</div>
            </div>
            ${filtro.modoEvol === 'comparar' ? `
                <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] mb-2 max-h-24 overflow-y-auto">
                    ${subcontratas.map(s => {
                        const on = filtro.comparar.includes(s);
                        const lleno = !on && filtro.comparar.length >= MAX_COMPARAR;
                        return `<label class="${lleno ? 'text-slate-400' : ''}"><input type="checkbox" ${on ? 'checked' : ''} ${lleno ? 'disabled' : ''} data-sub="${escapeHtml(s)}" onchange="window.toggleCompararRevizto(this.dataset.sub, this.checked)"> ${escapeHtml(s)}</label>`;
                    }).join('') || '<span class="text-slate-400 italic">Sin etiquetas A-.</span>'}
                </div>` : ''}
            <div class="chart-box" style="height:320px"><canvas id="rvz-evolucion"></canvas></div>
        </div>`;
}

/** Lunes de cada semana desde la primera creación hasta la semana en curso (máx. 3 años). */
function semanasDesde(lista, hoy) {
    const lunesHoy = lunesDeSemana(hoy);
    const primero = lista.map(i => diaLima(i.creado)).filter(Boolean).sort()[0];
    if (!primero) return [];
    const n = Math.min(Math.floor(diasEntre(lunesDeSemana(primero), lunesHoy) / 7) + 1, 156);
    return Array.from({ length: n }, (_, k) => sumarDias(lunesHoy, -7 * (n - 1 - k)));
}

function acumulado(lista, semanas, hoy) {
    const creados = lista.map(i => diaLima(i.creado)).filter(Boolean).sort();
    const cerrados = lista.filter(i => i.cerrado).map(i => diaLima(i.cerrado_en)).filter(Boolean).sort();
    const hasta = (arr, d) => { let n = 0; for (const x of arr) { if (x <= d) n++; else break; } return n; };
    return semanas.map(l => {
        const corte = sumarDias(l, 6) > hoy ? hoy : sumarDias(l, 6);
        const r = hasta(creados, corte), c = hasta(cerrados, corte);
        return { r, c, pct: r ? Math.round(c * 1000 / r) / 10 : null };
    });
}

function sinDatos(el) {
    el.parentElement.innerHTML = '<p class="text-[11px] text-slate-400 italic text-center py-6">Sin issues para mostrar.</p>';
}

function graficaBurnup(lista, hoy, c) {
    const el = document.getElementById('rvz-evolucion');
    if (!el) return;
    const semanas = semanasDesde(lista, hoy);
    if (!semanas.length) { sinDatos(el); return; }
    const acc = acumulado(lista, semanas, hoy);
    state.charts.rvzevolucion = new Chart(el, {
        type: 'line',
        data: {
            labels: semanas.map(l => fmtDate(l)),
            datasets: [
                { label: 'Reportados (acumulado)', data: acc.map(x => x.r), borderColor: '#94a3b8', backgroundColor: 'rgba(148,163,184,.25)', fill: 'origin', pointRadius: 0, tension: .2, order: 3 },
                { label: 'Cerrados (acumulado)', data: acc.map(x => x.c), borderColor: '#059669', backgroundColor: 'rgba(5,150,105,.35)', fill: 'origin', pointRadius: 0, tension: .2, order: 2 },
                { label: '% de avance', data: acc.map(x => x.pct), borderColor: c.acc, backgroundColor: c.acc, borderWidth: 2, borderDash: [5, 3], pointRadius: 0, tension: .2, yAxisID: 'y2', order: 1 }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } },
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

function graficaComparar(porSello, subcontratas, hoy) {
    const el = document.getElementById('rvz-evolucion');
    if (!el) return;
    const elegidas = filtro.comparar || [];
    if (!elegidas.length) { el.parentElement.innerHTML = '<p class="text-[11px] text-slate-400 italic text-center py-6">Marca al menos una subcontrata.</p>'; return; }
    const listas = elegidas.map(s => porSello.filter(i => (i.subcontratas || []).includes(s)));
    const semanas = semanasDesde(listas.flat(), hoy);
    if (!semanas.length) { sinDatos(el); return; }
    const series = listas.map(l => acumulado(l, semanas, hoy));
    state.charts.rvzevolucion = new Chart(el, {
        type: 'line',
        data: {
            labels: semanas.map(l => fmtDate(l)),
            datasets: elegidas.map((s, k) => ({
                label: s, data: series[k].map(x => x.pct), _acc: series[k],
                borderColor: COLORES_COMPARAR[k], backgroundColor: COLORES_COMPARAR[k],
                borderWidth: 2, pointRadius: 0, tension: .2, spanGaps: false
            }))
        },
        options: {
            responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } },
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

function redibujarConservandoScroll() {
    const cont = document.getElementById('view-container');
    if (!cont || state.currentTab !== 'revizto') return;
    const y = window.scrollY;
    cont.style.minHeight = cont.offsetHeight + 'px';   // evita el salto mientras se redibuja
    dibujar(cont);
    window.scrollTo(0, y);
    requestAnimationFrame(() => { cont.style.minHeight = ''; window.scrollTo(0, y); });
}

window.toggleCompararRevizto = function (sub, on) {
    const set = new Set(filtro.comparar || []);
    if (on && set.size < MAX_COMPARAR) set.add(sub); else set.delete(sub);
    filtro.comparar = [...set];
    redibujarConservandoScroll();
};

// ---------------------------------------------------------------------
// Cabecera fija: queda pegada bajo las pestañas al bajar y se compacta.
// ---------------------------------------------------------------------
let escuchandoScroll = false;
function ajustarCabecera() {
    const cab = document.getElementById('rvz-cabecera');
    if (!cab) return;
    const nav = document.querySelector('#app-screen nav');
    const top = nav ? Math.max(0, Math.round(nav.getBoundingClientRect().bottom)) : 0;
    cab.style.top = top + 'px';
    // Compacta cuando la tarjeta ya está pegada (su posición natural quedó arriba del borde)
    const marca = document.getElementById('rvz-cabecera-marca');
    cab.classList.toggle('compacta', !!marca && marca.getBoundingClientRect().top < top);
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
    if (clave === 'sello') filtro.comparar = null;
    redibujarConservandoScroll();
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
