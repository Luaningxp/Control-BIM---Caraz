import { supabaseClient, state, fetchSemanasDashboard } from './db.js';
import { escapeHtml, fmtDate, nombreFormateado, toast } from './utils.js';

export const TIPOS_REPROGRAMACION = {
    desplazamiento: 'Desplazamiento',
    ampliacion: 'Ampliación de plazo',
    inicio_diferido: 'Inicio diferido',
    compresion: 'Compresión',
    otro: 'Otro'
};

export const MAX_CAUSAS_REPROGRAMACION = 5;

// Causas de una reprogramación, en orden (la primera es la principal).
// Antes del sql/027 solo existía causa_id.
export function causasDeReprogramacion(r) {
    if (Array.isArray(r?.causas_ids) && r.causas_ids.length) return r.causas_ids.map(Number);
    return r?.causa_id ? [Number(r.causa_id)] : [];
}

// Lista de hasta 5 selectores de causa dentro de `cont`.
// Devuelve una función que lee los ids elegidos (sin vacíos ni repetidos).
function montarSelectorCausas(cont, opciones, iniciales, { textoVacio = '— Seleccionar —', etiquetaInactiva = false } = {}) {
    const opcionesHtml = (sel) => `<option value="">${textoVacio}</option>` + opciones.map(c =>
        `<option value="${c.id}" ${Number(c.id) === Number(sel) ? 'selected' : ''}>${escapeHtml(c.nombre)}${etiquetaInactiva && c.activo === false ? ' (inactiva)' : ''}</option>`).join('');
    const filas = cont.querySelector('[data-causas-filas]');
    const btnAgregar = cont.querySelector('[data-causas-agregar]');

    const actualizar = () => {
        const n = filas.children.length;
        btnAgregar.classList.toggle('hidden', n >= MAX_CAUSAS_REPROGRAMACION);
        filas.querySelectorAll('[data-causa-quitar]').forEach(b => b.classList.toggle('invisible', n <= 1));
        filas.querySelectorAll('[data-causa-num]').forEach((el, i) => { el.textContent = i + 1; });
    };
    const agregar = (sel = null) => {
        if (filas.children.length >= MAX_CAUSAS_REPROGRAMACION) return;
        const fila = document.createElement('div');
        fila.className = 'flex items-center gap-1';
        fila.innerHTML = `
            <span data-causa-num class="w-4 text-[10px] text-slate-400 text-right flex-shrink-0"></span>
            <select class="inp flex-1" data-causa-select>${opcionesHtml(sel)}</select>
            <button type="button" data-causa-quitar class="px-1.5 text-slate-400 hover:text-red-600" title="Quitar causa"><i class="fa-solid fa-xmark"></i></button>`;
        fila.querySelector('[data-causa-quitar]').onclick = () => { fila.remove(); actualizar(); };
        filas.appendChild(fila);
        actualizar();
    };

    (iniciales.length ? iniciales : [null]).slice(0, MAX_CAUSAS_REPROGRAMACION).forEach(agregar);
    btnAgregar.onclick = () => agregar();

    return () => [...new Set([...filas.querySelectorAll('[data-causa-select]')]
        .map(s => s.value).filter(Boolean).map(Number))];
}

const htmlSelectorCausas = (titulo) => `
    <div data-causas>
        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">${titulo} <span class="font-normal text-slate-400">(hasta ${MAX_CAUSAS_REPROGRAMACION})</span></label>
        <div data-causas-filas class="space-y-1"></div>
        <button type="button" data-causas-agregar class="mt-1 text-[11px] text-sky-600 hover:text-sky-800 font-semibold"><i class="fa-solid fa-plus mr-1"></i>Agregar otra causa</button>
    </div>`;

function diasEntre(a, b) {
    return Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
}

function clasificar({ iniAnt, iniNuevo, finAnt, finNuevo }) {
    const dIni = iniAnt && iniNuevo ? diasEntre(iniAnt, iniNuevo) : 0;
    const dFin = finAnt && finNuevo ? diasEntre(finAnt, finNuevo) : 0;

    if (dIni !== 0 && dFin !== 0) {
        if (dIni === dFin) return 'desplazamiento';
        return (dFin - dIni) > 0 ? 'ampliacion' : 'compresion'; // cambio de duración
    }
    if (dFin > 0) return 'ampliacion';
    if (dFin < 0) return 'compresion';
    if (dIni > 0) return 'inicio_diferido';
    return 'otro';
}

