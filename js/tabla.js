import { supabaseClient, state, fetchAll } from './db.js';
import { marcarAperturaModalTask } from './esc-modal.js';
import { 
    escapeHtml, fmtDate, cdeBadge, nombreResponsable, toast, 
    getCriticidad, critColor, nombreFormateado, getIniciales, colorAvatar, 
    confirmDelete, semaforo, hoyLima, resolverCierre, validarFechaCierre, fechaEnRango, msgFechaFueraRango, ESTADO_REAPERTURA_DEFAULT, esAdminManpower, TZ_PROYECTO, mensajeError } from './utils.js';
import { ESTADO_ESPERA, puedeCambiarEstado, llenarSelectMotivo, ultimaCausaEspera, nombreCausaPorId } from './espera.js';
import { puedeImportarMatriz, esDeMatriz, badgeMatriz, mostrarInfoMatriz, consultaMatriz, coincideConsultaMatriz, coincideNumeroMatriz } from './matriz-restricciones.js';
import { detectarReprogramacion, pedirMotivoReprogramacion, registrarReprogramacion, fijarLineaBasePlanificacion, badgeReprogramada } from './reprogramaciones.js';



// --- HELPERS DE RECURSOS ---
function getRecursosDeTarea(pendienteId) {
    return (state.actividadRecursosCache || [])
        .filter(r => r.pendiente_id === pendienteId)
        .map(r => state.perfilesTodosCache.find(p => p.id === r.usuario_id))
        .filter(Boolean);
}

let recursosSeleccionados = new Set();

function guardarOrdenColumnas() {
    localStorage.setItem('bim_colOrder', JSON.stringify(tableState.colOrder));
}

function renderRecursosChips(pendienteId) {
    recursosSeleccionados.clear();
    if (pendienteId) {
        const existentes = (state.actividadRecursosCache || [])
            .filter(r => r.pendiente_id === pendienteId)
            .map(r => r.usuario_id);
        existentes.forEach(id => recursosSeleccionados.add(id));
    }
    actualizarChipsUI();
}

function actualizarChipsUI() {
    const box = document.getElementById('recursos-chips');
    if (!box) return;
    if (recursosSeleccionados.size === 0) {
        box.innerHTML = '<span class="text-[10px] text-slate-400 italic">Sin recursos asignados</span>';
        return;
    }
    const { carga } = calcularCargaModeladores();
    box.innerHTML = Array.from(recursosSeleccionados).map(uid => {
        const p = state.perfilesTodosCache.find(x => x.id === uid);
        if (!p) return '';
        const nombre = nombreFormateado(p);
        const info = carga[p.id];
        const punto = info ? `<span class="w-1.5 h-1.5 rounded-full ${info.color === 'red' ? 'bg-red-500' : info.color === 'amber' ? 'bg-amber-500' : 'bg-emerald-500'}"></span>` : '';
        return `
            <span class="inline-flex items-center gap-1 bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-200 px-2 py-0.5 rounded-full text-[11px] font-medium">
                ${punto}
                <div class="w-4 h-4 rounded-full ${colorAvatar(p.id)} text-white text-[8px] font-bold flex items-center justify-center">
                    ${getIniciales(nombre).toUpperCase()}
                </div>
                ${escapeHtml(nombre)}
                <button type="button" onclick="window.quitarRecurso('${uid}')" class="text-sky-600 hover:text-sky-900 dark:text-sky-400 dark:hover:text-white ml-0.5">×</button>
            </span>
        `;
    }).join('');
}

function inicializarBuscadorRecursos() {
    const input = document.getElementById('recursos-search');
    const dropdown = document.getElementById('recursos-dropdown');
    if (!input || !dropdown) return;

    const nuevoInput = input.cloneNode(true);
    input.parentNode.replaceChild(nuevoInput, input);

    nuevoInput.addEventListener('click', (e) => {
        e.stopPropagation();
        mostrarDropdownRecursos(nuevoInput.value);
    });
    nuevoInput.addEventListener('input', (e) => mostrarDropdownRecursos(e.target.value));
    dropdown.addEventListener('mousedown', (e) => e.preventDefault());

    document.addEventListener('click', (e) => {
        if (!dropdown.contains(e.target) && e.target !== nuevoInput) dropdown.classList.add('hidden');
    });

    function mostrarDropdownRecursos(query) {
        const q = (query || '').toLowerCase();
        const disponibles = state.perfilesCache.filter(p => {
            const esModelador = (p.cargo || '').toLowerCase().includes('modelador') || p.rol === 'operador';
            if (!esModelador) return false;
            if (recursosSeleccionados.has(p.id)) return false;
            if (q && !nombreFormateado(p).toLowerCase().includes(q)) return false;
            return true;
        });
        
        if (disponibles.length === 0) {
            dropdown.innerHTML = '<div class="p-2 text-[11px] text-slate-400 text-center">Sin resultados</div>';
        } else {
            const { carga } = calcularCargaModeladores();
            dropdown.innerHTML = disponibles.map(p => {
                const nombre = nombreFormateado(p);
                const info = carga[p.id];
                const sem = info ? SEMAFORO[info.color].emoji : '';
                const textoCarga = info ? ` — ${textoCargaCorto(info)}` : '';
                return `
                    <div onclick="window.agregarRecurso('${p.id}')" class="flex items-center gap-2 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer">
                        <div class="w-6 h-6 rounded-full ${colorAvatar(p.id)} text-white text-[10px] font-bold flex items-center justify-center">
                            ${getIniciales(nombre).toUpperCase()}
                        </div>
                        <div class="min-w-0">
                            <p class="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">${sem} ${escapeHtml(nombre)}</p>
                            <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${escapeHtml(p.cargo || 'Operador')}${textoCarga}</p>
                        </div>
                    </div>
                `;
            }).join('');
        }
        dropdown.classList.remove('hidden');
    }
}

window.agregarRecurso = function(uid) {
    recursosSeleccionados.add(uid);
    actualizarChipsUI();
    const input = document.getElementById('recursos-search');
    if (input) input.value = '';
    const dd = document.getElementById('recursos-dropdown');
    if (dd) dd.classList.add('hidden');
};

window.quitarRecurso = function(uid) {
    recursosSeleccionados.delete(uid);
    actualizarChipsUI();
};

// --- HELPERS DE PLANOS ---
let planosSeleccionados = new Set();

function renderPlanosChips(pendienteId) {
    planosSeleccionados.clear();
    if (pendienteId) {
        const existentes = (state.actividadPlanosCache || [])
            .filter(ap => Number(ap.pendiente_id) === Number(pendienteId))
            .map(ap => Number(ap.plano_id));
        existentes.forEach(id => planosSeleccionados.add(id));
    }
    actualizarPlanosUI();
}

function actualizarPlanosUI() {
    const box = document.getElementById('planos-chips');
    if (!box) return;
    if (planosSeleccionados.size === 0) {
        box.innerHTML = '<span class="text-[10px] text-slate-400 italic">Sin planos vinculados</span>';
        return;
    }
    box.innerHTML = Array.from(planosSeleccionados).map(pid => {
        const plano = (state.planosCache || []).find(p => Number(p.id) === Number(pid));
        if (!plano) return '';
        return `
            <span class="inline-flex items-center gap-1 bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200 px-2 py-0.5 rounded-full text-[11px] font-medium">
                <i class="fa-solid fa-file-pdf text-[10px]"></i>
                ${escapeHtml(plano.codigo)}
                <button type="button" onclick="window.quitarPlano('${pid}')" class="text-indigo-600 hover:text-indigo-900 dark:text-indigo-400 dark:hover:text-white ml-1 font-bold text-sm leading-none cursor-pointer">
                    ×
                </button>
            </span>
        `;
    }).join('');
}

function inicializarBuscadorPlanos() {
    const input = document.getElementById('planos-search');
    const dropdown = document.getElementById('planos-dropdown');
    if (!input || !dropdown) return;

    const nuevoInput = input.cloneNode(true);
    input.parentNode.replaceChild(nuevoInput, input);

    nuevoInput.addEventListener('click', (e) => {
        e.stopPropagation();
        mostrarDropdownPlanos(nuevoInput.value);
    });
    nuevoInput.addEventListener('input', (e) => mostrarDropdownPlanos(e.target.value));
    
    dropdown.addEventListener('mousedown', (e) => e.preventDefault());

    document.addEventListener('click', (e) => {
        if (!dropdown.contains(e.target) && e.target !== nuevoInput) dropdown.classList.add('hidden');
    });

    function mostrarDropdownPlanos(query) {
        const q = (query || '').toLowerCase();
        const disponibles = (state.planosCache || []).filter(p => {
            if (planosSeleccionados.has(Number(p.id))) return false;
            const text = `${p.codigo} ${p.titulo || ''}`.toLowerCase();
            return text.includes(q);
        }).slice(0, 30);
        
        if (disponibles.length === 0) {
            dropdown.innerHTML = '<div class="p-2 text-[11px] text-slate-400 text-center">Sin resultados</div>';
        } else {
            dropdown.innerHTML = disponibles.map(p => `
                <div onclick="window.agregarPlano(${p.id})" class="flex items-center gap-2 px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer border-b border-slate-50 dark:border-slate-700 last:border-0">
                    <div class="flex-shrink-0 w-6 h-6 bg-indigo-50 dark:bg-indigo-900/50 text-indigo-600 dark:text-indigo-400 rounded flex items-center justify-center">
                        <i class="fa-solid fa-file-pdf text-[10px]"></i>
                    </div>
                    <div class="truncate">
                        <p class="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">${escapeHtml(p.codigo)}</p>
                        <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${escapeHtml(p.titulo || p.disciplina || '')}</p>
                    </div>
                </div>
            `).join('');
        }
        dropdown.classList.remove('hidden');
    }
}

window.agregarPlano = function(pid) {
    planosSeleccionados.add(Number(pid));
    actualizarPlanosUI();
    const input = document.getElementById('planos-search');
    if (input) input.value = '';
    const dd = document.getElementById('planos-dropdown');
    if (dd) dd.classList.add('hidden');
};

window.quitarPlano = function(pid) {
    planosSeleccionados.delete(Number(pid));
    actualizarPlanosUI();
};

// --- HELPERS DE CAUSAS ---
let causasSeleccionadas = new Set();

function renderCausasChips(pendienteId) {
    causasSeleccionadas.clear();
    if (pendienteId) {
        const existentes = (state.tareaCausasCache || [])
            .filter(tc => Number(tc.pendiente_id) === Number(pendienteId))
            .map(tc => Number(tc.causa_id));
        existentes.forEach(id => causasSeleccionadas.add(id));
    }
    actualizarCausasUI();
}

function actualizarCausasUI() {
    const box = document.getElementById('causas-chips');
    if (!box) return;
    if (causasSeleccionadas.size === 0) {
        box.innerHTML = '<span class="text-[10px] text-slate-400 italic">Sin causas seleccionadas</span>';
        return;
    }
    box.innerHTML = Array.from(causasSeleccionadas).map(cid => {
        const c = (state.causasTodasCache || state.causasCache || []).find(x => Number(x.id) === Number(cid));
        if (!c) return '';
        return `
            <span class="inline-flex items-center gap-1 bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-200 px-2 py-0.5 rounded-full text-[11px] font-medium">
                ${escapeHtml(c.nombre)}
                <button type="button" onclick="window.quitarCausa('${cid}')" class="text-rose-600 hover:text-rose-900 dark:text-rose-400 dark:hover:text-white ml-1 font-bold text-sm leading-none cursor-pointer">×</button>
            </span>
        `;
    }).join('');
}

function inicializarBuscadorCausas() {
    const input = document.getElementById('causas-search');
    const dropdown = document.getElementById('causas-dropdown');
    if (!input || !dropdown) return;

    const nuevoInput = input.cloneNode(true);
    input.parentNode.replaceChild(nuevoInput, input);

    nuevoInput.addEventListener('click', (e) => { e.stopPropagation(); mostrarDropdownCausas(nuevoInput.value); });
    nuevoInput.addEventListener('input', (e) => mostrarDropdownCausas(e.target.value));
    dropdown.addEventListener('mousedown', (e) => e.preventDefault());
    document.addEventListener('click', (e) => {
        if (!dropdown.contains(e.target) && e.target !== nuevoInput) dropdown.classList.add('hidden');
    });

    function mostrarDropdownCausas(query) {
        const q = (query || '').toLowerCase();
        const disponibles = (state.causasCache || []).filter(c => {
            if (causasSeleccionadas.has(Number(c.id))) return false;
            if (causasSeleccionadas.size >= 5) return false;
            return !q || c.nombre.toLowerCase().includes(q);
        });
        if (disponibles.length === 0) {
            dropdown.innerHTML = '<div class="p-2 text-[11px] text-slate-400 text-center">Sin resultados o límite de 5 alcanzado</div>';
        } else {
            dropdown.innerHTML = disponibles.map(c => `
                <div onclick="window.agregarCausa(${c.id})" class="px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer text-xs text-slate-700 dark:text-slate-200">
                    ${escapeHtml(c.nombre)}
                </div>
            `).join('');
        }
        dropdown.classList.remove('hidden');
    }
}

