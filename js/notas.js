// =====================================================================
// NOTAS PERSONALES · botón flotante "Notas" (sql/033_notas_personales.sql)
// - Visible en todas las pestañas para todos los roles menos el visitante.
// - Cada usuario ve solo sus notas (RLS: user_id = auth.uid()).
// - Nota tipo check: pendientes arriba, hechas abajo (plegadas).
// - Desde una nota:
//     · Crear actividad (admin, coordinador y supervisor): abre "Nueva actividad"
//       con el nombre = texto de la nota; al guardar, la nota queda hecha
//       "(creó actividad #ID)".
//     · Llevar a actividad: buscador con No cerradas / Cerradas (solo las que el
//       usuario puede editar, sin archivadas). Se agrega "- texto" en una línea
//       nueva al final de Nota / restricción; en las de la matriz (MR) va antes
//       de "Matriz de restricciones:" para que la reimportación no la borre.
//       La nota queda hecha "(llevada a actividad #ID)".
//     · Con la ventana de edición abierta: "Llevar a esta actividad" escribe en
//       el campo Nota / restricción del formulario; la nota se marca hecha al
//       pulsar Guardar (si se cancela, sigue pendiente).
// - Las notas se conservan siempre; solo se borran si el usuario las elimina.
// =====================================================================
import { supabaseClient, state } from './db.js';
import { escapeHtml, toast, confirmDelete } from './utils.js';
import { canEdit } from './tabla.js';
import { MARCA_MATRIZ, esDeMatriz, badgeMatriz, consultaMatriz, coincideConsultaMatriz, coincideNumeroMatriz } from './matriz-restricciones.js';

const MAX_TEXTO = 2000;
const MAX_FILAS_GRUPO = 150;

const ns = {
    activo: false,
    notas: [],
    cargadas: false,
    abierto: false,
    verHechas: false,
    editando: null,          // id de la nota en edición
    borrando: null,          // id de la nota con "¿Eliminar?" pendiente
    llevar: null,            // { notaId, q, elegida }
    pendientes: []           // [{ notaId, tipo: 'creada' | 'llevada', taskId }] esperando Guardar del formulario
};

// ---------------------------------------------------------------------
// Texto de la Nota / restricción con la nota agregada al final, tras un guion.
// En actividades de la matriz: antes de la marca (lo de después se reemplaza al reimportar).
// ---------------------------------------------------------------------
export function agregarLineaNota(notaActual, texto) {
    const linea = `- ${String(texto || '').trim()}`;
    const nota = String(notaActual || '');
    const i = nota.indexOf(MARCA_MATRIZ);
    if (i >= 0) {
        const manual = nota.slice(0, i).trimEnd();
        const seccion = nota.slice(i);
        return `${manual ? manual + '\n' : ''}${linea}\n\n${seccion}`;
    }
    const base = nota.trimEnd();
    return base ? `${base}\n${linea}` : linea;
}

const puedeCrear = () => !!(state.isAdmin || state.isCoordinador || state.isSupervisor);
const sinTildes = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const tareaPorId = (id) => (state.tasksCache || []).find(t => String(t.id) === String(id));

function modalAbierto() {
    const m = document.getElementById('modal-task');
    return !!m && !m.classList.contains('hidden');
}
// Actividad abierta en la ventana de edición (no "Nueva" ni solo lectura)
function actividadEnFormulario() {
    if (!modalAbierto()) return null;
    const m = document.getElementById('modal-task');
    if (m.classList.contains('modo-lectura')) return null;
    const id = document.getElementById('task-id')?.value;
    if (!id) return null;
    const t = tareaPorId(id);
    return t && canEdit(t) ? t : null;
}

// ---------------------------------------------------------------------
// Datos
// ---------------------------------------------------------------------
async function cargarNotas() {
    const { data, error } = await supabaseClient
        .from('notas_personales')
        .select('*')
        .order('created_at', { ascending: false });
    if (error) {
        console.error('notas_personales:', error);
        ns.error = /notas_personales/.test(error.message || '') || error.code === '42P01' || error.code === 'PGRST205'
            ? 'Falta ejecutar el script sql/033_notas_personales.sql en Supabase.'
            : 'No se pudieron cargar las notas: ' + error.message;
        return;
    }
    ns.error = null;
    ns.notas = data || [];
    ns.cargadas = true;
}