// Devuelve null si no hay reprogramación.
// Cargar una fecha por primera vez es planificar, no reprogramar.
export function detectarReprogramacion(previa, payload) {
    if (!previa) return null;

    const iniAnt = previa.fecha_inicio_programado || null;
    const finAnt = previa.fecha_fin || null;
    const iniNuevo = payload.fecha_inicio_programado || null;
    const finNuevo = payload.fecha_fin || null;

    const cambioIni = !!(iniAnt && iniNuevo && iniAnt !== iniNuevo);
    const cambioFin = !!(finAnt && finNuevo && finAnt !== finNuevo);
    if (!cambioIni && !cambioFin) return null;

    const r = { iniAnt, iniNuevo, finAnt, finNuevo, estado: previa.estado };
    r.tipo = clasificar(r);
    return r;
}

// Muestra el modal y devuelve { causas_ids, comentario }, { planificacion: true }
// (solo admins: "Es planificación, no registrar") o null si se cancela
export function pedirMotivoReprogramacion(r, { permitirPlanificacion = false } = {}) {
    return new Promise(resolve => {
        const causas = (state.causasCache || []).filter(c => c.activo !== false);
        const linea = (label, ant, nuevo) => (!ant || !nuevo || ant === nuevo) ? '' : `
            <div class="flex justify-between">
                <span class="text-slate-500 dark:text-slate-400">${label}</span>
                <span class="font-semibold text-slate-800 dark:text-slate-200">${fmtDate(ant)} → ${fmtDate(nuevo)}</span>
            </div>`;

        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4';
        overlay.style.zIndex = '70';
        overlay.innerHTML = `
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white">
                    <i class="fa-solid fa-calendar-plus text-purple-600 mr-1"></i> Reprogramación de actividad
                </h3>
                <div class="text-xs bg-slate-50 dark:bg-slate-900 rounded-lg p-3 space-y-1">
                    ${linea('Inicio', r.iniAnt, r.iniNuevo)}
                    ${linea('Fin', r.finAnt, r.finNuevo)}
                    <div class="flex justify-between">
                        <span class="text-slate-500 dark:text-slate-400">Tipo</span>
                        <span class="font-semibold text-purple-700 dark:text-purple-300">${TIPOS_REPROGRAMACION[r.tipo]}</span>
                    </div>
                </div>
                <form id="rp-form" class="space-y-3 text-xs">
                    ${htmlSelectorCausas('Causas *')}
                    <p id="rp-causa-error" class="hidden text-[11px] text-red-600">Elige al menos una causa.</p>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Comentario</label>
                        <textarea id="rp-comentario" rows="2" class="inp" placeholder="Detalle breve del motivo"></textarea>
                    </div>
                    ${permitirPlanificacion ? `
                    <div class="pt-2 border-t border-slate-100 dark:border-slate-700 space-y-1">
                        <button type="button" id="rp-planificacion" class="w-full px-3 py-1.5 border border-sky-600 text-sky-700 dark:text-sky-300 font-semibold rounded hover:bg-sky-50 dark:hover:bg-slate-700">
                            <i class="fa-solid fa-calendar-check mr-1"></i> Es planificación, no registrar
                        </button>
                        <p class="text-[10px] text-slate-500 dark:text-slate-400">Guarda las fechas sin contarlo como reprogramación. La fecha original pasa a ser la nueva.</p>
                    </div>` : ''}
                    <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                        <button type="button" id="rp-cancelar" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="submit" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700">Confirmar reprogramación</button>
                    </div>
                </form>
            </div>`;
        document.body.appendChild(overlay);
        const leerCausas = montarSelectorCausas(overlay.querySelector('[data-causas]'), causas, []);

        const cerrar = (valor) => { overlay.remove(); resolve(valor); };
        overlay.querySelector('#rp-cancelar').onclick = () => cerrar(null);
        const btnPlan = overlay.querySelector('#rp-planificacion');
        if (btnPlan) btnPlan.onclick = () => cerrar({ planificacion: true });
        overlay.querySelector('#rp-form').onsubmit = (e) => {
            e.preventDefault();
            const causasIds = leerCausas();
            overlay.querySelector('#rp-causa-error').classList.toggle('hidden', causasIds.length > 0);
            if (!causasIds.length) return;
            cerrar({
                causas_ids: causasIds,
                comentario: overlay.querySelector('#rp-comentario').value.trim()
            });
        };
    });
}