window.agregarCausa = function(cid) {
    if (causasSeleccionadas.size >= 5) { toast('Máximo 5 causas por tarea'); return; }
    causasSeleccionadas.add(Number(cid));
    actualizarCausasUI();
    const input = document.getElementById('causas-search'); if (input) input.value = '';
    const dd = document.getElementById('causas-dropdown'); if (dd) dd.classList.add('hidden');
};
window.quitarCausa = function(cid) {
    causasSeleccionadas.delete(Number(cid));
    actualizarCausasUI();
};

// --- CARGA DE MODELADORES Y SEMÁFORO ---
function calcularCargaModeladores() {
    const CAPACIDAD_SEMANAL_H = 40;
    const PESO_IMPORTANCIA = { 'Muy alto': 3, 'Alto': 2, 'Medio': 1, 'Bajo': 0.5 };
    const hoyStr = hoyLima();

    const modeladores = state.perfilesCache.filter(p =>
        (p.cargo || '').toLowerCase().includes('modelador') || p.rol === 'operador'
    );

    const carga = {};
    modeladores.forEach(p => {
        carga[p.id] = { tareas: 0, horasEstimadas: 0, semanas: 0, color: 'green' };
    });

    state.tasksCache.filter(t => t.estado !== 'Cerrado').forEach(t => {
        const asignados = new Set();
        if (t.responsable_id) asignados.add(t.responsable_id);
        (state.actividadRecursosCache || []).filter(r => r.pendiente_id === t.id).forEach(r => asignados.add(r.usuario_id));
        asignados.forEach(uid => {
            if (!carga[uid]) return;
            carga[uid].tareas += 1;
            let dias = 0;
            if (t.fecha_fin) {
                const fin = new Date(t.fecha_fin + 'T00:00:00');
                const hoyD = new Date(hoyStr + 'T00:00:00');
                dias = Math.max(0, Math.ceil((fin - hoyD) / 86400000));
            }
            const peso = PESO_IMPORTANCIA[t.importancia] || 1;
            carga[uid].horasEstimadas += dias * 8 * peso;
        });
    });

    let maxSemanas = 0;
    let maxTareas = 0;
    Object.values(carga).forEach(c => {
        c.semanas = c.horasEstimadas / CAPACIDAD_SEMANAL_H;
        if (c.semanas > maxSemanas) { maxSemanas = c.semanas; maxTareas = c.tareas; }
    });

    Object.values(carga).forEach(c => {
        if (maxSemanas <= 0) { c.color = 'green'; return; }
        const ratio = (c.semanas / maxSemanas) * 100;
        if (ratio > 80 && maxTareas >= 3) c.color = 'red';
        else if (ratio > 50) c.color = 'amber';
        else c.color = 'green';
    });

    return { carga, maxSemanas, maxTareas };
}

const SEMAFORO = {
    green: { emoji: '🟢', clase: 'text-emerald-600 dark:text-emerald-400' },
    amber: { emoji: '🟡', clase: 'text-amber-600 dark:text-amber-400' },
    red:   { emoji: '🔴', clase: 'text-red-600 dark:text-red-400' }
};

function textoCargaCorto(info) {
    return `${info.tareas} tarea${info.tareas === 1 ? '' : 's'} · ${info.semanas.toFixed(1)} sem`;
}

const DEFAULT_COL_ORDER = ['codigo', 'actividad', 'grupo', 'especialidad', 'responsable', 'recursos', 'planos', 'importancia', 'urgencia', 'criticidad', 'estado', 'inicio', 'fin', 'cierre', 'cde'];

// --- ESTADO LOCAL DE LA TABLA ---
let tableState = {
    sortBy: 'id', sortDir: 'desc', showColMenu: false,
    colOrder: (() => {
        // Orden guardado + columnas nuevas que no existían cuando se guardó
        let guardado = null;
        try { guardado = JSON.parse(localStorage.getItem('bim_colOrder')); } catch (e) { guardado = null; }
        if (!Array.isArray(guardado)) return [...DEFAULT_COL_ORDER];
        DEFAULT_COL_ORDER.forEach((c, i) => {
            if (!guardado.includes(c)) guardado.splice(Math.min(i, guardado.length), 0, c);
        });
        return guardado;
    })(),
    visibleCols: { 
        codigo: true, actividad: true, grupo: true, especialidad: true, responsable: true, recursos: true, planos: true,
        importancia: true, urgencia: true, criticidad: true, 
        estado: true, inicio: true, fin: true, cierre: true, cde: true 
    },
    visibleProps: {}, 
    filters: { 
        search: '', grupo: '', responsable: '', recursos: '', 
        estadosOcultos: [], 
        iniDesde: '', iniHasta: '', finDesde: '', finHasta: '',
        cierreDesde: '', cierreHasta: '',
        soloVencidas: false, soloPorVencer: false, soloSinFecha: false,
        soloAsignadosAMi: true,
        origen: ''
    },
    colWidths: {
        codigo: 100, actividad: 280, grupo: 120, especialidad: 100, responsable: 140, recursos: 130, planos: 130,
        importancia: 90, urgencia: 90, criticidad: 90, estado: 100, 
        inicio: 90, fin: 90, cierre: 90, cde: 100,
        acciones: 100
    }
};

export function canEdit(t) { 
    if (state.isAdmin || state.isCoordinador || state.isSupervisor) return true;
    if (state.isModelador && t.estado_cde === 'WIP') {
        const esOwner = t.user_id === state.currentUser?.id;
        const esResponsable = t.responsable_id === state.currentUser?.id;
        const esRecurso = (state.actividadRecursosCache || []).some(
            r => r.pendiente_id === t.id && r.usuario_id === state.currentUser?.id
        );
        if (esOwner || esResponsable || esRecurso) return true;
    }
    return false;
}
export function canDelete() { return state.isAdmin || state.isCoordinador || state.isSupervisor; }
export function canRestore() { return state.isAdmin || state.isCoordinador; }
export function canTransition() { return state.isAdmin || state.isCoordinador || state.isSupervisor; }

function esMia(t) {
    const uid = state.currentUser?.id;
    if (!uid) return false;
    if (t.responsable_id === uid) return true;
    return (state.actividadRecursosCache || []).some(r => r.pendiente_id === t.id && r.usuario_id === uid);
}

// --- CAMBIO MASIVO DE GRUPO (solo admin) ---
const SIN_GRUPO = '__sin_grupo__';
const seleccionMasiva = new Set();
let destinoMasivo = '';
let modoMasivo = false;
function puedeCambioMasivo() { return state.isAdmin || state.isCoordinador; }

function opcionesGrupoCatalogo(seleccionado) {
    return state.gruposCache.filter(g => g.activo)
        .map(g => `<option value="${escapeHtml(g.nombre)}" ${seleccionado === g.nombre ? 'selected' : ''}>${escapeHtml(g.nombre)}</option>`).join('');
}

function renderBarraMasiva(tasks) {
    const n = seleccionMasiva.size;
    if (!n) return `<div class="bg-sky-50 dark:bg-sky-900/30 border border-sky-200 dark:border-sky-800 p-2 rounded-lg mb-3 text-xs text-sky-800 dark:text-sky-200"><i class="fa-solid fa-circle-info mr-1"></i>Marca las actividades con las casillas (o todas las filtradas con la casilla del encabezado) y luego elige el grupo.</div>`;
    const fuera = [...seleccionMasiva].filter(id => !tasks.some(t => t.id === id)).length;
    return `
        <div class="flex flex-wrap items-center gap-2 bg-sky-50 dark:bg-sky-900/30 border border-sky-200 dark:border-sky-800 p-2 rounded-lg mb-3 text-xs">
            <span class="font-semibold text-sky-800 dark:text-sky-200"><i class="fa-solid fa-square-check mr-1"></i>${n} seleccionada${n === 1 ? '' : 's'}</span>
            ${fuera ? `<span class="text-[10px] text-slate-500">(${fuera} fuera de los filtros actuales)</span>` : ''}
            <span class="text-slate-600 dark:text-slate-300 ml-2">Cambiar grupo a</span>
            <select id="masivo-grupo" class="inp" style="width:auto; max-width: 320px;" onchange="window.elegirDestinoMasivo(this.value)">
                <option value="">— Elegir grupo —</option>
                <option value="${SIN_GRUPO}" ${destinoMasivo === SIN_GRUPO ? 'selected' : ''}>— SIN GRUPO —</option>
                ${opcionesGrupoCatalogo(destinoMasivo)}
            </select>
            <button onclick="window.aplicarCambioMasivoGrupo()" class="px-3 py-1.5 bg-sky-600 text-white rounded-lg font-semibold hover:bg-sky-700">Aplicar</button>
            <button onclick="window.limpiarSeleccionMasiva()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-600 dark:text-slate-300">Limpiar selección</button>
        </div>`;
}

window.toggleModoMasivo = function() {
    modoMasivo = !modoMasivo;
    if (!modoMasivo) { seleccionMasiva.clear(); destinoMasivo = ''; }
    renderConservandoScroll();
};

/** Vuelve a pintar la Tabla sin perder la posición del scroll (tabla y página). */
function renderConservandoScroll() {
    const caja = document.querySelector('#tabla-scroll');
    const top = caja ? caja.scrollTop : 0, left = caja ? caja.scrollLeft : 0;
    const pagina = window.scrollY;
    window.renderView();
    const nueva = document.querySelector('#tabla-scroll');
    if (nueva) { nueva.scrollTop = top; nueva.scrollLeft = left; }
    window.scrollTo(0, pagina);
}

window.toggleSeleccionMasiva = function(id, checked) {
    if (checked) seleccionMasiva.add(id); else seleccionMasiva.delete(id);
    renderConservandoScroll();
};

window.toggleSeleccionTodas = function(checked) {
    getProcessedTasks().forEach(t => { if (checked) seleccionMasiva.add(t.id); else seleccionMasiva.delete(t.id); });
    renderConservandoScroll();
};

window.elegirDestinoMasivo = function(v) { destinoMasivo = v; };

window.limpiarSeleccionMasiva = function() { seleccionMasiva.clear(); renderConservandoScroll(); };

window.aplicarCambioMasivoGrupo = async function() {
    if (!puedeCambioMasivo()) { toast('Solo los administradores pueden cambiar grupos en lote.'); return; }
    const valor = document.getElementById('masivo-grupo')?.value || '';
    if (!valor) { toast('Elige el grupo de destino.'); return; }
    const destino = valor === SIN_GRUPO ? null : valor;
    const ids = [...seleccionMasiva];
    const tareas = state.tasksCache.filter(t => ids.includes(t.id));
    const cambian = tareas.filter(t => (t.grupo || null) !== destino);
    if (!cambian.length) { toast('Las actividades elegidas ya están en ese grupo.'); return; }

    const origen = new Map();
    cambian.forEach(t => { const k = t.grupo || 'SIN GRUPO'; origen.set(k, (origen.get(k) || 0) + 1); });
    const resumen = [...origen.entries()].sort((a, b) => b[1] - a[1]).map(([g, c]) => `  • ${c} de ${g}`).join('\n');
    const yaEstan = tareas.length - cambian.length;
    if (!confirm(`Vas a pasar ${cambian.length} actividad${cambian.length === 1 ? '' : 'es'} a "${destino || 'SIN GRUPO'}":\n\n${resumen}${yaEstan ? `\n\n(${yaEstan} ya estaban en ese grupo y no cambian.)` : ''}\n\n¿Continuar?`)) return;

    const { data, error } = await supabaseClient.rpc('cambiar_grupo_masivo', { p_ids: cambian.map(t => t.id), p_grupo: destino });
    if (error) { toast(mensajeError(error)); return; }
    seleccionMasiva.clear();
    destinoMasivo = '';
    await fetchAll();
    renderConservandoScroll();
    toast(`${data ?? cambian.length} actividad${(data ?? cambian.length) === 1 ? '' : 'es'} movida${(data ?? cambian.length) === 1 ? '' : 's'} a ${destino || 'SIN GRUPO'}`);
};