async function agregarNota(texto) {
    const limpio = String(texto || '').trim();
    if (!limpio) return false;
    if (limpio.length > MAX_TEXTO) { toast(`La nota puede tener hasta ${MAX_TEXTO} caracteres.`); return false; }
    const { data, error } = await supabaseClient.from('notas_personales')
        .insert([{ texto: limpio, user_id: state.currentUser.id }]).select().single();
    if (error) { toast('No se pudo guardar la nota: ' + error.message); return false; }
    ns.notas.unshift(data);
    return true;
}

async function actualizarNota(id, cambios) {
    const { data, error } = await supabaseClient.from('notas_personales')
        .update(cambios).eq('id', id).select().single();
    if (error) { toast('No se pudo actualizar la nota: ' + error.message); return null; }
    const i = ns.notas.findIndex(n => n.id === id);
    if (i >= 0) ns.notas[i] = data;
    return data;
}

async function eliminarNota(id) {
    const { error } = await supabaseClient.from('notas_personales').delete().eq('id', id);
    if (error) { toast('No se pudo eliminar la nota: ' + error.message); return false; }
    ns.notas = ns.notas.filter(n => n.id !== id);
    ns.pendientes = ns.pendientes.filter(p => p.notaId !== id);
    return true;
}

const marcarUsada = (notaId, tipo, actividadId) =>
    actualizarNota(notaId, { hecha: true, actividad_id: parseInt(actividadId), vinculo: tipo });

// ---------------------------------------------------------------------
// Interfaz
// ---------------------------------------------------------------------
function montar() {
    if (document.getElementById('notas-fab')) return;
    const fab = document.createElement('button');
    fab.id = 'notas-fab';
    fab.type = 'button';
    fab.title = 'Mis notas (Alt+N)';
    fab.className = 'fixed bottom-5 right-5 z-[45] flex items-center gap-2 pl-3.5 pr-4 py-2.5 rounded-full shadow-lg bg-sky-600 hover:bg-sky-700 text-white text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-sky-500';
    fab.innerHTML = `<i class="fa-solid fa-note-sticky"></i><span>Notas</span><span id="notas-fab-n" class="hidden min-w-[1.25rem] h-5 px-1 rounded-full bg-white text-sky-700 text-[11px] font-bold leading-5 text-center tabular-nums"></span>`;
    fab.onclick = () => window.toggleNotas();
    document.body.appendChild(fab);

    const panel = document.createElement('div');
    panel.id = 'notas-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Mis notas');
    panel.className = 'hidden fixed bottom-20 right-5 z-[45] flex-col bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl text-xs';
    panel.style.width = 'min(380px, calc(100vw - 2.5rem))';
    panel.style.maxHeight = 'calc(100vh - 7rem)';
    document.body.appendChild(panel);
}

function actualizarContador() {
    const el = document.getElementById('notas-fab-n');
    if (!el) return;
    const n = ns.notas.filter(x => !x.hecha).length;
    el.textContent = n > 99 ? '99+' : String(n);
    el.classList.toggle('hidden', n === 0);
}

function textoVinculo(n) {
    if (!n.actividad_id) return '';
    const etiqueta = n.vinculo === 'creada' ? 'creó actividad' : 'llevada a actividad';
    const existe = !!tareaPorId(n.actividad_id);
    const enlace = existe
        ? `<button type="button" onclick="window.notasAbrirActividad(${n.actividad_id})" class="text-sky-600 dark:text-sky-400 hover:underline font-semibold">#${n.actividad_id}</button>`
        : `<span class="font-semibold">#${n.actividad_id}</span>`;
    return `<span class="text-slate-500 dark:text-slate-400">(${etiqueta} ${enlace})</span>`;
}