// Devuelve el error de Supabase (o null si salió bien)
// "Es planificación, no registrar": la línea base pasa a ser la fecha actual (solo admins)
export async function fijarLineaBasePlanificacion(pendienteId) {
    const { error } = await supabaseClient.rpc('planificar_linea_base', { p_id: parseInt(pendienteId) });
    return error;
}

// Si falta la columna causas_ids (sql/027 sin ejecutar) avisa con un mensaje claro
const faltaSql027 = (error) => /causas_ids/.test(error?.message || '');
const MSG_FALTA_027 = 'Falta ejecutar sql/027_reprogramacion_varias_causas.sql en Supabase.';

export async function registrarReprogramacion(pendienteId, r, motivo) {
    const fila = {
        pendiente_id: parseInt(pendienteId),
        inicio_anterior: r.iniAnt,
        inicio_nuevo: r.iniNuevo,
        fin_anterior: r.finAnt,
        fin_nuevo: r.finNuevo,
        tipo: r.tipo,
        causa_id: motivo.causas_ids[0],
        causas_ids: motivo.causas_ids,
        comentario: motivo.comentario || null,
        estado_al_reprogramar: r.estado,
        usuario_id: state.currentUser.id
    };
    const { error } = await supabaseClient.from('reprogramaciones_bim').insert([fila]);
    if (error) return faltaSql027(error) ? { message: MSG_FALTA_027 } : error;
    return null;
}
// --- INSIGNIA E HISTORIAL ---
export function getReprogramaciones(pendienteId) {
    return (state.reprogramacionesCache || []).filter(r => Number(r.pendiente_id) === Number(pendienteId));
}

export function badgeReprogramada(pendienteId) {
    const n = getReprogramaciones(pendienteId).length;
    if (n === 0) return '';
    return `<button type="button" onclick="event.stopPropagation(); window.verHistorialReprogramaciones(${pendienteId})"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200 text-[10px] font-bold hover:bg-purple-200 flex-shrink-0"
        title="Ver historial de reprogramaciones"><i class="fa-solid fa-calendar-plus text-[9px]"></i> ×${n}</button>`;
}