function getProcessedTasks() {
    let result = [...state.tasksCache];
        if (tableState.filters.search) {
        const q = tableState.filters.search.toLowerCase().trim();
        const cm = consultaMatriz(q);
        result = result.filter(t => {
            if (cm) return coincideConsultaMatriz(t, cm); // MR, MR-212, mr 212
            // 1. Nombre del responsable
            const nombreResp = (nombreResponsable(t, state.perfilesTodosCache) || '').toLowerCase();
            
            // 2. Nombres de los recursos
            const nombresRecursos = state.actividadRecursosCache
                .filter(r => r.pendiente_id === t.id)
                .map(r => {
                    const perfil = state.perfilesTodosCache.find(p => p.id === r.usuario_id);
                    return perfil ? nombreFormateado(perfil).toLowerCase() : '';
                })
                .join(' ');

            // 3. Evaluar
            return (t.actividad || '').toLowerCase().includes(q) || 
                   (t.codigo_contenedor || '').toLowerCase().includes(q) ||
                   nombreResp.includes(q) ||
                   nombresRecursos.includes(q) ||
                   coincideNumeroMatriz(t, q);
        });
    }
    if (tableState.filters.grupo === SIN_GRUPO) result = result.filter(t => !t.grupo);
    else if (tableState.filters.grupo) result = result.filter(t => t.grupo === tableState.filters.grupo);
    if (tableState.filters.responsable) result = result.filter(t => t.responsable_id === tableState.filters.responsable);
    if (tableState.filters.recursos) {
        result = result.filter(t => 
            (state.actividadRecursosCache || []).some(r => r.pendiente_id === t.id && r.usuario_id === tableState.filters.recursos)
        );
    }
    if (tableState.filters.estadosOcultos && tableState.filters.estadosOcultos.length > 0) {
        result = result.filter(t => !tableState.filters.estadosOcultos.includes(t.estado));
    }

    if (tableState.filters.iniDesde) result = result.filter(t => t.fecha_inicio_programado && t.fecha_inicio_programado >= tableState.filters.iniDesde);
    if (tableState.filters.iniHasta) result = result.filter(t => t.fecha_inicio_programado && t.fecha_inicio_programado <= tableState.filters.iniHasta);
    if (tableState.filters.finDesde) result = result.filter(t => t.fecha_fin && t.fecha_fin >= tableState.filters.finDesde);
    if (tableState.filters.finHasta) result = result.filter(t => t.fecha_fin && t.fecha_fin <= tableState.filters.finHasta);
    if (tableState.filters.cierreDesde) result = result.filter(t => t.fecha_cierre && t.fecha_cierre >= tableState.filters.cierreDesde);
    if (tableState.filters.cierreHasta) result = result.filter(t => t.fecha_cierre && t.fecha_cierre <= tableState.filters.cierreHasta);

    if (tableState.filters.soloVencidas) result = result.filter(t => semaforo(t) === 'Vencida');
    if (tableState.filters.soloAsignadosAMi) {
        result = result.filter(esMia);
    }
    if (tableState.filters.origen === 'matriz') result = result.filter(esDeMatriz);
    else if (tableState.filters.origen === 'app') result = result.filter(t => !esDeMatriz(t));
    if (tableState.filters.soloPorVencer) result = result.filter(t => semaforo(t) === 'Por vencer');
    if (tableState.filters.soloSinFecha) result = result.filter(t => semaforo(t) === 'Sin fecha');

    result.sort((a, b) => {
        let valA = a[tableState.sortBy] || '';
        let valB = b[tableState.sortBy] || '';
        if (tableState.sortBy === 'criticidad') {
            const weights = { 'Muy alto': 4, 'Alto': 3, 'Medio': 2, 'Bajo': 1 };
            valA = weights[getCriticidad(a)] || 0;
            valB = weights[getCriticidad(b)] || 0;
        } else if (tableState.sortBy === 'importancia' || tableState.sortBy === 'urgencia') {
            const weights = { 'Muy alto': 4, 'Alto': 3, 'Medio': 2, 'Bajo': 1 };
            valA = weights[a[tableState.sortBy]] || 0;
            valB = weights[b[tableState.sortBy]] || 0;
        } else if (tableState.sortBy.startsWith('prop_')) {
            const pid = parseInt(tableState.sortBy.split('_')[1]);
            const pvA = state.propValsCache.find(v => v.pendiente_id === a.id && v.propiedad_id === pid);
            const pvB = state.propValsCache.find(v => v.pendiente_id === b.id && v.propiedad_id === pid);
            valA = pvA ? (pvA.valor_texto || pvA.valor_numero || pvA.valor_fecha || '') : '';
            valB = pvB ? (pvB.valor_texto || pvB.valor_numero || pvB.valor_fecha || '') : '';
        }
        if (valA < valB) return tableState.sortDir === 'asc' ? -1 : 1;
        if (valA > valB) return tableState.sortDir === 'asc' ? 1 : -1;
        return 0;
    });
    return result;
}

function toggleSort(col) { if (tableState.sortBy === col) tableState.sortDir = tableState.sortDir === 'asc' ? 'desc' : 'asc'; else { tableState.sortBy = col; tableState.sortDir = 'asc'; } window.renderView(); }
function toggleCol(col) { tableState.visibleCols[col] = !tableState.visibleCols[col]; window.renderView(); }
function toggleProp(pid) { tableState.visibleProps[pid] = tableState.visibleProps[pid] === false ? true : false; window.renderView(); }
function toggleColMenu() { tableState.showColMenu = !tableState.showColMenu; window.renderView(); }
function getSortIcon(col) { if (tableState.sortBy !== col) return '<i class="fa-solid fa-sort text-slate-300 ml-1 text-[10px]"></i>'; return tableState.sortDir === 'asc' ? '<i class="fa-solid fa-sort-up text-sky-600 ml-1 text-[10px]"></i>' : '<i class="fa-solid fa-sort-down text-sky-600 ml-1 text-[10px]"></i>'; }

let isResizing = false, currentCol = null, startX = 0, startWidth = 0;
function initResize(e, colKey) {
    isResizing = true; currentCol = colKey; startX = e.pageX; startWidth = tableState.colWidths[colKey] || 100;
    document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none';
    document.querySelectorAll('th').forEach(th => { th.style.pointerEvents = 'none'; });
    document.addEventListener('mousemove', doResize); document.addEventListener('mouseup', stopResize);
    e.preventDefault(); e.stopPropagation();
}
function doResize(e) {
    if (!isResizing) return;
    const newWidth = Math.max(50, startWidth + (e.pageX - startX));
    tableState.colWidths[currentCol] = newWidth;
    const th = document.querySelector(`th[data-col="${currentCol}"]`);
    if (th) { th.style.width = `${newWidth}px`; th.style.minWidth = `${newWidth}px`; th.style.maxWidth = `${newWidth}px`; }
    document.querySelectorAll(`td[data-col="${currentCol}"]`).forEach(td => { td.style.width = `${newWidth}px`; td.style.minWidth = `${newWidth}px`; td.style.maxWidth = `${newWidth}px`; });
    e.preventDefault();
}
function stopResize(e) {
    if (!isResizing) return;
    setTimeout(() => { document.querySelectorAll('th').forEach(th => { th.style.pointerEvents = 'auto'; }); }, 50);
    isResizing = false; currentCol = null;
    document.body.style.cursor = ''; document.body.style.userSelect = '';
    document.removeEventListener('mousemove', doResize); document.removeEventListener('mouseup', stopResize);
    e.preventDefault(); e.stopPropagation();
}

let verArchivadas = false;

window.toggleVerArchivadas = function() { verArchivadas = !verArchivadas; window.renderView(); };