function filaNota(n, enForm) {
    const id = n.id;
    if (ns.editando === id) {
        return `
        <li class="p-2 rounded-lg bg-slate-50 dark:bg-slate-700/40 space-y-1.5">
            <textarea id="notas-edit-${id}" rows="3" maxlength="${MAX_TEXTO}" class="inp w-full text-xs" onkeydown="window.notasTeclaEditar(event, ${id})">${escapeHtml(n.texto)}</textarea>
            <div class="flex justify-end gap-1.5">
                <button type="button" onclick="window.notasCancelarEdicion()" class="px-2 py-1 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700">Cancelar</button>
                <button type="button" onclick="window.notasGuardarEdicion(${id})" class="px-2 py-1 bg-sky-600 hover:bg-sky-700 text-white font-semibold rounded">Guardar</button>
            </div>
        </li>`;
    }
    const esperando = ns.pendientes.some(p => p.notaId === id);
    const btn = (icono, titulo, accion, extra = '') =>
        `<button type="button" onclick="${accion}" title="${titulo}" aria-label="${titulo}" class="w-6 h-6 rounded flex items-center justify-center text-slate-400 hover:text-sky-600 hover:bg-sky-50 dark:hover:bg-slate-700 ${extra}"><i class="fa-solid ${icono} text-[11px]"></i></button>`;
    const acciones = n.hecha ? '' : [
        enForm ? btn('fa-arrow-right-to-bracket', `Llevar a esta actividad (#${enForm.id})`, `window.notasLlevarAlFormulario(${id})`, '!text-emerald-600') : '',
        puedeCrear() ? btn('fa-square-plus', 'Crear actividad con esta nota', `window.notasCrearActividad(${id})`) : '',
        btn('fa-share-from-square', 'Llevar a una actividad (Nota / restricción)', `window.notasAbrirLlevar(${id})`),
        btn('fa-pen', 'Editar', `window.notasEditar(${id})`)
    ].join('');
    const borrar = ns.borrando === id
        ? `<button type="button" onclick="window.notasEliminar(${id})" class="px-1.5 h-6 rounded bg-red-600 text-white text-[10px] font-semibold">¿Eliminar?</button>`
        : btn('fa-trash', 'Eliminar', `window.notasPedirEliminar(${id})`, 'hover:!text-red-600');
    return `
    <li class="group flex items-start gap-2 p-2 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700/40">
        <input type="checkbox" ${n.hecha ? 'checked' : ''} onchange="window.notasMarcar(${id}, this.checked)" class="mt-0.5 w-4 h-4 accent-sky-600 cursor-pointer shrink-0" aria-label="Marcar como hecha">
        <div class="flex-1 min-w-0">
            <div class="whitespace-pre-wrap break-words text-slate-800 dark:text-slate-100 ${n.hecha ? 'line-through text-slate-400 dark:text-slate-500' : ''}" ondblclick="${n.hecha ? '' : `window.notasEditar(${id})`}">${escapeHtml(n.texto)}</div>
            ${n.hecha && n.actividad_id ? `<div class="mt-0.5">${textoVinculo(n)}</div>` : ''}
            ${esperando ? `<div class="mt-0.5 text-emerald-600 dark:text-emerald-400">Se marcará hecha al guardar la actividad</div>` : ''}
        </div>
        <div class="flex items-center gap-0.5 shrink-0">${acciones}${borrar}</div>
    </li>`;
}

function htmlLista() {
    const enForm = actividadEnFormulario();
    const pend = ns.notas.filter(n => !n.hecha);
    const hechas = ns.notas.filter(n => n.hecha);
    const aviso = enForm ? `
        <div class="mx-3 mt-2 px-2 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
            <i class="fa-solid fa-arrow-right-to-bracket"></i>
            <span class="truncate">Actividad abierta: <b>#${enForm.id}</b> ${escapeHtml(enForm.actividad || '')}</span>
        </div>` : '';
    return `
    <div class="flex items-center justify-between px-3 py-2.5 border-b border-slate-200 dark:border-slate-700">
        <h3 class="font-bold text-sm text-slate-800 dark:text-white flex items-center gap-2"><i class="fa-solid fa-note-sticky text-sky-600"></i> Mis notas</h3>
        <button type="button" onclick="window.toggleNotas(false)" title="Cerrar (Esc)" aria-label="Cerrar" class="w-7 h-7 rounded flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div class="px-3 pt-2.5">
        <textarea id="notas-nueva" rows="2" maxlength="${MAX_TEXTO}" placeholder="Escribe un pendiente y pulsa Enter…" class="inp w-full text-xs" onkeydown="window.notasTeclaNueva(event)"></textarea>
        <div class="flex justify-between items-center mt-1 text-[10px] text-slate-400">
            <span>Enter agrega · Mayús+Enter salto de línea</span>
            <button type="button" onclick="window.notasAgregar()" class="px-2.5 py-1 bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold rounded">Agregar</button>
        </div>
    </div>
    ${aviso}
    <div class="flex-1 overflow-y-auto px-1.5 py-2 min-h-[80px]">
        ${ns.error ? `<p class="px-2 py-3 text-red-600">${escapeHtml(ns.error)}</p>` : ''}
        ${!ns.error && !ns.cargadas ? `<p class="px-2 py-3 text-slate-400"><i class="fa-solid fa-spinner fa-spin mr-1"></i> Cargando…</p>` : ''}
        ${ns.cargadas && !pend.length ? `<p class="px-2 py-3 text-slate-400">No tienes pendientes. Anota aquí lo que surja al revisar las actividades.</p>` : ''}
        <ul class="space-y-0.5">${pend.map(n => filaNota(n, enForm)).join('')}</ul>
        ${hechas.length ? `
        <div class="mt-2 border-t border-slate-100 dark:border-slate-700 pt-1.5">
            <div class="flex items-center justify-between px-2">
                <button type="button" onclick="window.notasToggleHechas()" class="py-1 font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 flex items-center gap-1.5">
                    <i class="fa-solid fa-chevron-${ns.verHechas ? 'down' : 'right'} text-[9px]"></i> Hechas (${hechas.length})
                </button>
                ${ns.verHechas ? `<button type="button" onclick="window.notasEliminarHechas()" class="text-[10px] text-slate-400 hover:text-red-600">Eliminar hechas</button>` : ''}
            </div>
            ${ns.verHechas ? `<ul class="space-y-0.5">${hechas.map(n => filaNota(n, null)).join('')}</ul>` : ''}
        </div>` : ''}
    </div>`;
}

