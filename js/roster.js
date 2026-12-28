import { supabaseClient, state, fetchAll } from './db.js';
import { escapeHtml, nombreFormateado, getIniciales, colorAvatar, toast, confirmDelete, today, mensajeError } from './utils.js';

const DIAS_SEMANA = ['Do', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá'];
const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

let rosterState = {
    year: new Date().getFullYear(),
    month: new Date().getMonth()
};

function puedeEditarRoster() {
    if (state.isVisitante) return false;   // solo lectura (sql/020)
    const cargo = (state.currentCargo || '').toLowerCase();
    return state.isAdmin
        || state.isCoordinador
        || cargo.includes('bim manager')
        || cargo.includes('coordinador bim');
}

function isoDate(y, m, d) {
    return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function estaEnDescanso(usuarioId, fechaStr) {
    return (state.descansosCache || []).some(d => 
        d.usuario_id === usuarioId && fechaStr >= d.fecha_inicio && fechaStr <= d.fecha_fin
    );
}

function feriadoGlobal(fechaStr) {
    return (state.feriadosCache || []).find(f => f.fecha === fechaStr) || null;
}

// Canje de feriado (sql/034): para una persona, el feriado se mueve a otra fecha.
function canjeDelFeriado(usuarioId, feriadoId) {
    return (state.feriadoCanjesCache || []).find(c => c.usuario_id === usuarioId && c.feriado_id === feriadoId) || null;
}
function canjeEnFechaNueva(usuarioId, fechaStr) {
    return (state.feriadoCanjesCache || []).find(c => c.usuario_id === usuarioId && c.fecha_nueva === fechaStr) || null;
}

/**
 * Feriado que vale para esa persona en esa fecha:
 *  - el feriado del equipo, salvo que esta persona lo haya movido (canje);
 *  - o el feriado que esta persona movió a esta fecha.
 * Devuelve { feriado, canje } o null.
 */
function feriadoDePersona(usuarioId, fechaStr) {
    const movido = canjeEnFechaNueva(usuarioId, fechaStr);
    if (movido) {
        const fer = (state.feriadosCache || []).find(f => f.id === movido.feriado_id);
        if (fer) return { feriado: fer, canje: movido };
    }
    const fer = feriadoGlobal(fechaStr);
    if (fer && !canjeDelFeriado(usuarioId, fer.id)) return { feriado: fer, canje: null };
    return null;
}

/** Canje cuyo feriado original cae en esta fecha (ese día la persona trabaja: T). */
function canjeDesdeFecha(usuarioId, fechaStr) {
    const fer = feriadoGlobal(fechaStr);
    return fer ? canjeDelFeriado(usuarioId, fer.id) : null;
}

function fechaCorta(fechaStr) {
    if (!fechaStr) return '';
    const [y, m, d] = fechaStr.split('-');
    return `${d}/${m}/${y}`;
}

function esTrabajoExtra(usuarioId, fechaStr) {
    return (state.trabajosExtraCache || []).some(t => t.usuario_id === usuarioId && t.fecha === fechaStr);
}

function esDescansoMedico(usuarioId, fechaStr) {
    return (state.descansosMedicosCache || []).some(d => 
        d.usuario_id === usuarioId && fechaStr >= d.fecha_inicio && fechaStr <= d.fecha_fin
    );
}

function clasificarDia(usuarioId, fechaStr) {
    const fecha = new Date(fechaStr + 'T00:00:00');
    const esDomingo = fecha.getDay() === 0;

    if (esTrabajoExtra(usuarioId, fechaStr)) return 'TE';
    if (esDescansoMedico(usuarioId, fechaStr)) return 'DM';
    if (estaEnDescanso(usuarioId, fechaStr)) return 'DE';
    if (feriadoDePersona(usuarioId, fechaStr)) return 'FE';
    if (esDomingo) return 'DO';
    return 'T';
}

const ESTILO_DIA = {
    T:  { letra: 'T',  clase: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200', label: 'Laborable' },
    TE: { letra: 'TE', clase: 'bg-teal-500 text-white', label: 'Trabajo extra' },
    DO: { letra: 'DO', clase: 'bg-slate-200 text-slate-500 dark:bg-slate-700 dark:text-slate-400', label: 'Domingo no laborable' },
    DE: { letra: 'DE', clase: 'bg-red-500 text-white', label: 'Descanso' },
    DM: { letra: 'DM', clase: 'bg-orange-500 text-white', label: 'Descanso médico' },
    FE: { letra: 'FE', clase: 'bg-amber-400 text-amber-900', label: 'Feriado' }
};

export function renderRoster(container) {
    const { year, month } = rosterState;
    const diasDelMes = new Date(year, month + 1, 0).getDate();
    const usuarios = [...state.perfilesCache].sort((a, b) => a.email.localeCompare(b.email));
    const esAdmin = puedeEditarRoster();

        // Resumen: solo el mes seleccionado
    const fechas = [];
    for (let d = 1; d <= diasDelMes; d++) fechas.push(isoDate(year, month, d));

    // Grilla continua: 2 meses antes y 9 después del seleccionado (12 meses)
    const MESES_ATRAS = 2, MESES_TOTAL = 12;
    const fechasGrid = [];
    const mesesGrid = [];
    for (let k = 0; k < MESES_TOTAL; k++) {
        const ref = new Date(year, month - MESES_ATRAS + k, 1);
        const y = ref.getFullYear(), m = ref.getMonth();
        const n = new Date(y, m + 1, 0).getDate();
        mesesGrid.push({ label: `${MESES[m]} ${y}`, dias: n, y, m });
        for (let d = 1; d <= n; d++) fechasGrid.push(isoDate(y, m, d));
    }

    const hoyReal = today();
    const hoyStrRoster = isoDate(hoyReal.getFullYear(), hoyReal.getMonth(), hoyReal.getDate());
    const hoyIdxRoster = fechasGrid.indexOf(hoyStrRoster);
    

    const resumen = {};
    usuarios.forEach(u => {
        resumen[u.id] = { T: 0, TE: 0, DO: 0, DE: 0, DM: 0, FE: 0 };
    });
    usuarios.forEach(u => {
        fechas.forEach(f => {
            resumen[u.id][clasificarDia(u.id, f)]++;
        });
    });

    container.innerHTML = `
        <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-3 bg-white dark:bg-slate-800 p-3 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm mb-4">
            <div>
                <h3 class="font-bold text-sm text-slate-800 dark:text-white">Roster · ${MESES[month]} ${year}</h3>
                <p class="text-[11px] text-slate-500 dark:text-slate-400">Régimen lunes a sábado. Mano de obra solo en T y TE.</p>
            </div>
            <div class="flex items-center gap-2">
                <button onclick="window.rosterPrevMonth()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700"><i class="fa-solid fa-chevron-left"></i></button>
                <button onclick="window.rosterToday()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700">Hoy</button>
                <button onclick="window.rosterNextMonth()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700"><i class="fa-solid fa-chevron-right"></i></button>
                ${esAdmin ? `
                    <button onclick="window.openDescansoModal()" class="px-3 py-1.5 bg-red-600 text-white rounded-lg text-xs font-semibold hover:bg-red-700"><i class="fa-solid fa-umbrella-beach mr-1"></i> Descanso</button>
                    <button onclick="window.openFeriadoModal()" class="px-3 py-1.5 bg-amber-500 text-white rounded-lg text-xs font-semibold hover:bg-amber-600"><i class="fa-solid fa-star mr-1"></i> Feriado</button>
                    <button onclick="window.openDescansoMedicoModal()" class="px-3 py-1.5 bg-orange-500 text-white rounded-lg text-xs font-semibold hover:bg-orange-600"><i class="fa-solid fa-notes-medical mr-1"></i> Descanso médico</button>
                    <button onclick="window.openTrabajoExtraModal()" class="px-3 py-1.5 bg-teal-600 text-white rounded-lg text-xs font-semibold hover:bg-teal-700"><i class="fa-solid fa-briefcase mr-1"></i> Trabajo extra</button>
                    ` : ''}
            </div>
        </div>

        <div class="flex flex-wrap items-center gap-3 text-[11px] mb-3">
            <span class="font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wide">Leyenda:</span>
            ${Object.entries(ESTILO_DIA).map(([k, v]) => `<span class="inline-flex items-center gap-1"><span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${v.clase}">${v.letra}</span>${v.label}</span>`).join('')}
        </div>

        <div class="isolate bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden mb-4">
            <div id="roster-scroll" class="overflow-auto">
                <table class="text-left text-xs" style="table-layout: fixed;">
                    <thead class="bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-300 uppercase font-semibold">
                        <tr>
                            <th rowspan="2" class="p-2 sticky left-0 bg-slate-100 dark:bg-slate-900 z-20" style="width: 200px; min-width: 200px;">Usuario</th>
                            ${mesesGrid.map(mg => `
                                <th colspan="${mg.dias}" id="roster-mes-${mg.y}-${mg.m}" class="p-1 text-left text-[10px] font-bold border-l border-slate-300 dark:border-slate-600 bg-slate-200 dark:bg-slate-800">
                                    <span class="sticky inline-block" style="left: 210px;">${mg.label}</span>
                                </th>`).join('')}
                        </tr>
                        <tr>
                            ${fechasGrid.map(f => {
                                const d = new Date(f + 'T00:00:00');
                                const esDom = d.getDay() === 0;
                                const esHoy = f === hoyStrRoster;
                                const claseFondo = esHoy
                                    ? 'bg-sky-200 dark:bg-sky-900 ring-1 ring-inset ring-sky-500'
                                    : esDom
                                        ? 'bg-slate-200 dark:bg-slate-800'
                                        : '';
                                const bordeMes = d.getDate() === 1 ? 'border-l border-slate-300 dark:border-slate-600' : '';
                                return `<th ${esHoy ? 'id="roster-hoy"' : ''} class="p-1 text-center ${claseFondo} ${bordeMes}" style="width: 34px; min-width: 34px;">
                                    <div class="text-[9px] leading-tight ${esHoy ? 'text-sky-800 dark:text-sky-200 font-bold' : ''}">${DIAS_SEMANA[d.getDay()]}</div>
                                    <div class="text-[10px] font-bold ${esHoy ? 'text-sky-900 dark:text-white' : ''}">${d.getDate()}</div>
                                </th>`;
                            }).join('')}
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-700">
                        ${usuarios.map(u => `
                            <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/50">
                                <td class="p-2 sticky left-0 bg-white dark:bg-slate-800 z-10">
                                    <div class="flex items-center gap-2">
                                        <div class="w-6 h-6 rounded-full ${colorAvatar(u.id)} text-white text-[9px] font-bold flex items-center justify-center">${getIniciales(nombreFormateado(u)).toUpperCase()}</div>
                                        <div class="min-w-0">
                                            <div class="font-semibold text-[11px] text-slate-800 dark:text-slate-200 truncate">${escapeHtml(nombreFormateado(u))}</div>
                                            <div class="text-[9px] text-slate-500 dark:text-slate-400 truncate">${escapeHtml(u.cargo || 'Sin cargo')}</div>
                                        </div>
                                    </div>
                                </td>
                                    ${fechasGrid.map(f => {
                                    const tipo = clasificarDia(u.id, f);
                                    const est = ESTILO_DIA[tipo];
                                    const esHoy = f === hoyStrRoster;
                                    let titulo = est.label;
                                    if (tipo === 'DE') {
                                        const d = (state.descansosCache || []).find(x => x.usuario_id === u.id && f >= x.fecha_inicio && f <= x.fecha_fin);
                                        if (d) titulo += ` · ${d.motivo || 'sin motivo'} (${d.fecha_inicio} → ${d.fecha_fin})`;
                                    } else if (tipo === 'FE') {
                                        const fp = feriadoDePersona(u.id, f);
                                        if (fp?.canje) titulo = `Feriado canjeado · ${fp.feriado.nombre} (original ${fechaCorta(fp.feriado.fecha)})`;
                                        else if (fp) titulo += ` · ${fp.feriado.nombre}`;
                                    } else if (tipo === 'TE') {
                                        const te = (state.trabajosExtraCache || []).find(x => x.usuario_id === u.id && x.fecha === f);
                                        if (te) titulo += ` · ${te.motivo || 'sin motivo'}`;
                                    }
                                    if (tipo !== 'FE') {
                                        const cd = canjeDesdeFecha(u.id, f);
                                        if (cd) titulo += ` · Feriado ${feriadoGlobal(f).nombre} canjeado al ${fechaCorta(cd.fecha_nueva)}`;
                                    }
                                    const clickHandler = esAdmin ? `onclick="window.rosterCellClick('${u.id}', '${f}', '${tipo}', event)"` : '';
                                    return `<td class="p-0.5 text-center ${esHoy ? 'bg-sky-100 dark:bg-sky-900/30' : ''}" style="width: 34px; min-width: 34px;" ${clickHandler}>
                                        <div class="w-full py-1 rounded text-[10px] font-bold ${est.clase} ${esHoy ? 'ring-2 ring-sky-500 ring-inset' : ''} ${esAdmin ? 'cursor-pointer hover:opacity-80' : ''}" title="${escapeHtml(titulo)}">${est.letra}</div>
                                    </td>`;
                                }).join('')}
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        </div>

        <div class="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden">
            <div class="p-4 pb-2">
                <h4 class="font-semibold text-sm text-slate-800 dark:text-white">Resumen del mes · ${MESES[month]} ${year}</h4>
                <p class="text-[11px] text-slate-500 dark:text-slate-400">Días por tipo y total laborables del mes.</p>
            </div>
            <div class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                    <thead class="bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-300 uppercase font-semibold">
                        <tr>
                            <th class="p-3">Usuario</th>
                            <th class="p-3 text-center">T</th>
                            <th class="p-3 text-center">TE</th>
                            <th class="p-3 text-center">DO</th>
                            <th class="p-3 text-center">DE</th>
                            <th class="p-3 text-center">FE</th>
                            <th class="p-3 text-center">Laborables</th>
                            <th class="p-3 text-center">No laborables</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-700">
                        ${usuarios.map(u => {
                            const r = resumen[u.id];
                            const laborables = r.T + r.TE;
                            const noLaborables = r.DO + r.DE + r.FE + r.DM;
                            return `<tr class="hover:bg-slate-50 dark:hover:bg-slate-700/50">
                                <td class="p-3 font-semibold text-slate-800 dark:text-slate-200">${escapeHtml(nombreFormateado(u))}</td>
                                <td class="p-3 text-center text-emerald-700 dark:text-emerald-400 font-bold">${r.T}</td>
                                <td class="p-3 text-center text-teal-700 dark:text-teal-400 font-bold">${r.TE}</td>
                                <td class="p-3 text-center text-slate-500">${r.DO}</td>
                                <td class="p-3 text-center text-red-600 dark:text-red-400 font-bold">${r.DE}</td>
                                <td class="p-3 text-center text-amber-600 dark:text-amber-400 font-bold">${r.FE}</td>
                                <td class="p-3 text-center font-bold text-sky-700 dark:text-sky-400">${laborables}</td>
                                <td class="p-3 text-center font-bold text-slate-500">${noLaborables}</td>
                            </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>
        </div>
    `;
    
    // --- Scroll horizontal: posición inicial y persistencia ---
    const scroller = document.getElementById('roster-scroll');
    if (scroller) {
        const anchor = `${year}-${month}`;
        if (rosterState.anchor === anchor && rosterState.scrollLeft != null) {
            scroller.scrollLeft = rosterState.scrollLeft; // re-render por edición: no mover
            if (rosterState.scrollTop != null) scroller.scrollTop = rosterState.scrollTop;
        } else {
            const esMesActual = hoyReal.getFullYear() === year && hoyReal.getMonth() === month;
            const objetivo = (esMesActual && document.getElementById('roster-hoy'))
                || document.getElementById(`roster-mes-${year}-${month}`);
            if (objetivo) {
                scroller.scrollLeft = Math.max(0, objetivo.offsetLeft - 200 - (esMesActual ? 120 : 0));
            }
        }
        rosterState.anchor = anchor;
        rosterState.scrollLeft = scroller.scrollLeft;
        rosterState.scrollTop = scroller.scrollTop;
        scroller.addEventListener('scroll', () => {
            rosterState.scrollLeft = scroller.scrollLeft;
            rosterState.scrollTop = scroller.scrollTop;
        });
    }

    
}

window.rosterPrevMonth = function() {
    if (rosterState.month === 0) { rosterState.month = 11; rosterState.year--; }
    else rosterState.month--;
    window.renderView();
};
window.rosterNextMonth = function() {
    if (rosterState.month === 11) { rosterState.month = 0; rosterState.year++; }
    else rosterState.month++;
    window.renderView();
};

window.rosterToday = function() {
    const h = today();
    rosterState.year = h.getFullYear();
    rosterState.month = h.getMonth();
    rosterState.anchor = null;
    window.renderView();
};

// --- MENÚ AL HACER CLIC EN UN DÍA ---
// Muestra qué hay ese día (editar / eliminar) y qué se puede agregar.
const DIAS_LARGOS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function fechaLegible(fechaStr) {
    const d = new Date(fechaStr + 'T00:00:00');
    return `${DIAS_LARGOS[d.getDay()]} ${d.getDate()} ${MESES_CORTOS[d.getMonth()]}`;
}
function rangoLegible(ini, fin) {
    if (ini === fin) return fechaLegible(ini);
    const a = new Date(ini + 'T00:00:00'), b = new Date(fin + 'T00:00:00');
    const mismoMes = a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear();
    return mismoMes
        ? `${a.getDate()}–${b.getDate()} ${MESES_CORTOS[b.getMonth()]}`
        : `${a.getDate()} ${MESES_CORTOS[a.getMonth()]} – ${b.getDate()} ${MESES_CORTOS[b.getMonth()]}`;
}

let menuAcciones = [];

window.cerrarMenuRoster = function() {
    const m = document.getElementById('roster-menu');
    if (m) m.remove();
    menuAcciones = [];
    document.removeEventListener('mousedown', clicFueraMenu, true);
    document.removeEventListener('keydown', escMenu, true);
    window.removeEventListener('resize', window.cerrarMenuRoster);
    document.getElementById('roster-scroll')?.removeEventListener('scroll', window.cerrarMenuRoster);
};
function clicFueraMenu(e) {
    const m = document.getElementById('roster-menu');
    if (m && !m.contains(e.target)) window.cerrarMenuRoster();
}
function escMenu(e) {
    if (e.key === 'Escape' && document.getElementById('roster-menu')) {
        e.preventDefault();
        e.stopPropagation();
        window.cerrarMenuRoster();
    }
}
window.rosterMenuAccion = function(i) {
    const fn = menuAcciones[i];
    window.cerrarMenuRoster();
    if (fn) fn();
};

async function eliminarRegistro(tabla, id, titulo, mensaje, aviso) {
    const ok = await confirmDelete({ title: titulo, message: mensaje });
    if (!ok) return;
    const { error } = await supabaseClient.from(tabla).delete().eq('id', id);
    if (error) { toast(mensajeError(error)); return; }
    await fetchAll(); window.renderView(); toast(aviso);
}

function accionesDelDia(usuarioId, fecha, tipo) {
    const secciones = [];   // [{ titulo, items: [{ icono, color, texto, fn, peligro }] }]
    const hay = [];
    const agregar = [];

    const te = (state.trabajosExtraCache || []).find(x => x.usuario_id === usuarioId && x.fecha === fecha);
    const dm = (state.descansosMedicosCache || []).find(x => x.usuario_id === usuarioId && fecha >= x.fecha_inicio && fecha <= x.fecha_fin);
    const de = (state.descansosCache || []).find(x => x.usuario_id === usuarioId && fecha >= x.fecha_inicio && fecha <= x.fecha_fin);
    const ferPersona = feriadoDePersona(usuarioId, fecha);        // feriado que vale para esta persona
    const ferEquipo = feriadoGlobal(fecha);                       // feriado del equipo en esta fecha
    const canjeOrigen = canjeDesdeFecha(usuarioId, fecha);        // esta persona movió el feriado de hoy
    const canjeDestino = ferPersona?.canje || null;               // esta persona recibió aquí un feriado movido

    if (te) {
        hay.push({ icono: 'fa-briefcase', color: 'text-teal-600', texto: `Editar trabajo extra${te.motivo ? ' · ' + te.motivo : ''}`, fn: () => window.openTrabajoExtraModal(te.id) });
        hay.push({ icono: 'fa-trash', color: 'text-red-600', peligro: true, texto: 'Eliminar trabajo extra',
            fn: () => eliminarRegistro('trabajos_extra', te.id, 'Eliminar trabajo extra', 'Se eliminará este trabajo extra. Ese día volverá a su clasificación automática.', 'Trabajo extra eliminado') });
    }
    if (dm) {
        hay.push({ icono: 'fa-notes-medical', color: 'text-orange-500', texto: `Editar descanso médico (${rangoLegible(dm.fecha_inicio, dm.fecha_fin)})`, fn: () => window.openDescansoMedicoModal(dm.id) });
        hay.push({ icono: 'fa-trash', color: 'text-red-600', peligro: true, texto: 'Eliminar descanso médico',
            fn: () => eliminarRegistro('descansos_medicos', dm.id, 'Eliminar descanso médico', `Se eliminará el descanso médico del ${rangoLegible(dm.fecha_inicio, dm.fecha_fin)}. Los días volverán a su clasificación automática.`, 'Descanso médico eliminado') });
    }
    if (de) {
        hay.push({ icono: 'fa-umbrella-beach', color: 'text-red-500', texto: `Editar descanso (${rangoLegible(de.fecha_inicio, de.fecha_fin)})`, fn: () => window.openDescansoModal(de.id) });
        hay.push({ icono: 'fa-trash', color: 'text-red-600', peligro: true, texto: 'Eliminar descanso',
            fn: () => eliminarRegistro('descansos', de.id, 'Eliminar descanso', `Se eliminará el descanso del ${rangoLegible(de.fecha_inicio, de.fecha_fin)}. Los días volverán a su clasificación automática.`, 'Descanso eliminado') });
    }
    if (canjeDestino) {
        hay.push({ icono: 'fa-right-left', color: 'text-amber-500', texto: `Editar canje (${ferPersona.feriado.nombre}, original ${fechaCorta(ferPersona.feriado.fecha)})`, fn: () => window.openCanjeModal(ferPersona.feriado.id, usuarioId) });
        hay.push({ icono: 'fa-rotate-left', color: 'text-red-600', peligro: true, texto: 'Quitar canje', fn: () => quitarCanje(canjeDestino) });
    }
    if (canjeOrigen) {
        hay.push({ icono: 'fa-right-left', color: 'text-amber-500', texto: `Editar canje (feriado movido al ${fechaCorta(canjeOrigen.fecha_nueva)})`, fn: () => window.openCanjeModal(ferEquipo.id, usuarioId) });
        hay.push({ icono: 'fa-rotate-left', color: 'text-red-600', peligro: true, texto: 'Quitar canje', fn: () => quitarCanje(canjeOrigen) });
    }
    if (ferEquipo) {
        hay.push({ icono: 'fa-star', color: 'text-amber-500', texto: `Editar feriado del equipo · ${ferEquipo.nombre}`, fn: () => window.openFeriadoModal(ferEquipo.id) });
        hay.push({ icono: 'fa-trash', color: 'text-red-600', peligro: true, texto: 'Eliminar feriado (para todo el equipo)',
            fn: () => eliminarRegistro('feriados', ferEquipo.id, 'Eliminar feriado',
                `Se eliminará el feriado "${ferEquipo.nombre}" para todo el equipo` +
                ((state.feriadoCanjesCache || []).some(c => c.feriado_id === ferEquipo.id) ? ', junto con sus canjes.' : '.'),
                'Feriado eliminado') });
    }

    // Agregar
    if (ferPersona && !ferPersona.canje && !te) {
        agregar.push({ icono: 'fa-right-left', color: 'text-amber-500', texto: 'Mover feriado a otra fecha (solo esta persona)', fn: () => window.openCanjeModal(ferPersona.feriado.id, usuarioId) });
    }
    if (ferPersona && !te) {
        agregar.push({ icono: 'fa-briefcase', color: 'text-teal-600', texto: 'Trabajó el feriado (TE)',
            fn: () => window.openTrabajoExtraModal(null, usuarioId, fecha, `Trabajó feriado: ${ferPersona.feriado.nombre}`) });
    }
    if (!de) agregar.push({ icono: 'fa-umbrella-beach', color: 'text-red-500', texto: 'Descanso', fn: () => window.openDescansoModal(null, fecha, usuarioId) });
    if (!dm) agregar.push({ icono: 'fa-notes-medical', color: 'text-orange-500', texto: 'Descanso médico', fn: () => window.openDescansoMedicoModal(null, fecha, usuarioId) });
    // Trabajo extra: solo en días que no son laborables (en T no cambia nada). En FE se ofrece "Trabajó el feriado".
    if (!te && (tipo === 'DO' || tipo === 'DE' || tipo === 'DM')) {
        agregar.push({ icono: 'fa-briefcase', color: 'text-teal-600', texto: 'Trabajo extra', fn: () => window.openTrabajoExtraModal(null, usuarioId, fecha) });
    }
    if (!ferEquipo) agregar.push({ icono: 'fa-star', color: 'text-amber-500', texto: 'Feriado (para todo el equipo)', fn: () => window.openFeriadoModal(null, fecha) });

    if (hay.length) secciones.push({ titulo: 'Este día', items: hay });
    if (agregar.length) secciones.push({ titulo: hay.length ? 'Agregar' : 'Registrar', items: agregar });
    return secciones;
}

window.rosterCellClick = function(usuarioId, fecha, tipo, ev) {
    if (!puedeEditarRoster()) return;
    window.cerrarMenuRoster();
    const persona = state.perfilesCache.find(p => p.id === usuarioId);
    const secciones = accionesDelDia(usuarioId, fecha, tipo);
    menuAcciones = [];
    const html = secciones.map(sec => `
        <div class="px-3 pt-2 pb-1 text-[10px] font-semibold text-slate-500 dark:text-slate-400">${sec.titulo}</div>
        ${sec.items.map(it => {
            const i = menuAcciones.push(it.fn) - 1;
            return `<button type="button" onclick="window.rosterMenuAccion(${i})" class="w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-700 ${it.peligro ? 'text-red-600 dark:text-red-400' : 'text-slate-700 dark:text-slate-200'}">
                <i class="fa-solid ${it.icono} w-4 text-center ${it.color}"></i><span>${escapeHtml(it.texto)}</span></button>`;
        }).join('')}`).join('<div class="border-t border-slate-100 dark:border-slate-700 my-1"></div>');

    const menu = document.createElement('div');
    menu.id = 'roster-menu';
    menu.setAttribute('role', 'menu');
    menu.className = 'fixed z-50 w-72 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-xl pb-1';
    menu.innerHTML = `
        <div class="px-3 py-2 border-b border-slate-100 dark:border-slate-700">
            <div class="font-semibold text-xs text-slate-800 dark:text-white truncate">${escapeHtml(persona ? nombreFormateado(persona) : '')}</div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">${fechaLegible(fecha)} · ${ESTILO_DIA[tipo]?.label || ''}</div>
        </div>${html}`;
    document.body.appendChild(menu);

    // Junto a la celda, sin salirse de la pantalla
    const celda = ev?.currentTarget || ev?.target;
    const r = celda?.getBoundingClientRect?.() || { left: 100, right: 100, top: 100, bottom: 100 };
    const w = menu.offsetWidth, h = menu.offsetHeight;
    let left = r.right + 4;
    if (left + w > window.innerWidth - 8) left = Math.max(8, r.left - w - 4);
    let top = r.top;
    if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';

    setTimeout(() => {
        document.addEventListener('mousedown', clicFueraMenu, true);
        document.addEventListener('keydown', escMenu, true);
        window.addEventListener('resize', window.cerrarMenuRoster);
        document.getElementById('roster-scroll')?.addEventListener('scroll', window.cerrarMenuRoster);
    }, 0);
};

// --- CANJE DE FERIADO (sql/034) ---
async function quitarCanje(canje) {
    const fer = (state.feriadosCache || []).find(f => f.id === canje.feriado_id);
    const persona = state.perfilesCache.find(p => p.id === canje.usuario_id);
    const ok = await confirmDelete({
        title: 'Quitar canje',
        message: `${persona ? nombreFormateado(persona) : 'Esta persona'} volverá a tener el feriado "${fer?.nombre || ''}" el ${fechaCorta(fer?.fecha)} y el ${fechaCorta(canje.fecha_nueva)} volverá a su clasificación automática.`
    });
    if (!ok) return;
    const { error } = await supabaseClient.from('feriado_canjes').delete().eq('id', canje.id);
    if (error) { toast(mensajeError(error)); return; }
    await fetchAll(); window.renderView(); toast('Canje quitado');
}

window.openCanjeModal = function(feriadoId, usuarioId) {
    if (!puedeEditarRoster()) return;
    asegurarModales();
    const fer = (state.feriadosCache || []).find(f => f.id === feriadoId);
    if (!fer) return;
    const persona = state.perfilesCache.find(p => p.id === usuarioId);
    const canje = canjeDelFeriado(usuarioId, feriadoId);
    document.getElementById('canje-title').innerText = canje ? 'Editar canje de feriado' : 'Mover feriado a otra fecha';
    document.getElementById('canje-feriado-id').value = fer.id;
    document.getElementById('canje-usuario-id').value = usuarioId;
    document.getElementById('canje-id').value = canje?.id || '';
    document.getElementById('canje-persona').innerText = persona ? nombreFormateado(persona) : '';
    document.getElementById('canje-feriado').innerText = `${fer.nombre} · ${fechaLegible(fer.fecha)} ${fer.fecha.slice(0, 4)}`;
    document.getElementById('canje-fecha').value = canje?.fecha_nueva || '';
    document.getElementById('canje-btn-quitar').classList.toggle('hidden', !canje);
    document.getElementById('modal-canje').classList.remove('hidden');
    document.getElementById('modal-canje').classList.add('flex');
};
window.closeCanjeModal = function() {
    document.getElementById('modal-canje').classList.add('hidden');
    document.getElementById('modal-canje').classList.remove('flex');
};
window.saveCanje = async function(e) {
    e.preventDefault();
    const id = document.getElementById('canje-id').value;
    const feriadoId = Number(document.getElementById('canje-feriado-id').value);
    const usuarioId = document.getElementById('canje-usuario-id').value;
    const fechaNueva = document.getElementById('canje-fecha').value;
    const fer = (state.feriadosCache || []).find(f => f.id === feriadoId);
    const actual = id ? (state.feriadoCanjesCache || []).find(c => String(c.id) === id) : null;
    if (!fechaNueva || !fer) { toast('Elige la nueva fecha'); return; }
    if (fechaNueva === fer.fecha) { toast('La nueva fecha debe ser distinta a la del feriado'); return; }
    if (!(actual && actual.fecha_nueva === fechaNueva)) {
        const tipoNuevo = clasificarDia(usuarioId, fechaNueva);
        if (tipoNuevo !== 'T') {
            toast(`El ${fechaCorta(fechaNueva)} no es un día laborable normal (T) de esta persona: es ${ESTILO_DIA[tipoNuevo]?.label?.toLowerCase() || tipoNuevo}`);
            return;
        }
        if (feriadoGlobal(fechaNueva)) { toast('La nueva fecha ya es feriado'); return; }
    }
    const payload = { feriado_id: feriadoId, usuario_id: usuarioId, fecha_nueva: fechaNueva };
    const { error } = id
        ? await supabaseClient.from('feriado_canjes').update(payload).eq('id', id)
        : await supabaseClient.from('feriado_canjes').insert([payload]);
    if (error) {
        const falta = /feriado_canjes/.test(error.message || '') && /(does not exist|schema cache|not find)/i.test(error.message || '');
        toast(falta ? 'Falta ejecutar el script sql/034_feriado_canjes.sql en Supabase' : mensajeError(error));
        return;
    }
    window.closeCanjeModal(); await fetchAll(); window.renderView(); toast('Canje guardado');
};
window.quitarCanjeActual = async function() {
    const id = document.getElementById('canje-id').value;
    const canje = (state.feriadoCanjesCache || []).find(c => String(c.id) === id);
    if (!canje) return;
    window.closeCanjeModal();
    await quitarCanje(canje);
};

// --- MODALES ---
function asegurarModales() {
    if (document.getElementById('modal-descanso')) return;
    document.body.insertAdjacentHTML('beforeend', `
        <div id="modal-descanso" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm hidden items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white" id="descanso-title">Nuevo descanso</h3>
                <form onsubmit="window.saveDescanso(event)" class="space-y-3 text-xs">
                    <input type="hidden" id="descanso-id">
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Usuario *</label>
                        <select id="descanso-usuario" required class="inp"></select>
                    </div>
                    <div class="grid grid-cols-2 gap-2">
                        <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Desde *</label><input type="date" id="descanso-inicio" required class="inp"></div>
                        <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Hasta *</label><input type="date" id="descanso-fin" required class="inp"></div>
                    </div>
                    <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Motivo</label><input type="text" id="descanso-motivo" class="inp" placeholder="Vacaciones, descanso de régimen..."></div>
                    <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                        <button type="button" onclick="window.closeDescansoModal()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="button" id="descanso-btn-eliminar" onclick="window.deleteDescansoActual()" class="px-3 py-1.5 bg-red-600 text-white rounded hidden">Eliminar</button>
                        <button type="submit" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700">Guardar</button>
                    </div>
                </form>
            </div>
        </div>

        <div id="modal-feriado" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm hidden items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white" id="feriado-title">Nuevo feriado</h3>
                <form onsubmit="window.saveFeriado(event)" class="space-y-3 text-xs">
                    <input type="hidden" id="feriado-id">
                    <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Fecha *</label><input type="date" id="feriado-fecha" required class="inp"></div>
                    <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Nombre *</label><input type="text" id="feriado-nombre" required class="inp" placeholder="Ej: Día de la Independencia"></div>
                    <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                        <button type="button" onclick="window.closeFeriadoModal()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="button" id="feriado-btn-eliminar" onclick="window.deleteFeriadoActual()" class="px-3 py-1.5 bg-red-600 text-white rounded hidden">Eliminar</button>
                        <button type="submit" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700">Guardar</button>
                    </div>
                </form>
            </div>
        </div>

        <div id="modal-canje" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm hidden items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white" id="canje-title">Mover feriado a otra fecha</h3>
                <form onsubmit="window.saveCanje(event)" class="space-y-3 text-xs">
                    <input type="hidden" id="canje-id">
                    <input type="hidden" id="canje-feriado-id">
                    <input type="hidden" id="canje-usuario-id">
                    <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                        <span class="font-semibold text-slate-600 dark:text-slate-300">Persona</span><span id="canje-persona" class="text-slate-800 dark:text-slate-200"></span>
                        <span class="font-semibold text-slate-600 dark:text-slate-300">Feriado</span><span id="canje-feriado" class="text-slate-800 dark:text-slate-200"></span>
                    </div>
                    <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Nueva fecha del feriado *</label><input type="date" id="canje-fecha" required class="inp"></div>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400">Solo para esta persona: el día del feriado pasa a ser laborable (T) y la nueva fecha queda como feriado (FE). Debe ser un día T. El resto del equipo no cambia.</p>
                    <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                        <button type="button" onclick="window.closeCanjeModal()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="button" id="canje-btn-quitar" onclick="window.quitarCanjeActual()" class="px-3 py-1.5 bg-red-600 text-white rounded hidden">Quitar canje</button>
                        <button type="submit" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700">Guardar</button>
                    </div>
                </form>
            </div>
        </div>

        <div id="modal-te" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm hidden items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white" id="te-title">Nuevo trabajo extra</h3>
                <form onsubmit="window.saveTrabajoExtra(event)" class="space-y-3 text-xs">
                    <input type="hidden" id="te-id">
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Usuario *</label>
                        <select id="te-usuario" required class="inp"></select>
                    </div>
                    <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Fecha *</label><input type="date" id="te-fecha" required class="inp"></div>
                    <div><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Motivo</label><input type="text" id="te-motivo" class="inp" placeholder="Ej: vaciado de losa"></div>
                    <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                        <button type="button" onclick="window.closeTrabajoExtraModal()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="button" id="te-btn-eliminar" onclick="window.deleteTrabajoExtraActual()" class="px-3 py-1.5 bg-red-600 text-white rounded hidden">Eliminar</button>
                        <button type="submit" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700">Guardar</button>
                    </div>
                </form>
            </div>
        </div>
    `);
}

function llenarUsuarios(selectId, valorSeleccionado) {
    const sel = document.getElementById(selectId);
    sel.innerHTML = state.perfilesCache.map(p => `<option value="${p.id}" ${p.id === valorSeleccionado ? 'selected' : ''}>${escapeHtml(nombreFormateado(p))} · ${escapeHtml(p.cargo || 'Sin cargo')}</option>`).join('');
}

window.openDescansoModal = function(id, fechaPredefinida, usuarioId) {
    if (!puedeEditarRoster()) return;
    asegurarModales();
    window._isDM = false;   // la misma ventana sirve para descanso médico: siempre empezar como descanso normal
    const d = id ? (state.descansosCache || []).find(x => x.id === id) : null;
    document.getElementById('descanso-title').innerText = d ? 'Editar descanso' : 'Nuevo descanso';
    document.getElementById('descanso-id').value = d?.id || '';
    llenarUsuarios('descanso-usuario', d?.usuario_id || usuarioId);
    document.getElementById('descanso-inicio').value = d?.fecha_inicio || fechaPredefinida || '';
    document.getElementById('descanso-fin').value = d?.fecha_fin || fechaPredefinida || '';
    document.getElementById('descanso-motivo').value = d?.motivo || '';
    document.getElementById('descanso-btn-eliminar').classList.toggle('hidden', !d);
    document.getElementById('modal-descanso').classList.remove('hidden');
    document.getElementById('modal-descanso').classList.add('flex');
};
window.closeDescansoModal = function() {
    document.getElementById('modal-descanso').classList.add('hidden');
    document.getElementById('modal-descanso').classList.remove('flex');
};
window.saveDescanso = async function(e) {
    e.preventDefault();
    const id = document.getElementById('descanso-id').value;
    const payload = {
        usuario_id: document.getElementById('descanso-usuario').value,
        fecha_inicio: document.getElementById('descanso-inicio').value,
        fecha_fin: document.getElementById('descanso-fin').value,
        motivo: document.getElementById('descanso-motivo').value || null
    };
    
    if (payload.fecha_fin < payload.fecha_inicio) { 
        toast('La fecha fin no puede ser anterior al inicio'); 
        return; 
    }

    // Evaluamos si es descanso médico o normal
    const tabla = window._isDM ? 'descansos_medicos' : 'descansos';
    const nombre = window._isDM ? 'Descanso médico' : 'Descanso';

    const { error } = id
        ? await supabaseClient.from(tabla).update(payload).eq('id', id)
        : await supabaseClient.from(tabla).insert([payload]);
        
    if (error) { toast(mensajeError(error)); return; }
    
    window._isDM = false; // Reseteamos la bandera
    window.closeDescansoModal(); 
    await fetchAll(); 
    window.renderView(); 
    toast(nombre + ' guardado');
};

window.deleteDescansoActual = async function() {
    const id = document.getElementById('descanso-id').value;
    if (!id) return;

    const tabla = window._isDM ? 'descansos_medicos' : 'descansos';
    const nombre = window._isDM ? 'descanso médico' : 'descanso';

    const ok = await confirmDelete({ title: 'Eliminar ' + nombre, message: 'Se eliminará este período. Los días volverán a su clasificación automática.' });
    if (!ok) return;
    
    const { error } = await supabaseClient.from(tabla).delete().eq('id', id);
    if (error) { toast(mensajeError(error)); return; }
    
    window._isDM = false; // Reseteamos la bandera
    window.closeDescansoModal(); 
    await fetchAll(); 
    window.renderView(); 
    toast(nombre.charAt(0).toUpperCase() + nombre.slice(1) + ' eliminado');
};

window.openFeriadoModal = function(id, fechaPredefinida) {
    if (!puedeEditarRoster()) return;
    asegurarModales();
    const f = id ? (state.feriadosCache || []).find(x => x.id === id) : null;
    document.getElementById('feriado-title').innerText = f ? 'Editar feriado' : 'Nuevo feriado';
    document.getElementById('feriado-id').value = f?.id || '';
    document.getElementById('feriado-fecha').value = f?.fecha || fechaPredefinida || '';
    document.getElementById('feriado-nombre').value = f?.nombre || '';
    document.getElementById('feriado-btn-eliminar').classList.toggle('hidden', !f);
    document.getElementById('modal-feriado').classList.remove('hidden');
    document.getElementById('modal-feriado').classList.add('flex');
};
window.closeFeriadoModal = function() {
    document.getElementById('modal-feriado').classList.add('hidden');
    document.getElementById('modal-feriado').classList.remove('flex');
};
window.saveFeriado = async function(e) {
    e.preventDefault();
    const id = document.getElementById('feriado-id').value;
    const payload = {
        fecha: document.getElementById('feriado-fecha').value,
        nombre: document.getElementById('feriado-nombre').value.trim()
    };
    if (!payload.nombre) { toast('Nombre requerido'); return; }
    const { error } = id
        ? await supabaseClient.from('feriados').update(payload).eq('id', id)
        : await supabaseClient.from('feriados').insert([payload]);
    if (error) { toast(mensajeError(error)); return; }
    window.closeFeriadoModal(); await fetchAll(); window.renderView(); toast('Feriado guardado');
};
window.deleteFeriadoActual = async function() {
    const id = document.getElementById('feriado-id').value;
    if (!id) return;
    const ok = await confirmDelete({ title: 'Eliminar feriado', message: 'Se eliminará este feriado. Ese día volverá a su clasificación automática.' });
    if (!ok) return;
    const { error } = await supabaseClient.from('feriados').delete().eq('id', id);
    if (error) { toast(mensajeError(error)); return; }
    window.closeFeriadoModal(); await fetchAll(); window.renderView(); toast('Feriado eliminado');
};

window.openTrabajoExtraModal = function(id, usuarioId, fecha, motivo) {
    if (!puedeEditarRoster()) return;
    asegurarModales();
    const te = id ? (state.trabajosExtraCache || []).find(x => x.id === id) : null;
    document.getElementById('te-title').innerText = te ? 'Editar trabajo extra' : 'Nuevo trabajo extra';
    document.getElementById('te-id').value = te?.id || '';
    llenarUsuarios('te-usuario', te?.usuario_id || usuarioId);
    document.getElementById('te-fecha').value = te?.fecha || fecha || '';
    document.getElementById('te-motivo').value = te?.motivo || motivo || '';
    document.getElementById('te-btn-eliminar').classList.toggle('hidden', !te);
    document.getElementById('modal-te').classList.remove('hidden');
    document.getElementById('modal-te').classList.add('flex');
};
window.closeTrabajoExtraModal = function() {
    document.getElementById('modal-te').classList.add('hidden');
    document.getElementById('modal-te').classList.remove('flex');
};
window.saveTrabajoExtra = async function(e) {
    e.preventDefault();
    const id = document.getElementById('te-id').value;
    const payload = {
        usuario_id: document.getElementById('te-usuario').value,
        fecha: document.getElementById('te-fecha').value,
        motivo: document.getElementById('te-motivo').value || null
    };
    const { error } = id
        ? await supabaseClient.from('trabajos_extra').update(payload).eq('id', id)
        : await supabaseClient.from('trabajos_extra').insert([payload]);
    if (error) { toast(mensajeError(error)); return; }
    window.closeTrabajoExtraModal(); await fetchAll(); window.renderView(); toast('Trabajo extra guardado');
};
window.deleteTrabajoExtraActual = async function() {
    const id = document.getElementById('te-id').value;
    if (!id) return;
    const ok = await confirmDelete({ title: 'Eliminar trabajo extra', message: 'Se eliminará este trabajo extra. Ese día volverá a su clasificación automática.' });
    if (!ok) return;
    const { error } = await supabaseClient.from('trabajos_extra').delete().eq('id', id);
    if (error) { toast(mensajeError(error)); return; }
    window.closeTrabajoExtraModal(); await fetchAll(); window.renderView(); toast('Trabajo extra eliminado');
};

// --- HELPERS EXPORTADOS PARA OTROS MÓDULOS ---
export function esDiaLaborable(usuarioId, fechaStr) {
    const tipo = clasificarDia(usuarioId, fechaStr);
    return tipo === 'T' || tipo === 'TE';
}

export function tipoDia(usuarioId, fechaStr) {
    return clasificarDia(usuarioId, fechaStr);
}

window.openDescansoMedicoModal = function(id, fechaPredefinida, usuarioId) {
    if (!puedeEditarRoster()) return;
    asegurarModales();
    const d = id ? (state.descansosMedicosCache || []).find(x => x.id === id) : null;
    
    document.getElementById('descanso-title').innerText = d ? 'Editar descanso médico' : 'Nuevo descanso médico';
    document.getElementById('descanso-id').value = d?.id || '';
    llenarUsuarios('descanso-usuario', d?.usuario_id || usuarioId);
    document.getElementById('descanso-inicio').value = d?.fecha_inicio || fechaPredefinida || '';
    document.getElementById('descanso-fin').value = d?.fecha_fin || fechaPredefinida || '';
    document.getElementById('descanso-motivo').value = d?.motivo || '';

    document.getElementById('descanso-btn-eliminar').classList.toggle('hidden', !d);

    window._isDM = true; 
    document.getElementById('modal-descanso').classList.remove('hidden');
    document.getElementById('modal-descanso').classList.add('flex');
};