// Vista "Archivadas": solo admins (BIM Manager / Coordinador BIM) ven y restauran
function renderArchivadas(container) {
    const q = (tableState.filters.search || '').toLowerCase();
    const archivadas = (state.tasksTodasCache || [])
        .filter(t => t.archivada_en)
        .filter(t => !q || String(t.actividad || '').toLowerCase().includes(q) || String(t.codigo_contenedor || '').toLowerCase().includes(q))
        .sort((a, b) => String(b.archivada_en).localeCompare(String(a.archivada_en)));
    const quien = (uid) => { const p = state.perfilesTodosCache.find(x => x.id === uid); return p ? nombreFormateado(p) : '—'; };
    const cuando = (ts) => ts ? new Intl.DateTimeFormat('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(ts)) : '–';

    container.innerHTML = `
        <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-3 bg-white dark:bg-slate-800 p-3 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm mb-4">
            <div class="flex items-center gap-2 w-full">
                <div class="relative w-full max-w-xs">
                    <i class="fa-solid fa-magnifying-glass absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-xs"></i>
                    <input type="text" id="tbl-search-arch" placeholder="Buscar archivada..." value="${escapeHtml(tableState.filters.search)}" class="w-full border border-slate-300 dark:border-slate-600 rounded-lg pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:border-sky-600">
                </div>
                <p class="text-[11px] text-slate-500 dark:text-slate-400">Actividades eliminadas: no aparecen en ninguna vista ni cuentan en el PPC de ninguna semana, pero conservan sus HH (siguen sumando en horas). Si se restauran, vuelven a contar en el PPC.</p>
            </div>
            <button onclick="window.toggleVerArchivadas()" class="px-3 py-1.5 bg-sky-600 text-white rounded-lg text-xs font-semibold whitespace-nowrap"><i class="fa-solid fa-arrow-left mr-1"></i> Volver a la tabla</button>
        </div>
        <div class="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm overflow-x-auto">
            <table class="w-full text-left text-xs">
                <thead class="bg-slate-50 dark:bg-slate-800 text-[10px] font-bold tracking-wider text-slate-500 dark:text-slate-300">
                    <tr><th class="p-3">Código</th><th class="p-3">Actividad</th><th class="p-3">Grupo</th><th class="p-3">Estado</th><th class="p-3">Fin prog.</th><th class="p-3">Eliminada el</th><th class="p-3">Eliminada por</th><th class="p-3 text-center">Acción</th></tr>
                </thead>
                <tbody class="divide-y divide-slate-100 dark:divide-slate-700">
                    ${archivadas.length === 0 ? '<tr><td colspan="8" class="p-6 text-center text-slate-400 italic">No hay actividades archivadas.</td></tr>' : archivadas.map(t => `
                        <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/40">
                            <td class="p-3 text-slate-500">${escapeHtml(t.codigo_contenedor || '#' + t.id)}</td>
                            <td class="p-3 font-semibold text-slate-700 dark:text-slate-200">${escapeHtml(t.actividad)}</td>
                            <td class="p-3 text-slate-500">${escapeHtml(t.grupo || '—')}</td>
                            <td class="p-3 text-slate-500">${escapeHtml(t.estado || '—')}</td>
                            <td class="p-3 text-slate-500">${fmtDate(t.fecha_fin)}</td>
                            <td class="p-3 text-slate-500">${cuando(t.archivada_en)}</td>
                            <td class="p-3 text-slate-500">${escapeHtml(quien(t.archivada_por))}</td>
                            <td class="p-3 text-center"><button onclick="window.restaurarTask(${t.id})" class="px-2.5 py-1 rounded border border-sky-600 text-sky-600 hover:bg-sky-50 dark:hover:bg-sky-900/30 text-[11px] font-semibold"><i class="fa-solid fa-rotate-left mr-1"></i>Restaurar</button></td>
                        </tr>`).join('')}
                </tbody>
            </table>
        </div>`;

    const inp = document.getElementById('tbl-search-arch');
    if (inp) inp.addEventListener('change', (e) => { tableState.filters.search = e.target.value; window.renderView(); });
}

export function renderTabla(container) {
    if (verArchivadas && canRestore()) { renderArchivadas(container); return; }
    const tasks = getProcessedTasks();
    const gruposOpts = [...new Set(state.tasksCache.map(t => t.grupo).filter(Boolean))].sort();
            const respOpts = state.perfilesCache
            .filter(esResponsableValido)
            .map(p => ({ id: p.id, name: nombreFormateado(p) }))
            .sort((a, b) => a.name.localeCompare(b.name));
    const recursosOpts = state.perfilesCache.filter(p => (p.cargo || '').toLowerCase().includes('modelador') || p.rol === 'operador');
    const visiblePropDefs = state.propDefsCache.filter(pd => tableState.visibleProps[pd.id] !== false);

    const estadoColors = { 'No iniciado': 'bg-slate-400', 'En proceso': 'bg-sky-500', 'En espera': 'bg-amber-500', 'Cerrado': 'bg-teal-500', 'Terminado': 'bg-emerald-500' };
    const colStyle = (key) => `width: ${tableState.colWidths[key] || 100}px; min-width: ${tableState.colWidths[key] || 100}px; max-width: ${tableState.colWidths[key] || 100}px;`;
    const resizer = (key) => `<div class="absolute right-0 top-0 w-2 h-full cursor-col-resize bg-slate-300 dark:bg-slate-600 opacity-0 hover:opacity-100 transition-opacity z-30" onmousedown="window.initResize(event, '${key}')"></div>`;
    const thClass = "p-3 relative group border-r border-slate-200 dark:border-slate-700 last:border-r-0 text-[10px] font-bold tracking-wider text-slate-500 bg-slate-50 dark:bg-slate-800 dark:text-slate-300";
    if (!puedeCambioMasivo()) modoMasivo = false;
    const masivo = modoMasivo;
    if (masivo) {
        // Quita de la selección lo que ya no existe (eliminadas, recargas)
        [...seleccionMasiva].forEach(id => { if (!state.tasksCache.some(t => t.id === id)) seleccionMasiva.delete(id); });
    } else seleccionMasiva.clear();
    const offSel = masivo ? 32 : 0;
    const todasSel = tasks.length > 0 && tasks.every(t => seleccionMasiva.has(t.id));
    const filtrosActivos = Object.values(tableState.filters).filter(v => v !== '' && v !== false && (Array.isArray(v) ? v.length > 0 : true)).length;

    container.innerHTML = `
        <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-3 bg-white dark:bg-slate-800 p-3 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm mb-4">
            <div class="flex flex-1 items-center gap-2 w-full">
                <div class="relative w-full max-w-xs">
                    <i class="fa-solid fa-magnifying-glass absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-xs"></i>
                    <input type="text" id="tbl-search" placeholder="Buscar actividad..." value="${tableState.filters.search}" class="w-full border border-slate-300 dark:border-slate-600 rounded-lg pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:border-sky-600">
            </div>
                <button onclick="window.toggleFilterDrawer()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center gap-1.5">
                    <i class="fa-solid fa-filter"></i> Filtros
                    ${filtrosActivos > 0 ? `<span class="bg-sky-600 text-white rounded-full px-1.5 text-[10px]">${filtrosActivos}</span>` : ''}
                </button>
                <button onclick="window.toggleSoloAsignadosAMi()" class="px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${tableState.filters.soloAsignadosAMi ? 'bg-sky-600 text-white' : 'border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'}">
                    <i class="fa-solid fa-user-check"></i> Asignados a mí
                </button>
            </div>
            <div class="flex items-center gap-2">
                <div class="relative">
                    <button onclick="window.toggleColMenu()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center gap-1.5"><i class="fa-solid fa-table-columns"></i> Columnas <i class="fa-solid fa-chevron-down text-[10px]"></i></button>
                    <div class="${tableState.showColMenu ? 'block' : 'hidden'} absolute right-0 mt-1 w-56 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg z-50 py-1 max-h-64 overflow-y-auto">
                        ${Object.keys(tableState.visibleCols).map(col => `<label class="flex items-center gap-2 px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer text-xs capitalize"><input type="checkbox" onchange="window.toggleCol('${col}')" ${tableState.visibleCols[col] ? 'checked' : ''} class="rounded text-sky-600"> ${col.replace('_', ' ')}</label>`).join('')}
                        ${state.propDefsCache.length > 0 ? `<div class="px-3 py-1 text-[10px] font-bold text-slate-400 uppercase border-t border-slate-100 dark:border-slate-700 mt-1">Personalizadas</div>${state.propDefsCache.map(pd => `<label class="flex items-center gap-2 px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer text-xs"><input type="checkbox" onchange="window.toggleProp(${pd.id})" ${tableState.visibleProps[pd.id] !== false ? 'checked' : ''} class="rounded text-sky-600"> ${escapeHtml(pd.nombre)}</label>`).join('')}` : ''}
                    </div>
                </div>
                ${puedeCambioMasivo() ? `<button onclick="window.toggleModoMasivo()" class="px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${modoMasivo ? 'bg-sky-600 text-white' : 'border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'}" title="Solo administradores"><i class="fa-solid fa-layer-group"></i> ${modoMasivo ? 'Terminar edición de grupos' : 'Editar grupos masivamente'}</button>` : ''}
                ${canRestore() ? `<button onclick="window.toggleVerArchivadas()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center gap-1.5" title="Actividades eliminadas (solo administradores)"><i class="fa-solid fa-box-archive"></i> Archivadas (${(state.tasksTodasCache || []).filter(t => t.archivada_en).length})</button>` : ''}
                ${puedeImportarMatriz() ? `<button onclick="window.importarMatrizRestricciones()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 flex items-center gap-1.5" title="Crea o actualiza actividades desde el Excel de la matriz de restricciones (Área BIM, no cumplidas)"><i class="fa-solid fa-file-excel text-green-600"></i> Importar matriz</button>` : ''}
                <button onclick="window.fetchAll().then(window.renderView)" class="px-3 py-1.5 bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 rounded-lg text-xs font-medium hover:bg-slate-200 dark:hover:bg-slate-600 transition"><i class="fa-solid fa-rotate-right mr-1"></i> Refrescar</button>
            </div>
        </div>

        ${masivo ? renderBarraMasiva(tasks) : ''}

        <div class="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm">
            <div id="tabla-scroll" class="overflow-x-auto overflow-y-auto max-h-[70vh] custom-scrollbar relative">
               <table class="text-left text-xs" style="table-layout: fixed;">
                   <thead class="sticky top-0 z-30 shadow-sm">
                        <tr class="bg-slate-50 dark:bg-slate-800">
                            ${masivo ? `<th style="width:32px;min-width:32px;max-width:32px;left:0px;" class="p-2 text-center sticky z-20 bg-slate-50 dark:bg-slate-800 border-r border-slate-200 dark:border-slate-700"><input type="checkbox" title="Seleccionar todas las filtradas" ${todasSel ? 'checked' : ''} onclick="event.stopPropagation()" onchange="window.toggleSeleccionTodas(this.checked)" class="w-3.5 h-3.5 rounded text-sky-600 cursor-pointer"></th>` : ''}
                            ${tableState.colOrder.map((col, idx) => {
                                if (!tableState.visibleCols[col]) return '';
                                let title = col.replace('_', ' ');
                                if (col === 'cde') title = 'CDE ISO';
                                
                                // Clases sticky para Código y Actividad
                                let stickyClass = '';
                                let stickyStyle = '';
                                if (col === 'codigo') {
                                    stickyClass = 'sticky left-0 z-20 bg-slate-50 dark:bg-slate-800';
                                    stickyStyle = `left: ${offSel}px;`;
                                } else if (col === 'actividad') {
                                    stickyClass = 'sticky z-20 bg-slate-50 dark:bg-slate-800';
                                    stickyStyle = `left: ${offSel + 100}px;`;
                                }

                                return `<th data-col="${col}" draggable="true" 
                                            ondragstart="window.handleDragStart(event, '${col}')" 
                                            ondragover="window.handleDragOver(event)" 
                                            ondrop="window.handleDrop(event, '${col}')"
                                            style="${colStyle(col)} ${stickyStyle}" 
                                            class="${thClass} ${stickyClass} cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-700 select-none" 
                                            onclick="window.toggleSort('${col === 'especialidad' ? 'especialidad_id' : col === 'cde' ? 'estado_cde' : col === 'inicio' ? 'fecha_inicio_programado' : col === 'fin' ? 'fecha_fin' : col === 'cierre' ? 'fecha_cierre' : col === 'responsable' ? 'responsable_id' : col === 'codigo' ? 'codigo_contenedor' : col}')">
                                            <div class="pr-2 capitalize">${title} ${getSortIcon(col)}</div>${resizer(col)}
                                        </th>`;
                            }).join('')}
                            
                            ${visiblePropDefs.map(pd => `<th data-col="prop_${pd.id}" style="${colStyle('prop_'+pd.id)}" class="${thClass} cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-700" onclick="window.toggleSort('prop_${pd.id}')"><div class="pr-2">${escapeHtml(pd.nombre)} ${getSortIcon(`prop_${pd.id}`)}</div>${resizer('prop_'+pd.id)}</th>`).join('')}
                            
                            <th data-col="acciones" style="width:100px !important;min-width:100px !important;max-width:100px !important;"
                                class="p-3 text-center sticky right-0 z-30 bg-slate-50 dark:bg-slate-800 border-l border-slate-200 dark:border-slate-700 shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.15)]">
                                Acciones
                            </th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100 dark:divide-slate-700">
                        ${tasks.length === 0 ? '<tr><td colspan="15" class="text-center text-slate-400 py-8">No hay actividades con estos filtros. Quita alguno o usa Limpiar filtros para ver todas.</td></tr>' : ''}
                        ${tasks.map(t => {
                            const crit = getCriticidad(t); 
                            return `
                            <tr class="hover:bg-slate-50 dark:hover:bg-slate-700/50 transition group cursor-pointer ${seleccionMasiva.has(t.id) ? 'bg-sky-50/60 dark:bg-sky-900/20' : ''}" ondblclick="window.editTask(${t.id})">
                                ${masivo ? `<td style="width:32px;min-width:32px;max-width:32px;left:0px;" class="p-2 text-center sticky z-10 bg-white dark:bg-slate-800 group-hover:bg-slate-50 dark:group-hover:bg-slate-700/50 border-r border-slate-100 dark:border-slate-700" onclick="event.stopPropagation()" ondblclick="event.stopPropagation()"><input type="checkbox" ${seleccionMasiva.has(t.id) ? 'checked' : ''} onchange="window.toggleSeleccionMasiva(${t.id}, this.checked)" class="w-3.5 h-3.5 rounded text-sky-600 cursor-pointer"></td>` : ''}
                                ${tableState.colOrder.map(col => {
                                    if (!tableState.visibleCols[col]) return '';
                                    
                                    // Clases sticky para Código y Actividad
                                    let stickyClass = '';
                                    let stickyStyle = '';
                                    if (col === 'codigo') {
                                        stickyClass = 'sticky left-0 z-10 bg-white dark:bg-slate-800 group-hover:bg-slate-50 dark:group-hover:bg-slate-700/50';
                                        stickyStyle = `left: ${offSel}px;`;
                                    } else if (col === 'actividad') {
                                        stickyClass = 'sticky z-10 bg-white dark:bg-slate-800 group-hover:bg-slate-50 dark:group-hover:bg-slate-700/50';
                                        stickyStyle = `left: ${offSel + 100}px;`;
                                    }
                                    
                                    let contenido = '';
                                    switch(col) {
                                        case 'codigo': contenido = `<td data-col="codigo" class="p-3 font-mono text-[10px] text-slate-400 truncate ${stickyClass}" style="${colStyle('codigo')} ${stickyStyle}"><span class="inline-flex items-center gap-1">${t.codigo_contenedor || '–'}${badgeMatriz(t)}</span></td>`; break;
                                        case 'actividad': contenido = `<td data-col="actividad" class="p-3 truncate ${stickyClass}" style="${colStyle('actividad')} ${stickyStyle}" title="${escapeHtml(t.actividad)}"><div class="font-medium text-slate-900 dark:text-slate-100 text-[12px] flex items-center gap-1.5"><span class="truncate">${escapeHtml(t.actividad)}</span>${badgeReprogramada(t.id)}</div>${t.nota ? `<div class="text-[10px] text-slate-400 italic mt-0.5 line-clamp-1">${escapeHtml(t.nota)}</div>` : ''}</td>`; break;
                                        case 'especialidad': contenido = `<td data-col="especialidad" class="p-3 text-slate-500 dark:text-slate-400 text-[11px] truncate" style="${colStyle('especialidad')}">${escapeHtml(nombreEspecialidad(t.especialidad_id))}</td>`; break;
                                        case 'grupo': contenido = `<td data-col="grupo" class="p-3 text-slate-500 dark:text-slate-400 text-[11px] truncate" style="${colStyle('grupo')}">${escapeHtml(t.grupo || '-')}</td>`; break;
                                        case 'responsable': contenido = `<td data-col="responsable" class="p-3 text-slate-600 dark:text-slate-300 text-[11px] truncate" style="${colStyle('responsable')}">${escapeHtml(nombreResponsable(t, state.perfilesTodosCache))}</td>`; break;
                                        case 'recursos': contenido = `<td data-col="recursos" class="p-3 truncate" style="${colStyle('recursos')}"><div class="flex -space-x-2">${getRecursosDeTarea(t.id).map(p => `<div class="w-6 h-6 rounded-full ${colorAvatar(p.id)} text-white text-[9px] font-bold flex items-center justify-center ring-2 ring-white dark:ring-slate-800" title="${escapeHtml(nombreFormateado(p))}">${getIniciales(nombreFormateado(p)).toUpperCase()}</div>`).join('') || '<span class="text-slate-300 text-[10px] italic">-</span>'}</div></td>`; break;
                                        case 'planos': contenido = `<td data-col="planos" class="p-3 truncate" style="${colStyle('planos')}"><div class="flex flex-wrap gap-1">${(state.actividadPlanosCache||[]).filter(ap => ap.pendiente_id === t.id).map(ap => { const plano = (state.planosCache||[]).find(p => p.id === ap.plano_id); return plano ? `<span class="px-1.5 py-0.5 bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-200 rounded text-[10px] font-medium" title="${escapeHtml(plano.titulo)}">${escapeHtml(plano.codigo.split('-').pop())}</span>` : ''; }).join('') || '<span class="text-slate-300 text-[10px]">-</span>'}</div></td>`; break;
                                        case 'importancia': contenido = `<td data-col="importancia" class="p-3 text-slate-600 dark:text-slate-300 text-[11px] truncate" style="${colStyle('importancia')}">${t.importancia || 'Medio'}</td>`; break;
                                        case 'urgencia': contenido = `<td data-col="urgencia" class="p-3 text-slate-600 dark:text-slate-300 text-[11px] truncate" style="${colStyle('urgencia')}">${t.urgencia || 'Medio'}</td>`; break;
                                        case 'criticidad': contenido = `<td data-col="criticidad" class="p-3 font-semibold ${critColor(crit)} truncate" style="${colStyle('criticidad')}">${crit}</td>`; break;
                                        case 'estado': contenido = `<td data-col="estado" class="p-3 truncate" style="${colStyle('estado')}"><div class="flex items-center gap-1.5"><span class="w-2 h-2 rounded-full ${estadoColors[t.estado] || 'bg-slate-400'}"></span><span class="text-slate-700 dark:text-slate-300 text-[11px]">${escapeHtml(t.estado)}</span></div></td>`; break;
                                        case 'inicio': contenido = `<td data-col="inicio" class="p-3 text-slate-500 dark:text-slate-400 text-[11px] truncate" style="${colStyle('inicio')}">${t.fecha_inicio_programado ? fmtDate(t.fecha_inicio_programado) : '–'}</td>`; break;
                                        case 'fin': contenido = `<td data-col="fin" class="p-3 text-slate-500 dark:text-slate-400 text-[11px] truncate" style="${colStyle('fin')}">${t.fecha_fin ? fmtDate(t.fecha_fin) : '–'}</td>`; break;
                                        case 'cierre': contenido = `<td data-col="cierre" class="p-3 text-slate-500 dark:text-slate-400 text-[11px] truncate" style="${colStyle('cierre')}">${t.fecha_cierre ? fmtDate(t.fecha_cierre) : '–'}</td>`; break;
                                        case 'cde': contenido = `<td data-col="cde" class="p-3 truncate" style="${colStyle('cde')}">${cdeBadge(t.estado_cde, t.codigo_aptitud)}</td>`; break;
                                    }
                                    return contenido;
                                }).join('')}
                                ${visiblePropDefs.map(pd => {
                                    const pv = state.propValsCache.find(v => v.pendiente_id === t.id && v.propiedad_id === pd.id);
                                    let displayVal = '-';
                                    if (pv) {
                                        if (pd.tipo === 'numero') displayVal = pv.valor_numero ?? '-';
                                        else if (pd.tipo === 'fecha') displayVal = pv.valor_fecha ? fmtDate(pv.valor_fecha) : '-';
                                        else if (pd.tipo === 'booleano') displayVal = pv.valor_booleano ? '<i class="fa-solid fa-check text-teal-600"></i>' : '<i class="fa-solid fa-xmark text-slate-300"></i>';
                                        else displayVal = pv.valor_texto || '-';
                                    }
                                    return `<td data-col="prop_${pd.id}" class="p-3 text-slate-600 dark:text-slate-400 text-[11px] truncate" style="${colStyle('prop_'+pd.id)}">${displayVal}</td>`;
                                }).join('')}
                                <td data-col="acciones" style="width:100px !important;min-width:100px !important;max-width:100px !important;"
                                    class="p-3 text-center whitespace-nowrap sticky right-0 z-10 bg-white dark:bg-slate-800 group-hover:bg-slate-50 dark:group-hover:bg-slate-700/50 border-l border-slate-200 dark:border-slate-700 shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.15)]">
                                    <div class="flex items-center justify-center gap-0.5">
                                        ${canEdit(t) ? `<button onclick="event.stopPropagation(); window.editTask(${t.id})" class="p-1.5 text-sky-600 hover:bg-sky-50 dark:hover:bg-sky-900/30 rounded transition" title="Editar"><i class="fa-solid fa-pen text-[11px]"></i></button>` : ''}
                                        ${state.isVisitante ? `<button onclick="event.stopPropagation(); window.editTask(${t.id})" class="p-1.5 text-sky-600 hover:bg-sky-50 dark:hover:bg-sky-900/30 rounded transition" title="Ver ficha"><i class="fa-solid fa-eye text-[11px]"></i></button>` : ''}
                                        ${(state.isAdmin || state.isCoordinador || state.isSupervisor) ? `<button onclick="event.stopPropagation(); window.duplicateTask(${t.id})" class="p-1.5 text-indigo-600 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded transition" title="Duplicar"><i class="fa-solid fa-copy text-[11px]"></i></button>` : ''}
                                        ${canTransition() ? `<button onclick="event.stopPropagation(); window.openModalCDE(${t.id})" class="p-1.5 text-teal-600 hover:bg-teal-50 dark:hover:bg-teal-900/30 rounded transition" title="Transición CDE"><i class="fa-solid fa-arrows-rotate text-[11px]"></i></button>` : ''}
                                        ${canDelete() ? `<button onclick="event.stopPropagation(); window.deleteTask(${t.id})" class="p-1.5 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 rounded transition" title="Eliminar"><i class="fa-solid fa-trash text-[11px]"></i></button>` : ''}
                                    </div>
                                </td>
                            </tr>
                        `}).join('')}
                    </tbody>
                </table>
            </div>
        </div>
    `;

    document.getElementById('tbl-search').addEventListener('input', (e) => { 
        tableState.filters.search = e.target.value; 
        clearTimeout(window.tblSearchTimeout);
        window.tblSearchTimeout = setTimeout(() => {
            window.renderView(); 
            const newInput = document.getElementById('tbl-search');
            if (newInput) { newInput.focus(); const val = newInput.value; newInput.value = ''; newInput.value = val; }
        }, 400); 
    });
}

window.toggleSort = toggleSort; 
window.toggleCol = toggleCol; 
window.toggleProp = toggleProp; 
window.toggleColMenu = toggleColMenu;
window.duplicateTask = duplicateTask;
window.initResize = initResize;
window.toggleSoloAsignadosAMi = function() {
    tableState.filters.soloAsignadosAMi = !tableState.filters.soloAsignadosAMi;
    window.renderView();
};

window.toggleFilterDrawer = function() {
    if (!document.getElementById('table-filter-drawer')) {
        const gruposOpts = [...new Set(state.tasksCache.map(t => t.grupo).filter(Boolean))].sort();
        const respOpts = state.perfilesCache
            .filter(esResponsableValido)
            .map(p => ({ id: p.id, name: nombreFormateado(p) }))
            .sort((a, b) => a.name.localeCompare(b.name));
        const recursosOpts = state.perfilesCache.filter(p => (p.cargo || '').toLowerCase().includes('modelador') || p.rol === 'operador');
        const estadosOpts = ['No iniciado', 'En proceso', 'En espera', 'Cerrado'];
        const drawerHtml = `
            <div id="table-filter-drawer-overlay" class="fixed inset-0 bg-slate-900/40 backdrop-blur-sm hidden z-40" onclick="window.toggleFilterDrawer()"></div>
            <div id="table-filter-drawer" class="fixed top-0 right-0 h-full w-80 bg-white dark:bg-slate-800 shadow-2xl transform translate-x-full transition-transform duration-300 ease-in-out z-50 overflow-y-auto">
                <div class="p-4 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center bg-slate-50 dark:bg-slate-900">
                    <h3 class="font-bold text-sm text-slate-800 dark:text-white">Filtros de actividades</h3>
                    <button onclick="window.toggleFilterDrawer()" class="text-slate-400 hover:text-slate-700 dark:hover:text-white"><i class="fa-solid fa-xmark text-lg"></i></button>
                </div>
                <div class="p-4 space-y-4 text-xs">
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Grupo</label>
                        <select class="inp" onchange="window.applyTableFilter('grupo', this.value)">
                            <option value="">Todos</option>
                            <option value="${SIN_GRUPO}" ${tableState.filters.grupo === SIN_GRUPO ? 'selected' : ''}>— SIN GRUPO —</option>
                            ${[...new Set([...state.gruposCache.map(g => g.nombre), ...gruposOpts])].sort().map(g => `<option value="${escapeHtml(g)}" ${tableState.filters.grupo === g ? 'selected' : ''}>${escapeHtml(g)}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Origen</label>
                        <select class="inp" onchange="window.applyTableFilter('origen', this.value)">
                            <option value="">Todas</option>
                            <option value="matriz" ${tableState.filters.origen === 'matriz' ? 'selected' : ''}>Solo de la matriz de restricciones (MR)</option>
                            <option value="app" ${tableState.filters.origen === 'app' ? 'selected' : ''}>Solo creadas en la app</option>
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Responsable</label>
                        <select class="inp" onchange="window.applyTableFilter('responsable', this.value)">
                            <option value="">Todos</option>
                            ${respOpts.map(r => `<option value="${r.id}" ${tableState.filters.responsable === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Recursos</label>
                        <select class="inp" onchange="window.applyTableFilter('recursos', this.value)">
                            <option value="">Todos</option>
                            ${recursosOpts.map(p => `<option value="${p.id}" ${tableState.filters.recursos === p.id ? 'selected' : ''}>${escapeHtml(nombreFormateado(p))}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-2">Ocultar estados</label>
                        <div class="space-y-1.5 bg-slate-50 dark:bg-slate-900 p-2 rounded-lg border border-slate-200 dark:border-slate-700">
                            ${estadosOpts.map(e => `
                                <label class="flex items-center gap-2 cursor-pointer">
                                    <input type="checkbox" class="rounded text-red-600" ${tableState.filters.estadosOcultos.includes(e) ? 'checked' : ''} onchange="window.toggleTableEstadoOculto('${e}', this.checked)">
                                    <span class="text-slate-700 dark:text-slate-300">${e}</span>
                                </label>
                            `).join('')}
                        </div>
                    </div>
                    <div class="border-t border-slate-200 dark:border-slate-700 pt-4">
                        <h4 class="font-bold text-slate-700 dark:text-slate-300 mb-2">Fecha inicio prog.</h4>
                        <div class="grid grid-cols-2 gap-2">
                            <input type="date" class="inp" value="${tableState.filters.iniDesde || ''}" onchange="window.applyTableFilter('iniDesde', this.value)">
                            <input type="date" class="inp" value="${tableState.filters.iniHasta || ''}" onchange="window.applyTableFilter('iniHasta', this.value)">
                        </div>
                    </div>
                    <div class="border-t border-slate-200 dark:border-slate-700 pt-4">
                        <h4 class="font-bold text-slate-700 dark:text-slate-300 mb-2">Fecha fin prog.</h4>
                        <div class="grid grid-cols-2 gap-2">
                            <input type="date" class="inp" value="${tableState.filters.finDesde || ''}" onchange="window.applyTableFilter('finDesde', this.value)">
                            <input type="date" class="inp" value="${tableState.filters.finHasta || ''}" onchange="window.applyTableFilter('finHasta', this.value)">
                        </div>
                    </div>
                    <div class="border-t border-slate-200 dark:border-slate-700 pt-4">
                        <h4 class="font-bold text-slate-700 dark:text-slate-300 mb-2">Fecha de cierre real</h4>
                        <div class="grid grid-cols-2 gap-2">
                            <input type="date" class="inp" value="${tableState.filters.cierreDesde || ''}" onchange="window.applyTableFilter('cierreDesde', this.value)">
                            <input type="date" class="inp" value="${tableState.filters.cierreHasta || ''}" onchange="window.applyTableFilter('cierreHasta', this.value)">
                        </div>
                    </div>
                    <div class="border-t border-slate-200 dark:border-slate-700 pt-4 space-y-2">
                        <h4 class="font-bold text-slate-700 dark:text-slate-300 mb-2">Semáforo</h4>
                        <label class="flex items-center gap-2 cursor-pointer"><input type="checkbox" class="rounded text-sky-600" ${tableState.filters.soloVencidas ? 'checked' : ''} onchange="window.applyTableFilter('soloVencidas', this.checked)"> Solo vencidas</label>
                        <label class="flex items-center gap-2 cursor-pointer"><input type="checkbox" class="rounded text-sky-600" ${tableState.filters.soloPorVencer ? 'checked' : ''} onchange="window.applyTableFilter('soloPorVencer', this.checked)"> Solo por vencer (≤ 7 días)</label>
                        <label class="flex items-center gap-2 cursor-pointer"><input type="checkbox" class="rounded text-sky-600" ${tableState.filters.soloSinFecha ? 'checked' : ''} onchange="window.applyTableFilter('soloSinFecha', this.checked)"> Solo sin fecha</label>
                    </div>
                    <div class="border-t border-slate-200 dark:border-slate-700 pt-4">
                        <button onclick="window.clearTableFilters()" class="w-full px-3 py-2 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700"><i class="fa-solid fa-eraser mr-1"></i> Limpiar filtros</button>
                    </div>
                </div>
            </div>
        `;
        document.body.insertAdjacentHTML('beforeend', drawerHtml);
    }

    const drawer = document.getElementById('table-filter-drawer');
    const overlay = document.getElementById('table-filter-drawer-overlay');
    const isOpen = !drawer.classList.contains('translate-x-full');
    if (isOpen) {
        drawer.classList.add('translate-x-full');
        overlay.classList.add('hidden');
    } else {
        drawer.classList.remove('translate-x-full');
        overlay.classList.remove('hidden');
    }
};

window.applyTableFilter = function(key, value) {
    tableState.filters[key] = value;
    window.renderView();
};

window.toggleTableEstadoOculto = function(estado, checked) {
    if (checked) {
        if (!tableState.filters.estadosOcultos.includes(estado)) tableState.filters.estadosOcultos.push(estado);
    } else {
        tableState.filters.estadosOcultos = tableState.filters.estadosOcultos.filter(e => e !== estado);
    }
    window.renderView();
};

window.clearTableFilters = function() {
    tableState.filters = {
        search: '', grupo: '', responsable: '', recursos: '',
        estadosOcultos: [],
        iniDesde: '', iniHasta: '', finDesde: '', finHasta: '',
        cierreDesde: '', cierreHasta: '',
        soloVencidas: false, soloPorVencer: false, soloSinFecha: false,
        soloAsignadosAMi: true,
        origen: ''
    };
    
    // ▼ Añadir esta línea ▼
    const drawer = document.getElementById('table-filter-drawer');
    if (drawer) drawer.remove();
    const overlay = document.getElementById('table-filter-drawer-overlay');
    if (overlay) overlay.remove();
    // ▲ Añadir esta línea ▲

    window.renderView();
};

function esResponsableValido(p) {
    if (!p) return false;
    const cargo = (p.cargo || '').toLowerCase();
    return cargo.includes('supervisor') || cargo.includes('coordinador') || cargo.includes('bim manager');
}

// --- FUNCIONES DE LOS MODALES ---

export function openModal() {
    if (!state.isAdmin && !state.isCoordinador && !state.isSupervisor) return;
    document.getElementById('modal-title').innerText = "Nueva actividad"; mostrarInfoMatriz(null);
    document.getElementById('historial-estados-container')?.classList.add('hidden');
    
            ['task-id','task-actividad','task-fecha-inicio','task-fecha-fin','task-fecha-cierre','task-nota'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    
    const impEl = document.getElementById('task-importancia'); if (impEl) impEl.value = 'Medio';
    const urgEl = document.getElementById('task-urgencia'); if (urgEl) urgEl.value = 'Medio'; 
    const estEl = document.getElementById('task-estado'); if (estEl) estEl.value = 'No iniciado';
    const subSel = document.getElementById('task-subcontrata'); if (subSel) subSel.value = '';
    
    const grSel = document.getElementById('task-grupo'); 
    if (grSel) grSel.innerHTML = '<option value="">— Sin grupo —</option>' + state.gruposCache.filter(g=>g.activo).map(g => `<option value="${escapeHtml(g.nombre)}">${escapeHtml(g.nombre)}</option>`).join('');
    llenarEspecialidades(null);
    
    const rsSel = document.getElementById('task-responsable'); 
    if (rsSel) {
        const { carga } = calcularCargaModeladores();
        const responsables = state.perfilesCache
            .filter(esResponsableValido)
            .sort((a, b) => nombreFormateado(a).localeCompare(nombreFormateado(b)));
        rsSel.innerHTML = '<option value="">— Sin asignar —</option>' + responsables.map(p => {
            const info = carga[p.id];
            const sem = info ? `${SEMAFORO[info.color].emoji} ` : '';
            const extra = info ? ` — ${textoCargaCorto(info)}` : '';
            return `<option value="${p.id}">${sem}${escapeHtml(nombreFormateado(p))}${p.cargo ? ' · ' + escapeHtml(p.cargo) : ''}${extra}</option>`;
        }).join('');
    }
    
    const subSelect = document.getElementById('task-subcontrata');
    if (subSelect) {
        subSelect.innerHTML = '<option value="">— Sin subcontrata —</option>' + (state.subcontratasCache || []).map(s => `<option value="${escapeHtml(s.nombre)}">${escapeHtml(s.nombre)}</option>`).join('');
    }
    
    renderCustomProps(null);
    renderRecursosChips(null);
    renderPlanosChips(null);
    inicializarBuscadorRecursos();
    inicializarBuscadorPlanos();

    const causasContainer = document.getElementById('causas-container');
    if (causasContainer) causasContainer.classList.add('hidden');
    causasSeleccionadas.clear();
    llenarSelectMotivo(document.getElementById('task-motivo-espera'), null);

    aplicarBloqueoModelador();

    document.getElementById('modal-task').classList.remove('hidden');
    document.getElementById('modal-task').classList.add('flex');
    marcarAperturaModalTask();
}

export function editTask(id) {
    const t = state.tasksCache.find(x => x.id === id);
    // Visitante: abre la ficha completa en solo lectura (sin Guardar)
    if (!t || (!canEdit(t) && !state.isVisitante)) return;
    
    document.getElementById('modal-title').innerText = "Editar Actividad"; mostrarInfoMatriz(t);
    document.getElementById('task-id').value = t.id;
    document.getElementById('task-actividad').value = t.actividad || '';
    
    const impEl = document.getElementById('task-importancia'); if (impEl) impEl.value = t.importancia || 'Medio';
    const urgEl = document.getElementById('task-urgencia'); if (urgEl) urgEl.value = t.urgencia || 'Medio';
    const iniEl = document.getElementById('task-fecha-inicio'); if (iniEl) iniEl.value = t.fecha_inicio_programado || '';

    document.getElementById('task-estado').value = t.estado || 'No iniciado';
    const estadoSel = document.getElementById('task-estado');
    if (estadoSel) {
        // Modeladores también cierran (solo donde están asignados: sql/017_modeladores_cierran.sql)
        estadoSel.innerHTML = '<option>No iniciado</option><option>En proceso</option><option>En espera</option><option>Cerrado</option>';
        estadoSel.value = t.estado || 'No iniciado';
    }
    llenarSelectMotivo(document.getElementById('task-motivo-espera'), t.estado === ESTADO_ESPERA ? t.motivo_espera_id : null)
        .then(() => window.actualizarMotivoEsperaUI?.());
    document.getElementById('task-fecha-fin').value = t.fecha_fin || '';
    document.getElementById('task-fecha-cierre').value = t.fecha_cierre || '';
    document.getElementById('task-nota').value = t.nota || '';
    
    const grSel = document.getElementById('task-grupo'); 
    if (grSel) { 
        grSel.innerHTML = '<option value="">— Sin grupo —</option>' + state.gruposCache.filter(g=>g.activo).map(g => `<option value="${escapeHtml(g.nombre)}">${escapeHtml(g.nombre)}</option>`).join(''); 
        grSel.value = t.grupo || ''; 
    }
    llenarEspecialidades(t.especialidad_id);
    
    const rsSel = document.getElementById('task-responsable'); 
    if (rsSel) {
        const { carga } = calcularCargaModeladores();
        const responsables = state.perfilesCache
            .filter(esResponsableValido)
            .sort((a, b) => nombreFormateado(a).localeCompare(nombreFormateado(b)));
        rsSel.innerHTML = '<option value="">— Sin asignar —</option>' + responsables.map(p => {
            const info = carga[p.id];
            const sem = info ? `${SEMAFORO[info.color].emoji} ` : '';
            const extra = info ? ` — ${textoCargaCorto(info)}` : '';
            return `<option value="${p.id}">${sem}${escapeHtml(nombreFormateado(p))}${p.cargo ? ' · ' + escapeHtml(p.cargo) : ''}${extra}</option>`;
        }).join('');
        rsSel.value = t.responsable_id || '';
    }
    
    const subSel = document.getElementById('task-subcontrata');
    if (subSel) {
        subSel.innerHTML = '<option value="">— Sin subcontrata —</option>' + (state.subcontratasCache || []).map(s => `<option value="${escapeHtml(s.nombre)}">${escapeHtml(s.nombre)}</option>`).join('');
        subSel.value = t.subcontrata || '';
    }
    
    renderCustomProps(t.id);
    renderRecursosChips(t.id);
    renderPlanosChips(t.id);
    inicializarBuscadorRecursos();
    inicializarBuscadorPlanos();

    const estaRetrasada = t.fecha_cierre && t.fecha_fin && t.fecha_cierre > t.fecha_fin;
    const causasContainer = document.getElementById('causas-container');
    if (causasContainer) causasContainer.classList.toggle('hidden', !estaRetrasada);

    if (estaRetrasada) {
        renderCausasChips(t.id);
    } else {
        causasSeleccionadas.clear();
        actualizarCausasUI();
    }

    inicializarBuscadorCausas();

    aplicarBloqueoModelador();
    prepararHistorialEstados(t.id);
    if (state.isVisitante) aplicarSoloLectura();

    document.getElementById('modal-task').classList.remove('hidden');
    document.getElementById('modal-task').classList.add('flex');
    marcarAperturaModalTask();
}

export function duplicateTask(id) {
    const t = state.tasksCache.find(x => x.id === id);
    if (!t) return;
    if (!state.isAdmin && !state.isCoordinador && !state.isSupervisor) {
        toast('Solo admin, coordinador o supervisor pueden duplicar actividades.');
        return;
    }

    document.getElementById('modal-title').innerText = "Duplicar Actividad"; mostrarInfoMatriz(null);
    document.getElementById('task-id').value = '';
    document.getElementById('task-actividad').value = `${t.actividad} (copia)`;

    const impEl = document.getElementById('task-importancia');
    if (impEl) impEl.value = t.importancia || 'Medio';
    const urgEl = document.getElementById('task-urgencia');
    if (urgEl) urgEl.value = t.urgencia || 'Medio';
    const iniEl = document.getElementById('task-fecha-inicio');
    if (iniEl) iniEl.value = t.fecha_inicio_programado || '';

    document.getElementById('task-estado').value = 'No iniciado';
    document.getElementById('task-fecha-fin').value = t.fecha_fin || '';
    document.getElementById('task-fecha-cierre').value = '';
    document.getElementById('task-nota').value = t.nota || '';

    const grSel = document.getElementById('task-grupo');
    if (grSel) {
        grSel.innerHTML = '<option value="">— Sin grupo —</option>' + state.gruposCache.filter(g => g.activo).map(g => `<option value="${escapeHtml(g.nombre)}">${escapeHtml(g.nombre)}</option>`).join('');
        grSel.value = t.grupo || '';
    }
    llenarEspecialidades(t.especialidad_id);

    const rsSel = document.getElementById('task-responsable');
    if (rsSel) {
        const { carga } = calcularCargaModeladores();
        const responsables = state.perfilesCache
            .filter(esResponsableValido)
            .sort((a, b) => nombreFormateado(a).localeCompare(nombreFormateado(b)));
        rsSel.innerHTML = '<option value="">— Sin asignar —</option>' + responsables.map(p => {
            const info = carga[p.id];
            const sem = info ? `${SEMAFORO[info.color].emoji} ` : '';
            const extra = info ? ` — ${textoCargaCorto(info)}` : '';
            return `<option value="${p.id}">${sem}${escapeHtml(nombreFormateado(p))}${p.cargo ? ' · ' + escapeHtml(p.cargo) : ''}${extra}</option>`;
        }).join('');
        rsSel.value = t.responsable_id || '';
    }

    const subSel = document.getElementById('task-subcontrata');
    if (subSel) {
        subSel.innerHTML = '<option value="">— Sin subcontrata —</option>' + (state.subcontratasCache || []).map(s => `<option value="${escapeHtml(s.nombre)}">${escapeHtml(s.nombre)}</option>`).join('');
        subSel.value = t.subcontrata || '';
    }

    renderCustomProps(null);

    recursosSeleccionados.clear();
    (state.actividadRecursosCache || []).filter(r => r.pendiente_id === t.id).forEach(r => recursosSeleccionados.add(r.usuario_id));
    actualizarChipsUI();

    planosSeleccionados.clear();
    (state.actividadPlanosCache || []).filter(ap => Number(ap.pendiente_id) === Number(t.id)).forEach(ap => planosSeleccionados.add(Number(ap.plano_id)));
    actualizarPlanosUI();

    causasSeleccionadas.clear();
    actualizarCausasUI();

    inicializarBuscadorRecursos();
    inicializarBuscadorPlanos();
    inicializarBuscadorCausas();

    const causasContainer = document.getElementById('causas-container');
    if (causasContainer) causasContainer.classList.add('hidden');
    llenarSelectMotivo(document.getElementById('task-motivo-espera'), null);

    aplicarBloqueoModelador();

    document.getElementById('modal-task').classList.remove('hidden');
    document.getElementById('modal-task').classList.add('flex');
    marcarAperturaModalTask();
}

function nombreEspecialidad(id) {
    if (!id) return '-';
    const e = (state.especialidadesTodasCache || []).find(x => String(x.id) === String(id));
    return e ? e.nombre : '-';
}

/** Llena el selector de especialidad (obligatoria). Incluye la actual aunque esté desactivada. */
function llenarEspecialidades(valor) {
    const sel = document.getElementById('task-especialidad');
    if (!sel) return;
    const activas = state.especialidadesCache || [];
    const actual = valor ? (state.especialidadesTodasCache || []).find(e => String(e.id) === String(valor)) : null;
    const lista = actual && !activas.some(e => e.id === actual.id) ? [...activas, actual] : activas;
    sel.innerHTML = '<option value="">— Elige especialidad —</option>' +
        lista.map(e => `<option value="${e.id}">${escapeHtml(e.nombre)}${e.activo === false ? ' (inactiva)' : ''}</option>`).join('');
    sel.value = valor ? String(valor) : '';
}

function aplicarBloqueoModelador() {
    const soloModelador = state.isModelador && !state.isAdmin && !state.isCoordinador && !state.isSupervisor;

    const camposBloqueados = [
        'task-actividad', 'task-grupo', 'task-especialidad', 'task-responsable',
        'task-importancia', 'task-urgencia',
        'task-fecha-inicio', 'task-fecha-fin'
    ];
    camposBloqueados.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.disabled = soloModelador;
        el.classList.toggle('opacity-60', soloModelador);
        el.classList.toggle('cursor-not-allowed', soloModelador);
    });

            // Inicio programado bloqueado en actividades ya iniciadas (admin/coordinador pueden corregirlo con causa)
    const iniProg = document.getElementById('task-fecha-inicio');
    const idActual = document.getElementById('task-id')?.value;
    if (iniProg) iniProg.title = '';
    if (iniProg && idActual) {
        const previa = state.tasksCache.find(t => String(t.id) === String(idActual));
        const iniciada = previa && ['En proceso', 'En espera', 'Cerrado'].includes(previa.estado);
        if (iniciada && !state.isAdmin) {
            iniProg.disabled = true;
            iniProg.classList.add('opacity-60', 'cursor-not-allowed');
            iniProg.title = 'La actividad ya inició: el inicio programado no se modifica.';
        }
    }

    const recursosSearch = document.getElementById('recursos-search');
    if (recursosSearch) {
        recursosSearch.disabled = soloModelador;
        recursosSearch.classList.toggle('opacity-60', soloModelador);
    }
    document.querySelectorAll('#recursos-chips button').forEach(b => {
        b.style.display = soloModelador ? 'none' : '';
    });

    document.querySelectorAll('.custom-prop-input').forEach(el => {
        el.disabled = soloModelador;
        el.classList.toggle('opacity-60', soloModelador);
    });

    ['task-nota', 'task-estado', 'task-motivo-espera'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = false;
    });
    // Modeladores: estado y motivo de espera solo en actividades donde están asignados
    const previaEstado = idActual ? state.tasksCache.find(t => String(t.id) === String(idActual)) : null;
    if (previaEstado && !puedeCambiarEstado(previaEstado)) {
        ['task-estado', 'task-motivo-espera'].forEach(id => {
            const el = document.getElementById(id);
            if (el) { el.disabled = true; el.title = 'Solo puedes cambiar el estado de las actividades en las que estás asignado.'; }
        });
    }
    // Poner fecha de cierre cierra la actividad: los modeladores cierran, reabren
    // y corrigen el cierre solo donde están asignados (sql/017_modeladores_cierran.sql)
    const fcEl = document.getElementById('task-fecha-cierre');
    if (fcEl) {
        const sinPermisoCierre = !!previaEstado && !puedeCambiarEstado(previaEstado);
        fcEl.disabled = sinPermisoCierre;
        fcEl.classList.toggle('opacity-60', sinPermisoCierre);
        fcEl.title = sinPermisoCierre ? 'Solo puedes cerrar las actividades en las que estás asignado.' : '';
    }

    configurarCierreModal();

    const subSel = document.getElementById('task-subcontrata');
    if (subSel) subSel.disabled = soloModelador;

    const planosSearch = document.getElementById('planos-search');
    if (planosSearch) planosSearch.disabled = false;
    document.querySelectorAll('#planos-chips button').forEach(b => {
        b.style.display = '';
    });

    const causasSearch = document.getElementById('causas-search');
    if (causasSearch) causasSearch.disabled = false;
    document.querySelectorAll('#causas-chips button').forEach(b => {
        b.style.display = '';
    });
}

function renderCustomProps(pendienteId) {
    const container = document.getElementById('custom-props-container');
    const inputs = document.getElementById('custom-props-inputs');
    
    const otrosProps = state.propDefsCache.filter(pd => pd.tipo !== 'planos');
    
    if (otrosProps.length === 0) {
        container.classList.add('hidden');
        return;
    }

    container.classList.remove('hidden');

    inputs.innerHTML = otrosProps.map(pd => {
        let valor = '';
        if (pendienteId) {
            const pv = state.propValsCache.find(v => v.pendiente_id === pendienteId && v.propiedad_id === pd.id);
            if (pv) valor = pd.tipo === 'numero' ? (pv.valor_numero !== null ? pv.valor_numero : '') : pd.tipo === 'fecha' ? (pv.valor_fecha || '') : pd.tipo === 'booleano' ? pv.valor_booleano : (pv.valor_texto || '');
        }
        let inputHtml = '';
        if (pd.tipo === 'texto') inputHtml = `<input type="text" class="inp custom-prop-input" data-pid="${pd.id}" data-type="texto" value="${escapeHtml(valor)}">`;
        else if (pd.tipo === 'numero') inputHtml = `<input type="number" step="any" class="inp custom-prop-input" data-pid="${pd.id}" data-type="numero" value="${valor}">`;
        else if (pd.tipo === 'fecha') inputHtml = `<input type="date" class="inp custom-prop-input" data-pid="${pd.id}" data-type="fecha" value="${valor}">`;
        else if (pd.tipo === 'booleano') inputHtml = `<input type="checkbox" class="custom-prop-input w-4 h-4 mt-1" data-pid="${pd.id}" data-type="booleano" ${valor ? 'checked' : ''}>`;
        else if (pd.tipo === 'seleccion') {
            const opts = (pd.opciones || []).map(o => `<option value="${escapeHtml(o)}" ${valor === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
            inputHtml = `<select class="inp custom-prop-input" data-pid="${pd.id}" data-type="seleccion"><option value="">— Seleccionar —</option>${opts}</select>`;
        }
        return `<div class="mb-2"><label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">${escapeHtml(pd.nombre)}</label>${inputHtml}</div>`;
    }).join('');
}

// --- CIERRE AUTOMÁTICO EN EL MODAL (misma regla que resolverCierre / trigger SQL) ---
// --- HISTORIAL DE ESTADOS Y CIERRES (solo administradores: sql/017_modeladores_cierran.sql) ---
const fmtHistorial = new Intl.DateTimeFormat('es-PE', {
    timeZone: TZ_PROYECTO, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
});

// El historial aparece plegado al abrir el formulario; se consulta solo al desplegarlo.
function prepararHistorialEstados(pendienteId) {
    const cont = document.getElementById('historial-estados-container');
    if (!cont) return;
    if (!pendienteId || !esAdminManpower(state)) { cont.classList.add('hidden'); return; }
    cont.classList.remove('hidden');
    plegarHistorialEstados(true);
    const lista = document.getElementById('historial-estados-lista');
    if (lista) { lista.innerHTML = ''; lista.dataset.cargado = ''; }
}

function plegarHistorialEstados(plegar) {
    document.getElementById('historial-estados-cuerpo')?.classList.toggle('hidden', plegar);
    const icono = document.getElementById('historial-estados-icono');
    if (icono) icono.className = `fa-solid ${plegar ? 'fa-chevron-right' : 'fa-chevron-down'} text-[10px] w-3`;
    const accion = document.getElementById('historial-estados-accion');
    if (accion) accion.textContent = plegar ? '(ver)' : '(ocultar)';
}

window.toggleHistorialEstados = function() {
    const cuerpo = document.getElementById('historial-estados-cuerpo');
    if (!cuerpo) return;
    const abrir = cuerpo.classList.contains('hidden');
    plegarHistorialEstados(!abrir);
    const lista = document.getElementById('historial-estados-lista');
    const id = document.getElementById('task-id')?.value;
    if (abrir && lista && lista.dataset.cargado !== String(id)) {
        lista.dataset.cargado = String(id);
        renderHistorialEstados(id ? parseInt(id) : null);
    }
};

async function renderHistorialEstados(pendienteId) {
    const cont = document.getElementById('historial-estados-container');
    const lista = document.getElementById('historial-estados-lista');
    if (!cont || !lista) return;
    if (!pendienteId || !esAdminManpower(state)) { cont.classList.add('hidden'); return; }
    lista.innerHTML = '<p class="text-[10px] text-slate-400 italic">Cargando historial…</p>';

    const { data, error } = await supabaseClient
        .from('pendientes_estado_historial')
        .select('estado_anterior, estado_nuevo, motivo_espera_id, fecha_cierre_anterior, fecha_cierre_nueva, cambiado_por, cambiado_en')
        .eq('pendiente_id', pendienteId)
        .order('cambiado_en', { ascending: false })
        .limit(100);
    // Si ya se abrió otra actividad, no pisar su historial
    if (String(document.getElementById('task-id')?.value) !== String(pendienteId)) return;
    if (error) {
        const msg = /fecha_cierre_(anterior|nueva)/.test(error.message || '')
            ? 'Falta ejecutar sql/017_modeladores_cierran.sql en Supabase.'
            : error.message;
        lista.innerHTML = `<p class="text-[10px] text-rose-600">No se pudo leer el historial: ${escapeHtml(msg)}</p>`;
        return;
    }
    if (!data || data.length === 0) {
        lista.innerHTML = '<p class="text-[10px] text-slate-400 italic">Sin cambios registrados.</p>';
        return;
    }
    const quien = (uid) => {
        if (!uid) return 'Sistema / SQL';
        const p = (state.perfilesTodosCache || []).find(x => x.id === uid);
        return p ? (nombreFormateado(p) || p.email) : 'Usuario desconocido';
    };
    const fecha = (d) => d ? fmtDate(d) : '—';
    lista.innerHTML = data.map(h => {
        const cambios = [];
        if (h.estado_anterior !== h.estado_nuevo) {
            cambios.push(h.estado_anterior
                ? `${escapeHtml(h.estado_anterior)} → <b>${escapeHtml(h.estado_nuevo || '—')}</b>`
                : `Creada como <b>${escapeHtml(h.estado_nuevo || '—')}</b>`);
        }
        if ((h.fecha_cierre_anterior || null) !== (h.fecha_cierre_nueva || null)) {
            cambios.push(`Cierre: ${fecha(h.fecha_cierre_anterior)} → <b>${fecha(h.fecha_cierre_nueva)}</b>`);
        }
        if (h.estado_nuevo === ESTADO_ESPERA && h.motivo_espera_id) {
            cambios.push(`Motivo: ${escapeHtml(nombreCausaPorId(h.motivo_espera_id))}`);
        }
        if (cambios.length === 0) cambios.push(escapeHtml(h.estado_nuevo || '—'));
        return `<div class="py-1 border-b border-slate-100 dark:border-slate-700 last:border-0">
            <div class="text-slate-700 dark:text-slate-200">${cambios.join(' · ')}</div>
            <div class="text-[10px] text-slate-500">${escapeHtml(fmtHistorial.format(new Date(h.cambiado_en)))} · ${escapeHtml(quien(h.cambiado_por))}</div>
        </div>`;
    }).join('');
}

function configurarCierreModal() {
    const estadoSel = document.getElementById('task-estado');
    const fc = document.getElementById('task-fecha-cierre');
    const ini = document.getElementById('task-fecha-inicio');
    const fin = document.getElementById('task-fecha-fin');
    if (!estadoSel || !fc) return;

    const idActual = document.getElementById('task-id')?.value;
    const previa = idActual ? state.tasksCache.find(t => String(t.id) === String(idActual)) : null;

    fc.max = hoyLima();
    fc.min = ini?.value || '';
    // Estado al que se vuelve si se borra la fecha de cierre
    estadoSel.dataset.previo = estadoSel.value !== 'Cerrado'
        ? estadoSel.value
        : (previa?.estado_antes_cierre && previa.estado_antes_cierre !== 'Cerrado' ? previa.estado_antes_cierre : ESTADO_REAPERTURA_DEFAULT);

    const asegurarOpcionCerrado = () => {
        if (![...estadoSel.options].some(o => o.value === 'Cerrado')) estadoSel.insertAdjacentHTML('beforeend', '<option>Cerrado</option>');
    };
    const actualizarCausas = () => {
        const tarde = fc.value && fin?.value && fc.value > fin.value;
        document.getElementById('causas-container')?.classList.toggle('hidden', !tarde);
        // Si estuvo en espera, se propone el motivo de la espera como causa (se puede cambiar)
        if (tarde && previa && causasSeleccionadas.size === 0) {
            const sugerida = ultimaCausaEspera(previa.id);
            if (sugerida) {
                causasSeleccionadas.add(sugerida);
                toast(`Se propuso la causa "${nombreCausaPorId(sugerida)}" (motivo de la espera). Puedes cambiarla.`);
            }
        }
        if (tarde) actualizarCausasUI();
    };
    const actualizarMotivoEspera = () => {
        const enEspera = estadoSel.value === ESTADO_ESPERA;
        document.getElementById('motivo-espera-container')?.classList.toggle('hidden', !enEspera);
    };
    window.actualizarMotivoEsperaUI = actualizarMotivoEspera;
    actualizarMotivoEspera();

    fc.onchange = () => {
        if (fc.value) {
            const err = validarFechaCierre({ fechaCierre: fc.value, fechaInicio: ini?.value || previa?.fecha_inicio_programado });
            if (err) { toast(err); fc.value = ''; }
        }
        if (fc.value && estadoSel.value !== 'Cerrado') {
            estadoSel.dataset.previo = estadoSel.value;
            asegurarOpcionCerrado();
            estadoSel.value = 'Cerrado';
        } else if (!fc.value && estadoSel.value === 'Cerrado') {
            estadoSel.value = estadoSel.dataset.previo || ESTADO_REAPERTURA_DEFAULT;
        }
        actualizarCausas();
        actualizarMotivoEspera();
    };
    estadoSel.onchange = () => {
        if (estadoSel.value === 'Cerrado') {
            if (!fc.value) fc.value = hoyLima();
        } else {
            estadoSel.dataset.previo = estadoSel.value;
            fc.value = '';
        }
        actualizarCausas();
        actualizarMotivoEspera();
    };
    if (ini) ini.onchange = () => { fc.min = ini.value || ''; };
    if (fin) fin.onchange = actualizarCausas;
}

export function closeModal() { 
    document.getElementById('modal-task').classList.add('hidden'); 
    document.getElementById('modal-task').classList.remove('flex'); 
    window.dispatchEvent(new CustomEvent('modal-actividad-cerrada'));   // panel de Notas (js/notas.js)
}

// Visitante: todo el formulario deshabilitado, sin Guardar; solo se puede cerrar.
function aplicarSoloLectura() {
    const modal = document.getElementById('modal-task');
    modal.classList.add('modo-lectura');
    document.getElementById('modal-title').innerText = 'Ver actividad (solo lectura)';
    modal.querySelectorAll('form input, form select, form textarea, form button').forEach(el => {
        if (el.id === 'btn-cancel-task') return;
        el.disabled = true;
    });
    document.getElementById('btn-save-task')?.classList.add('hidden');
    const cancelar = document.getElementById('btn-cancel-task');
    if (cancelar) cancelar.innerText = 'Cerrar';
}

export async function saveTask(e) {
    e.preventDefault();
    if (state.isVisitante) { toast('Tu usuario es visitante (solo lectura).'); return; }
    
    const btn = document.getElementById('btn-save-task');
    if (btn && btn.disabled) return; // Evitar doble ejecución

    // Deshabilitar botón para evitar duplicados
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1"></i> Guardando...';
    }

    const id = document.getElementById('task-id').value;
    const respId = document.getElementById('task-responsable').value || null;
    const respPerfil = respId ? state.perfilesTodosCache.find(p => p.id === respId) : null;
    
    const fechaFinProgramada = document.getElementById('task-fecha-fin').value;
    const previaTarea = id ? state.tasksCache.find(t => String(t.id) === String(id)) : null;

    // Cierre automático: con fecha -> Cerrado; Cerrado sin fecha -> hoy (Lima); sin fecha -> estado anterior
    const { estado, fechaCierre } = resolverCierre({
        estado: document.getElementById('task-estado').value,
        fechaCierre: document.getElementById('task-fecha-cierre').value,
        previa: previaTarea
    });
    // Años fuera de rango (p. ej. 0206 en vez de 2026) inflan la latencia y el PPC
    for (const [idCampo, etiqueta] of [['task-fecha-inicio', 'Inicio Prog.'], ['task-fecha-fin', 'Fin Prog.'], ['task-fecha-cierre', 'Fecha de cierre']]) {
        const el = document.getElementById(idCampo);
        if (el && el.value && !fechaEnRango(el.value)) {
            toast(msgFechaFueraRango(etiqueta, el.value));
            el.focus();
            if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
            return;
        }
    }

    const errFechaCierre = validarFechaCierre({
        fechaCierre,
        fechaInicio: document.getElementById('task-fecha-inicio')?.value || previaTarea?.fecha_inicio_programado || null
    });
    if (errFechaCierre) {
        toast(errFechaCierre);
        document.getElementById('task-fecha-cierre').focus();
        if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
        return;
    }

    const esCierreTardio = fechaCierre && fechaFinProgramada && fechaCierre > fechaFinProgramada;
    if (esCierreTardio && causasSeleccionadas.size === 0) {
        toast('El cierre es posterior al Fin Prog. Debes registrar al menos 1 causa de incumplimiento.');
        const causasContainer = document.getElementById('causas-container');
        if (causasContainer) {
            causasContainer.classList.remove('hidden');
            causasContainer.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        const causasSearch = document.getElementById('causas-search');
        if (causasSearch) setTimeout(() => causasSearch.focus(), 300);
        if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
        return;
    }

    const soloModelador = state.isModelador && !state.isAdmin && !state.isCoordinador && !state.isSupervisor;

    const motivoEspera = document.getElementById('task-motivo-espera')?.value || '';
    if (estado === ESTADO_ESPERA && !motivoEspera) {
        toast('Elige el motivo de espera.');
        document.getElementById('motivo-espera-container')?.classList.remove('hidden');
        document.getElementById('task-motivo-espera')?.focus();
        if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
        return;
    }
    const motivoEsperaId = estado === ESTADO_ESPERA ? parseInt(motivoEspera) : null;

    const especialidadId = document.getElementById('task-especialidad')?.value || '';
    if (!(soloModelador && id) && !especialidadId) {
        toast('Elige la especialidad de la actividad.');
        document.getElementById('task-especialidad')?.focus();
        if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
        return;
    }

        let payload;
    if (soloModelador && id) {
        payload = {
            estado: estado,
            fecha_cierre: estado === 'Cerrado' ? (fechaCierre || null) : null,
            motivo_espera_id: motivoEsperaId,
            nota: document.getElementById('task-nota').value
        };
    } else {
        payload = {
            actividad: document.getElementById('task-actividad').value,
            grupo: document.getElementById('task-grupo').value || null,
            especialidad_id: especialidadId ? parseInt(especialidadId) : null,
            responsable: respPerfil ? (respPerfil.cargo || respPerfil.email) : null,
            responsable_id: respId,
            importancia: document.getElementById('task-importancia').value,
            urgencia: document.getElementById('task-urgencia').value,
            estado: estado,
            fecha_inicio_programado: document.getElementById('task-fecha-inicio').value || null,
            fecha_fin: fechaFinProgramada || null,
            fecha_cierre: estado === 'Cerrado' ? (fechaCierre || null) : null,
            motivo_espera_id: motivoEsperaId,
            nota: document.getElementById('task-nota').value,
            subcontrata: document.getElementById('task-subcontrata')?.value || null
        };
    }
    let taskId = id;

    // --- Detección de reprogramación (solo al editar, con roles que pueden mover fechas) ---
    let reprog = null, motivo = null;
    if (id && !soloModelador) {
        reprog = detectarReprogramacion(state.tasksCache.find(t => String(t.id) === String(id)), payload);
        if (reprog) {
            motivo = await pedirMotivoReprogramacion(reprog, { permitirPlanificacion: !!state.isAdmin });
            if (!motivo) {
                toast('Reprogramación cancelada: no se guardaron los cambios.');
                if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
                return;
            }
        }
    }

    

    const { data: validacion, error: errVal } = await supabaseClient.rpc('validar_guardado_tarea', {
        p_id: id ? parseInt(id) : null,
        p_payload: payload,
        p_causas_ids: Array.from(causasSeleccionadas)
    });
    if (errVal) {
        toast('Error validación: ' + errVal.message);
        if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
        return;
    }
    if (!validacion?.ok) {
        toast(validacion.error);
        if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
        return;
    }
    if (id) {
        const { error } = await supabaseClient.from('pendientes_bim').update(payload).eq('id', id);
        if (error) { 
            toast(mensajeError(error)); 
            if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
            return; 
        }
        if (reprog && motivo?.planificacion) {
            const errPlan = await fijarLineaBasePlanificacion(id);
            if (errPlan) toast('La actividad se guardó, pero no se actualizó la fecha original: ' + errPlan.message);
        } else if (reprog) {
            const errRep = await registrarReprogramacion(id, reprog, motivo);
            if (errRep) toast('La actividad se guardó, pero no se registró la reprogramación: ' + errRep.message);
        }
    } else {
        payload.estado_cde = 'WIP'; payload.codigo_aptitud = 'S0'; payload.user_id = state.currentUser.id;
        const { data, error } = await supabaseClient.from('pendientes_bim').insert([payload]).select();
        if (error) { 
            toast(mensajeError(error)); 
            if (btn) { btn.disabled = false; btn.innerHTML = 'Guardar'; }
            return; 
        }
        taskId = data[0].id;
    }

    const propInputs = document.querySelectorAll('.custom-prop-input');
    for (const input of propInputs) {
        const pid = parseInt(input.dataset.pid); const type = input.dataset.type;
        let val = input.type === 'checkbox' ? input.checked : input.value;
        if (val === '' || val === false) val = null;
        const existente = state.propValsCache.find(v => v.pendiente_id === parseInt(taskId) && v.propiedad_id === pid);
        const propPayload = { pendiente_id: parseInt(taskId), propiedad_id: pid, valor_texto: null, valor_numero: null, valor_fecha: null, valor_booleano: null };
        if (val !== null) {
            if (type === 'texto' || type === 'seleccion') propPayload.valor_texto = val;
            else if (type === 'numero') propPayload.valor_numero = parseFloat(val);
            else if (type === 'fecha') propPayload.valor_fecha = val;
            else if (type === 'booleano') propPayload.valor_booleano = val;
        }
        if (existente) await supabaseClient.from('propiedades_valores').update(propPayload).eq('id', existente.id);
        else if (val !== null) await supabaseClient.from('propiedades_valores').insert([propPayload]);
    }

    // Recursos: solo admin, coordinador y supervisor (sql/014_recursos_actividad.sql)
    if (!soloModelador) {
        await supabaseClient.from('actividad_recursos').delete().eq('pendiente_id', parseInt(taskId));
        if (recursosSeleccionados.size > 0) {
            const recursosData = Array.from(recursosSeleccionados).map(uid => ({ pendiente_id: parseInt(taskId), usuario_id: uid }));
            const { error: errRecursos } = await supabaseClient.from('actividad_recursos').insert(recursosData);
            if (errRecursos) toast('No se pudieron guardar los recursos: ' + errRecursos.message);
        }
    }

    await supabaseClient.from('actividad_planos').delete().eq('pendiente_id', parseInt(taskId));
    if (planosSeleccionados.size > 0) {
        const planosData = Array.from(planosSeleccionados).map(pid => ({ pendiente_id: parseInt(taskId), plano_id: pid }));
        const { error: errPlanos } = await supabaseClient.from('actividad_planos').insert(planosData);
        if (errPlanos) { toast('Error al guardar planos: ' + errPlanos.message); }
    }

    await supabaseClient.from('tarea_causas').delete().eq('pendiente_id', parseInt(taskId));
    if (causasSeleccionadas.size > 0) {
        const causasData = Array.from(causasSeleccionadas).map(cid => ({ pendiente_id: parseInt(taskId), causa_id: cid }));
        const { error: errCausas } = await supabaseClient.from('tarea_causas').insert(causasData);
        if (errCausas) { toast('Error al guardar causas: ' + errCausas.message); }
    }

    // Panel de Notas: marca como hechas las notas usadas en esta actividad (js/notas.js)
    window.dispatchEvent(new CustomEvent('actividad-guardada', { detail: { id: parseInt(taskId), nueva: !id } }));

    closeModal(); 
    
    // Restaurar botón antes de cerrar para la próxima vez
    if (btn) { 
        btn.disabled = false; 
        btn.innerHTML = 'Guardar'; 
    }
    
    await fetchAll(); 
    window.renderView(); 
    toast('Guardado');
}

let draggedCol = null;

window.handleDragStart = function(e, col) {
    draggedCol = col;
    e.dataTransfer.effectAllowed = 'move';
};

window.handleDragOver = function(e) {
    e.preventDefault(); // Necesario para permitir el drop
    e.dataTransfer.dropEffect = 'move';
};

window.handleDrop = function(e, targetCol) {
    e.preventDefault();
    if (!draggedCol || draggedCol === targetCol) return;
    // No permitir mover las columnas sticky
    if (draggedCol === 'codigo' || draggedCol === 'actividad') return;
    if (targetCol === 'codigo' || targetCol === 'actividad') return;

    const oldIndex = tableState.colOrder.indexOf(draggedCol);
    const newIndex = tableState.colOrder.indexOf(targetCol);

    if (oldIndex !== -1 && newIndex !== -1) {
        // Reinsertar en la nueva posición
        tableState.colOrder.splice(oldIndex, 1);
        tableState.colOrder.splice(newIndex, 0, draggedCol);
        
        guardarOrdenColumnas();
        window.renderView();
    }
    draggedCol = null;
};

// Eliminar = SIEMPRE archivar (borrado lógico). Las HH registradas se conservan.
export async function deleteTask(id) {
    if (!canDelete()) return;
    const t = state.tasksCache.find(x => x.id === id);
    const nombre = t ? t.actividad : 'esta actividad';
    
    const confirmado = await confirmDelete({
        title: 'Eliminar actividad',
        message: `Vas a eliminar la actividad "${nombre}". Dejará de verse en todas las vistas, pero se archiva: sus horas de Manpower (siguen sumando), planos y causas se conservan, y deja de contar en el PPC de todas las semanas, también las ya cerradas. Solo un administrador puede restaurarla.`
    });
    if (!confirmado) return;
    
    const { error } = await supabaseClient.rpc('archivar_actividad', { p_id: id });
    if (error) { toast(mensajeError(error)); return; }
    await fetchAll(); window.renderView(); toast('Actividad eliminada (archivada)');
}

export async function restaurarTask(id) {
    if (!canRestore()) return;
    const { error } = await supabaseClient.rpc('restaurar_actividad', { p_id: id });
    if (error) { toast(mensajeError(error)); return; }
    await fetchAll(); window.renderView(); toast('Actividad restaurada');
}

export function openModalCDE(id) {
    if (!canTransition()) return;
    state.cdeTargetId = id; document.getElementById('cde-current').innerText = `Contenedor #${id}`; document.getElementById('cde-estado').value = 'Shared'; document.getElementById('cde-aptitud').value = 'S1'; document.getElementById('cde-comentario').value = '';
    document.getElementById('modal-cde').classList.remove('hidden'); document.getElementById('modal-cde').classList.add('flex');
}
export function closeModalCDE() { document.getElementById('modal-cde').classList.add('hidden'); document.getElementById('modal-cde').classList.remove('flex'); state.cdeTargetId = null; }
export async function confirmarTransicion() {
    if (!state.cdeTargetId) return;
    const estado = document.getElementById('cde-estado').value; const aptitud = document.getElementById('cde-aptitud').value || null; const comentario = document.getElementById('cde-comentario').value || null;
    const { data, error } = await supabaseClient.rpc('transicionar_cde', { p_pendiente_id: state.cdeTargetId, p_estado_nuevo: estado, p_aptitud_nueva: aptitud, p_comentario: comentario });
    if (error) { toast('Error RPC: ' + error.message); return; }
    if (!data?.ok) { toast('Rechazado: ' + (data?.error || 'desconocida')); return; }
    closeModalCDE(); await fetchAll(); window.renderView(); toast('Transición aplicada');
}