// ---- Selector "Llevar a actividad" ----
function filtrarActividades(q) {
    const lista = (state.tasksCache || []).filter(t => !t.archivada_en && canEdit(t));
    const texto = String(q || '').trim();
    if (!texto) return lista;
    const cm = consultaMatriz(texto);
    if (cm) return lista.filter(t => coincideConsultaMatriz(t, cm));
    const id = texto.replace(/^#/, '');
    const palabras = sinTildes(texto).split(/\s+/).filter(Boolean);
    return lista.filter(t => {
        if (/^\d+$/.test(id) && (String(t.id) === id || coincideNumeroMatriz(t, id))) return true;
        const hay = sinTildes(`${t.actividad || ''} ${t.codigo_contenedor || ''} ${t.grupo || ''}`);
        return palabras.every(p => hay.includes(p));
    });
}

function filaActividad(t) {
    const cerrada = t.estado === 'Cerrado';
    return `
    <li>
        <button type="button" onclick="window.notasElegirActividad(${t.id})" title="${escapeHtml(t.actividad || '')}"
            class="w-full text-left px-2 py-1.5 rounded-lg hover:bg-sky-50 dark:hover:bg-slate-700/60 flex items-center gap-1.5">
            <span class="text-slate-400 tabular-nums shrink-0">#${t.id}</span>
            ${badgeMatriz(t)}
            <span class="truncate flex-1 ${cerrada ? 'text-slate-500 dark:text-slate-400' : 'text-slate-800 dark:text-slate-100'}">${escapeHtml(t.actividad || '(sin nombre)')}</span>
            <span class="shrink-0 text-[10px] text-slate-400">${escapeHtml(t.estado || '')}</span>
        </button>
    </li>`;
}

function htmlGrupoActividades(titulo, lista, color) {
    const visibles = lista.slice(0, MAX_FILAS_GRUPO);
    return `
    <div class="mb-2">
        <div class="px-2 py-1 font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1.5 sticky top-0 bg-white dark:bg-slate-800">
            <span class="w-1 h-3.5 rounded ${color}"></span>${titulo} <span class="text-slate-400 font-normal">(${lista.length})</span>
        </div>
        ${lista.length ? `<ul>${visibles.map(filaActividad).join('')}</ul>` : `<p class="px-2 py-1 text-slate-400">Ninguna.</p>`}
        ${lista.length > visibles.length ? `<p class="px-2 py-1 text-slate-400">y ${lista.length - visibles.length} más: escribe para filtrar.</p>` : ''}
    </div>`;
}

function htmlResultadosLlevar() {
    const lista = filtrarActividades(ns.llevar.q);
    const orden = (a, b) => (b.id - a.id);
    const abiertas = lista.filter(t => t.estado !== 'Cerrado').sort(orden);
    const cerradas = lista.filter(t => t.estado === 'Cerrado').sort(orden);
    return htmlGrupoActividades('No cerradas', abiertas, 'bg-sky-500') + htmlGrupoActividades('Cerradas', cerradas, 'bg-slate-400');
}

function htmlLlevar() {
    const n = ns.notas.find(x => x.id === ns.llevar.notaId);
    if (!n) { ns.llevar = null; return htmlLista(); }
    const t = ns.llevar.elegida ? tareaPorId(ns.llevar.elegida) : null;
    const cabecera = `
    <div class="flex items-center gap-2 px-3 py-2.5 border-b border-slate-200 dark:border-slate-700">
        <button type="button" onclick="window.notasCerrarLlevar()" title="Volver" aria-label="Volver" class="w-7 h-7 rounded flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700"><i class="fa-solid fa-arrow-left"></i></button>
        <h3 class="font-bold text-sm text-slate-800 dark:text-white flex-1">Llevar a actividad</h3>
        <button type="button" onclick="window.toggleNotas(false)" title="Cerrar (Esc)" aria-label="Cerrar" class="w-7 h-7 rounded flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div class="px-3 pt-2 text-slate-600 dark:text-slate-300">
        <div class="px-2 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200/60 dark:border-amber-800/40 whitespace-pre-wrap break-words max-h-20 overflow-y-auto">${escapeHtml(n.texto)}</div>
    </div>`;
    if (t) {
        const resultado = agregarLineaNota(t.nota, n.texto);
        return `${cabecera}
        <div class="flex-1 overflow-y-auto px-3 py-2 space-y-2">
            <div class="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                <span class="text-slate-400">#${t.id}</span>${badgeMatriz(t)}<span class="truncate" title="${escapeHtml(t.actividad || '')}">${escapeHtml(t.actividad || '')}</span>
            </div>
            <div class="text-slate-500 dark:text-slate-400">Así quedará la Nota / restricción:</div>
            <pre class="whitespace-pre-wrap break-words font-sans p-2 rounded-lg bg-slate-50 dark:bg-slate-900/40 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 max-h-60 overflow-y-auto">${escapeHtml(resultado)}</pre>
            ${esDeMatriz(t) ? `<p class="text-[10px] text-slate-400">Es de la matriz de restricciones: la nota va antes de "${escapeHtml(MARCA_MATRIZ)}" para que no se borre al reimportar el Excel.</p>` : ''}
        </div>
        <div class="flex justify-end gap-1.5 px-3 py-2.5 border-t border-slate-200 dark:border-slate-700">
            <button type="button" onclick="window.notasElegirActividad(null)" class="px-2.5 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700">Elegir otra</button>
            <button type="button" id="notas-btn-confirmar" onclick="window.notasConfirmarLlevar()" class="px-2.5 py-1.5 bg-sky-600 hover:bg-sky-700 text-white font-semibold rounded">Agregar a la actividad</button>
        </div>`;
    }
    return `${cabecera}
    <div class="px-3 pt-2">
        <input id="notas-buscar" type="search" autocomplete="off" value="${escapeHtml(ns.llevar.q)}" oninput="window.notasBuscar(this.value)"
            placeholder="Buscar por nombre, #ID o MR-212…" class="inp w-full text-xs">
    </div>
    <div id="notas-resultados" class="flex-1 overflow-y-auto px-1.5 py-2 min-h-[120px]">${htmlResultadosLlevar()}</div>`;
}

function render() {
    actualizarContador();
    const panel = document.getElementById('notas-panel');
    if (!panel || !ns.abierto) return;
    panel.innerHTML = ns.llevar ? htmlLlevar() : htmlLista();
}

// ---------------------------------------------------------------------
// Acciones (llamadas desde el HTML)
// ---------------------------------------------------------------------
window.toggleNotas = async function(abrir) {
    if (!ns.activo) return;
    const panel = document.getElementById('notas-panel');
    if (!panel) return;
    ns.abierto = abrir ?? !ns.abierto;
    panel.classList.toggle('hidden', !ns.abierto);
    panel.classList.toggle('flex', ns.abierto);
    if (!ns.abierto) { ns.llevar = null; ns.editando = null; ns.borrando = null; return; }
    render();
    setTimeout(() => document.getElementById('notas-nueva')?.focus(), 30);
    if (!ns.cargadas) { await cargarNotas(); render(); }
};

window.notasTeclaNueva = function(e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); window.notasAgregar(); }
};
window.notasAgregar = async function() {
    const el = document.getElementById('notas-nueva');
    if (!el || !el.value.trim()) return;
    const ok = await agregarNota(el.value);
    if (!ok) return;
    render();
    const nuevo = document.getElementById('notas-nueva');
    if (nuevo) { nuevo.value = ''; nuevo.focus(); }
};