window.verHistorialReprogramaciones = function(pendienteId) {
    const t = state.tasksCache.find(x => Number(x.id) === Number(pendienteId));
    if (!t) return;

    const eventos = getReprogramaciones(pendienteId)
        .slice()
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

    const causaNombre = (id) => {
        const c = (state.causasTodasCache || state.causasCache || []).find(x => Number(x.id) === Number(id));
        return c ? c.nombre : null;
    };
    const quien = (uid) => {
        const p = state.perfilesTodosCache.find(x => x.id === uid);
        return p ? nombreFormateado(p) : 'Usuario desconocido';
    };
    const cambio = (label, ant, nuevo) => {
        if (!ant || !nuevo || ant === nuevo) return '';
        const d = diasEntre(ant, nuevo);
        return `<div class="flex justify-between gap-2">
            <span class="text-slate-500 dark:text-slate-400">${label}</span>
            <span class="font-semibold text-slate-800 dark:text-slate-200">${fmtDate(ant)} → ${fmtDate(nuevo)}
                <span class="${d > 0 ? 'text-red-600' : 'text-emerald-600'}">(${d > 0 ? '+' : ''}${d} d)</span>
            </span></div>`;
    };

    const ini0 = t.fecha_inicio_original, fin0 = t.fecha_fin_original;
    const desvio = (fin0 && t.fecha_fin) ? diasEntre(fin0, t.fecha_fin) : null;

    const puedeEditarMotivo = !!(state.isAdmin || state.isCoordinador);
    // Eliminar: solo admin y coordinador (manpower_es_admin en Supabase), nunca supervisores
    const puedeEliminar = !!state.isAdmin;

    const tarjetas = eventos.map(r => {
        const causas = causasDeReprogramacion(r).map(id => causaNombre(id) || 'Causa eliminada');
        const fecha = new Date(r.created_at).toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' });
        const detalle = r.es_migrada
            ? '<div class="text-slate-400 italic">Registro migrado del estado "Reprogramado" (sin detalle de fechas).</div>'
            : cambio('Inicio', r.inicio_anterior, r.inicio_nuevo) + cambio('Fin', r.fin_anterior, r.fin_nuevo);
        return `
            <div class="border border-slate-200 dark:border-slate-700 rounded-lg p-3 space-y-1.5">
                <div class="flex justify-between items-center">
                    <span class="px-2 py-0.5 rounded-full bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-200 text-[10px] font-bold">${TIPOS_REPROGRAMACION[r.tipo] || 'Otro'}</span>
                    <span class="text-[10px] text-slate-400">${fecha}${puedeEditarMotivo ? ` <button type="button" onclick="window.editarMotivoReprogramacion(${r.id}, ${t.id})" class="ml-1 text-sky-600 hover:text-sky-800" title="Editar motivo"><i class="fa-solid fa-pen"></i></button>` : ''}${puedeEliminar ? ` <button type="button" onclick="window.eliminarReprogramacion(${r.id}, ${t.id})" class="ml-1 text-red-600 hover:text-red-800" title="Eliminar reprogramación (error de programación)"><i class="fa-solid fa-trash"></i></button>` : ''}</span>
                </div>
                <div class="text-[11px] space-y-0.5">${detalle}</div>
                ${causas.length ? `<div class="text-[11px]"><span class="text-slate-500 dark:text-slate-400">${causas.length > 1 ? 'Causas' : 'Causa'}:</span> <span class="font-semibold text-slate-800 dark:text-slate-200">${causas.map(escapeHtml).join(' · ')}</span></div>` : ''}
                ${r.comentario ? `<div class="text-[11px] italic text-slate-600 dark:text-slate-300">"${escapeHtml(r.comentario)}"</div>` : ''}
                <div class="text-[10px] text-slate-400">Por ${escapeHtml(quien(r.usuario_id))}${r.estado_al_reprogramar ? ` · estaba en "${escapeHtml(r.estado_al_reprogramar)}"` : ''}</div>
            </div>`;
    }).join('');

    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4';
    overlay.style.zIndex = '70';
    overlay.innerHTML = `
        <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-md w-full max-h-[85vh] flex flex-col">
            <div class="p-4 border-b border-slate-100 dark:border-slate-700">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white">
                    <i class="fa-solid fa-calendar-plus text-purple-600 mr-1"></i> Historial de reprogramaciones
                </h3>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">${escapeHtml(t.actividad)}</p>
            </div>
            <div class="p-4 overflow-y-auto space-y-3 text-xs">
                <div class="bg-slate-50 dark:bg-slate-900 rounded-lg p-3 space-y-1">
                    <div class="flex justify-between"><span class="text-slate-500 dark:text-slate-400">Plan original</span>
                        <span class="font-semibold text-slate-800 dark:text-slate-200">${ini0 ? fmtDate(ini0) : '–'} → ${fin0 ? fmtDate(fin0) : '–'}</span></div>
                    <div class="flex justify-between"><span class="text-slate-500 dark:text-slate-400">Plan vigente</span>
                        <span class="font-semibold text-slate-800 dark:text-slate-200">${t.fecha_inicio_programado ? fmtDate(t.fecha_inicio_programado) : '–'} → ${t.fecha_fin ? fmtDate(t.fecha_fin) : '–'}</span></div>
                    ${desvio !== null && desvio !== 0 ? `<div class="flex justify-between"><span class="text-slate-500 dark:text-slate-400">Desvío del fin</span>
                        <span class="font-bold ${desvio > 0 ? 'text-red-600' : 'text-emerald-600'}">${desvio > 0 ? '+' : ''}${desvio} días</span></div>` : ''}
                </div>
                ${tarjetas}
            </div>
            <div class="p-3 border-t border-slate-100 dark:border-slate-700 flex justify-end">
                <button type="button" id="hr-cerrar" class="px-4 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-xs text-slate-600 dark:text-slate-300">Cerrar</button>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    const cerrar = () => overlay.remove();
    overlay.querySelector('#hr-cerrar').onclick = cerrar;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cerrar(); });
};


// Solo admin / coordinador / BIM manager (state.isAdmin ya incluye coordinador)
window.editarMotivoReprogramacion = function(eventoId, pendienteId) {
    if (!state.isAdmin && !state.isCoordinador) { toast('Solo coordinador o administrador pueden editar el motivo.'); return; }
    const r = (state.reprogramacionesCache || []).find(x => Number(x.id) === Number(eventoId));
    if (!r) return;

    const todas = state.causasTodasCache || state.causasCache || [];
    const actuales = causasDeReprogramacion(r);
    const opciones = todas.filter(c => c.activo !== false || actuales.includes(Number(c.id)));
    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4';
    overlay.style.zIndex = '80';
    overlay.innerHTML = `
        <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3">
            <h3 class="font-bold text-sm text-slate-800 dark:text-white"><i class="fa-solid fa-pen text-sky-600 mr-1"></i> Editar motivos</h3>
            <form id="em-form" class="space-y-3 text-xs">
                ${htmlSelectorCausas('Causas')}
                <div>
                    <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Comentario</label>
                    <textarea id="em-comentario" rows="3" class="inp">${escapeHtml(r.comentario || '')}</textarea>
                </div>
                <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                    <button type="button" id="em-cancelar" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                    <button type="submit" id="em-guardar" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700 disabled:opacity-60">Guardar</button>
                </div>
            </form>
        </div>`;
    document.body.appendChild(overlay);
    const leerCausas = montarSelectorCausas(overlay.querySelector('[data-causas]'), opciones, actuales,
        { textoVacio: '— Sin causa —', etiquetaInactiva: true });
    const cerrar = () => overlay.remove();
    overlay.querySelector('#em-cancelar').onclick = cerrar;

    overlay.querySelector('#em-form').onsubmit = async (e) => {
        e.preventDefault();
        const btn = overlay.querySelector('#em-guardar');
        if (btn.disabled) return;
        btn.disabled = true;
        const causasIds = leerCausas();
        const cambios = {
            causa_id: causasIds[0] ?? null,
            causas_ids: causasIds,
            comentario: overlay.querySelector('#em-comentario').value.trim() || null
        };
        const { data, error } = await supabaseClient.from('reprogramaciones_bim')
            .update(cambios).eq('id', eventoId).select('id');
        if (error) { toast(faltaSql027(error) ? MSG_FALTA_027 : 'Error: ' + error.message); btn.disabled = false; return; }
        if (!data || data.length === 0) { toast('No se pudo editar: la base de datos no te lo permite (falta política UPDATE).'); btn.disabled = false; return; }

        Object.assign(r, cambios);
        cerrar();
        document.querySelectorAll('div.fixed').forEach(el => { if (el.querySelector('#hr-cerrar')) el.remove(); });
        window.verHistorialReprogramaciones(pendienteId);
        toast('Motivo actualizado');
    };
};


// ------------------------------------------------------------------
// ELIMINAR REPROGRAMACIÓN (solo admin / coordinador) · sql/026
// Las fechas actuales no cambian; la línea base y el PPC se recalculan en
// Supabase. Queda una copia en reprogramaciones_eliminadas.
// ------------------------------------------------------------------
window.eliminarReprogramacion = function(eventoId, pendienteId) {
    if (!state.isAdmin) { toast('Solo los administradores pueden eliminar reprogramaciones.'); return; }
    const r = (state.reprogramacionesCache || []).find(x => Number(x.id) === Number(eventoId));
    if (!r) return;

    const detalle = r.es_migrada
        ? 'Registro migrado (sin fechas)'
        : [r.inicio_anterior && r.inicio_nuevo && r.inicio_anterior !== r.inicio_nuevo ? `Inicio ${fmtDate(r.inicio_anterior)} → ${fmtDate(r.inicio_nuevo)}` : '',
           r.fin_anterior && r.fin_nuevo && r.fin_anterior !== r.fin_nuevo ? `Fin ${fmtDate(r.fin_anterior)} → ${fmtDate(r.fin_nuevo)}` : '']
            .filter(Boolean).join(' · ') || 'Sin cambio de fechas';

    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4';
    overlay.style.zIndex = '80';
    overlay.innerHTML = `
        <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-4">
            <h3 class="font-bold text-sm text-slate-800 dark:text-white"><i class="fa-solid fa-trash text-red-600 mr-1"></i> Eliminar reprogramación</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-1">${escapeHtml(detalle)}</p>
            <div class="text-[11px] text-slate-600 dark:text-slate-300 mt-3 space-y-1">
                <p>Las fechas actuales de la actividad <b>no cambian</b>: el cambio pasa a contar como planificación.</p>
                <p>Se recalculan la fecha original (línea base) y el PPC de las semanas afectadas, y deja de contar en el Pareto.</p>
                <p>Queda una copia en la auditoría (solo admins). No se puede deshacer desde la app.</p>
            </div>
            <form id="er-form" class="space-y-3 text-xs mt-3">
                <div>
                    <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Motivo (opcional)</label>
                    <textarea id="er-motivo" rows="2" class="inp" placeholder="Ej.: Error de programación del supervisor"></textarea>
                </div>
                <div class="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-700">
                    <button type="button" id="er-cancelar" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                    <button type="submit" id="er-eliminar" class="px-4 py-1.5 bg-red-600 text-white font-semibold rounded hover:bg-red-700 disabled:opacity-60">Eliminar</button>
                </div>
            </form>
        </div>`;
    document.body.appendChild(overlay);
    const cerrar = () => overlay.remove();
    overlay.querySelector('#er-cancelar').onclick = cerrar;

    overlay.querySelector('#er-form').onsubmit = async (e) => {
        e.preventDefault();
        const btn = overlay.querySelector('#er-eliminar');
        if (btn.disabled) return;
        btn.disabled = true;
        btn.textContent = 'Eliminando…';
        const motivo = overlay.querySelector('#er-motivo').value.trim() || null;
        const { data, error } = await supabaseClient.rpc('eliminar_reprogramacion', { p_id: Number(eventoId), p_motivo: motivo });
        if (error) {
            const falta = /eliminar_reprogramacion/.test(error.message || '') && /not find|does not exist|no existe/i.test(error.message || '');
            toast(falta ? 'Falta ejecutar sql/026_eliminar_reprogramaciones.sql en Supabase.' : 'Error: ' + error.message);
            btn.disabled = false; btn.textContent = 'Eliminar';
            return;
        }

        // Caché local: quitar el registro, heredar fecha nueva y nueva línea base
        state.reprogramacionesCache = (state.reprogramacionesCache || []).filter(x => Number(x.id) !== Number(eventoId));
        if (data?.heredada_por) {
            const prev = state.reprogramacionesCache.find(x => Number(x.id) === Number(data.heredada_por));
            if (prev) {
                if (r.fin_nuevo) prev.fin_nuevo = r.fin_nuevo;
                if (r.inicio_nuevo) prev.inicio_nuevo = r.inicio_nuevo;
            }
        }
        const tarea = (state.tasksTodasCache || []).find(x => Number(x.id) === Number(pendienteId));
        if (tarea && data) {
            tarea.fecha_inicio_original = data.fecha_inicio_original ?? tarea.fecha_inicio_original;
            tarea.fecha_fin_original = data.fecha_fin_original ?? tarea.fecha_fin_original;
        }
        await fetchSemanasDashboard();

        cerrar();
        document.querySelectorAll('div.fixed').forEach(el => { if (el.querySelector('#hr-cerrar')) el.remove(); });

        // Repintar sin perder el scroll
        const caja = document.querySelector('#tabla-scroll');
        const top = caja ? caja.scrollTop : 0, left = caja ? caja.scrollLeft : 0;
        const pagina = window.scrollY;
        window.renderView();
        const nueva = document.querySelector('#tabla-scroll');
        if (nueva) { nueva.scrollTop = top; nueva.scrollLeft = left; }
        window.scrollTo(0, pagina);

        if (state.reprogramacionesCache.some(x => Number(x.pendiente_id) === Number(pendienteId))) {
            window.verHistorialReprogramaciones(pendienteId);
        }
        toast('Reprogramación eliminada');
    };
};