window.notasMarcar = async function(id, hecha) {
    const cambios = hecha ? { hecha: true } : { hecha: false, actividad_id: null, vinculo: null };
    await actualizarNota(id, cambios);
    ns.pendientes = ns.pendientes.filter(p => p.notaId !== id);
    render();
};

window.notasEditar = function(id) {
    ns.editando = id; ns.borrando = null; render();
    const el = document.getElementById(`notas-edit-${id}`);
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
};
window.notasCancelarEdicion = function() { ns.editando = null; render(); };
window.notasTeclaEditar = function(e, id) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); window.notasGuardarEdicion(id); }
};
window.notasGuardarEdicion = async function(id) {
    const el = document.getElementById(`notas-edit-${id}`);
    const texto = (el?.value || '').trim();
    if (!texto) { toast('La nota no puede quedar vacía. Para quitarla usa Eliminar.'); return; }
    if (await actualizarNota(id, { texto })) { ns.editando = null; render(); }
};

window.notasPedirEliminar = function(id) {
    ns.borrando = id; render();
    clearTimeout(ns._tBorrar);
    ns._tBorrar = setTimeout(() => { if (ns.borrando === id) { ns.borrando = null; render(); } }, 4000);
};
window.notasEliminar = async function(id) {
    ns.borrando = null;
    if (await eliminarNota(id)) toast('Nota eliminada');
    render();
};
window.notasToggleHechas = function() { ns.verHechas = !ns.verHechas; render(); };
window.notasEliminarHechas = async function() {
    const hechas = ns.notas.filter(n => n.hecha);
    if (!hechas.length) return;
    const ok = await confirmDelete({
        title: 'Eliminar notas hechas',
        message: `Se eliminarán ${hechas.length} nota(s) marcadas como hechas. Esto no se puede deshacer.`
    });
    if (!ok) return;
    const { error } = await supabaseClient.from('notas_personales').delete().in('id', hechas.map(n => n.id));
    if (error) { toast('No se pudieron eliminar: ' + error.message); return; }
    ns.notas = ns.notas.filter(n => !n.hecha);
    toast('Notas hechas eliminadas');
    render();
};

window.notasAbrirActividad = function(id) {
    const t = tareaPorId(id);
    if (!t) { toast(`La actividad #${id} ya no está vigente.`); return; }
    if (!canEdit(t)) { toast(`No tienes permiso para editar la actividad #${id}.`); return; }
    window.editTask(t.id);
    render();
};

// ---- Crear actividad ----
window.notasCrearActividad = function(id) {
    const n = ns.notas.find(x => x.id === id);
    if (!n || !puedeCrear()) return;
    if (modalAbierto()) { toast('Primero cierra o guarda la actividad abierta.'); return; }
    window.openModal();
    const campo = document.getElementById('task-actividad');
    if (campo) { campo.value = n.texto; campo.focus(); }
    ns.pendientes = ns.pendientes.filter(p => p.tipo !== 'creada');
    ns.pendientes.push({ notaId: id, tipo: 'creada', taskId: null });
    render();
};

// ---- Llevar a la actividad abierta en el formulario ----
window.notasLlevarAlFormulario = function(id) {
    const n = ns.notas.find(x => x.id === id);
    const t = actividadEnFormulario();
    const campo = document.getElementById('task-nota');
    if (!n || !t || !campo) return;
    if (ns.pendientes.some(p => p.notaId === id)) { toast('Esa nota ya está en el formulario.'); return; }
    campo.value = agregarLineaNota(campo.value, n.texto);
    campo.dispatchEvent(new Event('input', { bubbles: true }));
    campo.scrollIntoView({ behavior: 'smooth', block: 'center' });
    ns.pendientes.push({ notaId: id, tipo: 'llevada', taskId: t.id });
    toast(`Nota agregada al formulario de #${t.id}: pulsa Guardar para confirmarla.`);
    render();
};

// ---- Llevar a cualquier actividad (buscador) ----
window.notasAbrirLlevar = function(id) {
    ns.llevar = { notaId: id, q: '', elegida: null };
    ns.editando = null; ns.borrando = null;
    render();
    setTimeout(() => document.getElementById('notas-buscar')?.focus(), 30);
};
window.notasCerrarLlevar = function() { ns.llevar = null; render(); };
window.notasBuscar = function(q) {
    if (!ns.llevar) return;
    ns.llevar.q = q;
    const box = document.getElementById('notas-resultados');
    if (box) box.innerHTML = htmlResultadosLlevar();
};
window.notasElegirActividad = function(id) {
    if (!ns.llevar) return;
    ns.llevar.elegida = id;
    render();
    if (!id) setTimeout(() => document.getElementById('notas-buscar')?.focus(), 30);
};
window.notasConfirmarLlevar = async function() {
    if (!ns.llevar?.elegida) return;
    const n = ns.notas.find(x => x.id === ns.llevar.notaId);
    const t = tareaPorId(ns.llevar.elegida);
    if (!n || !t) return;
    // Si esa misma actividad está abierta en el formulario, se escribe ahí (no se pisan cambios sin guardar)
    const enForm = actividadEnFormulario();
    if (enForm && enForm.id === t.id) {
        ns.llevar = null;
        window.notasLlevarAlFormulario(n.id);
        return;
    }
    const btn = document.getElementById('notas-btn-confirmar');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Guardando…'; }
    // Se parte de la nota guardada en la base (por si alguien la cambió hace poco)
    const { data: actual, error: errLeer } = await supabaseClient.from('pendientes_bim').select('id, nota').eq('id', t.id).single();
    if (errLeer) { toast('No se pudo leer la actividad: ' + errLeer.message); render(); return; }
    const nuevaNota = agregarLineaNota(actual?.nota, n.texto);
    const { error } = await supabaseClient.from('pendientes_bim').update({ nota: nuevaNota }).eq('id', t.id);
    if (error) { toast('No se pudo agregar la nota a la actividad: ' + error.message); render(); return; }
    t.nota = nuevaNota;
    const todas = (state.tasksTodasCache || []).find(x => x.id === t.id);
    if (todas) todas.nota = nuevaNota;
    await marcarUsada(n.id, 'llevada', t.id);
    ns.llevar = null;
    toast(`Nota agregada a la actividad #${t.id}`);
    render();
};

// ---------------------------------------------------------------------
// Eventos del formulario de actividades (js/tabla.js)
// ---------------------------------------------------------------------
window.addEventListener('actividad-guardada', async (e) => {
    const { id, nueva } = e.detail || {};
    if (!id || !ns.pendientes.length) return;
    const usar = ns.pendientes.filter(p => (p.tipo === 'creada' && nueva) || (p.tipo === 'llevada' && !nueva && String(p.taskId) === String(id)));
    ns.pendientes = ns.pendientes.filter(p => !usar.includes(p));
    for (const p of usar) await marcarUsada(p.notaId, p.tipo, id);
    render();
});
window.addEventListener('modal-actividad-cerrada', () => {
    if (ns.pendientes.length) { ns.pendientes = []; }
    // El aviso "Actividad abierta" cambia al cerrar el formulario
    render();
});
window.addEventListener('modal-actividad-abierta', () => render());

// Esc cierra primero el panel de notas (si el foco está en él o no hay otra ventana abierta)
document.addEventListener('keydown', (e) => {
    if (!ns.activo) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault(); window.toggleNotas(); return;
    }
    if (e.key !== 'Escape' || !ns.abierto || e.isComposing) return;
    const panel = document.getElementById('notas-panel');
    const dentro = panel && panel.contains(document.activeElement);
    if (!dentro && modalAbierto()) return;
    e.preventDefault(); e.stopPropagation();
    if (ns.editando) { ns.editando = null; render(); return; }
    if (ns.llevar) { window.notasCerrarLlevar(); return; }
    window.toggleNotas(false);
    document.getElementById('notas-fab')?.focus();
}, true);

// ---------------------------------------------------------------------
// Inicio (después de iniciar sesión, con el rol ya conocido)
// ---------------------------------------------------------------------
export async function iniciarNotas() {
    if (state.isVisitante || !state.currentUser) return;
    ns.activo = true;
    montar();
    await cargarNotas();
    render();
}
