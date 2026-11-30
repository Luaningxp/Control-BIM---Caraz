import { state } from './db.js';
import { escapeHtml, fmtDate, nombreFormateado, semaforo, getCriticidad, getIniciales, colorAvatar, today, hoyLima, isoLocal, toast } from './utils.js';
import { canEdit } from './tabla.js';
import { tipoDia } from './roster.js';
import { getReprogramaciones } from './reprogramaciones.js';

let ganttState = {
    search: '',
    colorModo: 'estado', // 'estado' | 'recursos' (con / sin recursos asignados)
    searchTerms: [], // fichas "+ O": la actividad aparece si cumple alguna (dentro de cada una, todas las palabras)
    filterGrupo: '',
    filterResp: '',
    filterRecursos: '',
    estadosOcultos: ['Cerrado'],
    iniDesde: '',
    iniHasta: '',
    finDesde: '',
    finHasta: '',
    soloVencidas: false,
    soloPorVencer: false,
    soloSinFecha: false,
    viewMode: 'Day',
    currentGantt: null,
    // Posición del scroll al abrir la edición con doble clic; al volver a
    // dibujar (tras guardar) se restaura en lugar de saltar a HOY.
    scrollGuardado: null
};

// Última lista filtrada y ordenada que se dibujó en pantalla (la usa el PDF)
let ultimasTareasGantt = [];

// Rango de fechas visible en el recuadro del Gantt (para el PDF por defecto)
function rangoVisibleGantt() {
    const g = ganttState.currentGantt;
    const sc = document.querySelector('#gantt-container .gantt-container');
    if (!g || !sc || !g.gantt_start) return null;
    const cw = g.options.column_width, step = g.options.step; // step en horas por columna
    const fechaEn = (x) => {
        const d = new Date(g.gantt_start.getTime() + (x / cw) * step * 3600 * 1000);
        return isoLocal(d);
    };
    const ini = fechaEn(sc.scrollLeft);
    const fin = fechaEn(Math.max(sc.scrollLeft, sc.scrollLeft + sc.clientWidth - 1));
    return { ini, fin };
}

// Retardo de la ficha del clic simple: si llega el doble clic antes, no se muestra
const GANTT_RETARDO_FICHA = 250; // ms
let ganttTimerFicha = null;

// Ocupación por modelador: rango fijo (4 semanas atrás → 12 adelante, desde lunes)
// con ancho fijo por día y scroll horizontal propio.
const OCUP_SEMANAS_ATRAS = 4;
const OCUP_SEMANAS_ADELANTE = 12;
const OCUP_ANCHO_DIA = 34; // px, igual que el Roster
const OCUP_ANCHO_NOMBRE = 200; // px, columna Modelador

let ocupacionState = {
    scrollLeft: null,
    scrollTop: null
};

const COLORES_ESTADO = {
    'No iniciado': '#94a3b8',
    'En proceso': '#0284c7',
    'En espera': '#f59e0b',
    
    'Cerrado': '#0d9488'
};

export function renderGantt(container) {
   const tareasConFechas = state.tasksCache.filter(t => 
    t.fecha_inicio_programado && 
    t.fecha_fin && 
    t.fecha_fin >= t.fecha_inicio_programado
);

        let tareas = tareasConFechas.filter(t => {
        const matchGrupo = !ganttState.filterGrupo || t.grupo === ganttState.filterGrupo;
        const matchResp = !ganttState.filterResp || t.responsable_id === ganttState.filterResp;
        const matchRecursos = !ganttState.filterRecursos || state.actividadRecursosCache.some(r => 
            r.pendiente_id === t.id && r.usuario_id === ganttState.filterRecursos
        );
        const matchEstado = ganttState.estadosOcultos.length === 0 || !ganttState.estadosOcultos.includes(t.estado);
        const matchIniDesde = !ganttState.iniDesde || (t.fecha_inicio_programado && t.fecha_inicio_programado >= ganttState.iniDesde);
        const matchIniHasta = !ganttState.iniHasta || (t.fecha_inicio_programado && t.fecha_inicio_programado <= ganttState.iniHasta);
        const matchFinDesde = !ganttState.finDesde || (t.fecha_fin && t.fecha_fin >= ganttState.finDesde);
        const matchFinHasta = !ganttState.finHasta || (t.fecha_fin && t.fecha_fin <= ganttState.finHasta);
        const matchVencidas = !ganttState.soloVencidas || semaforo(t) === 'Vencida';
        const matchPorVencer = !ganttState.soloPorVencer || semaforo(t) === 'Por vencer';
        const matchSinFecha = !ganttState.soloSinFecha || semaforo(t) === 'Sin fecha';

        // ▼ LÓGICA DE BÚSQUEDA ▼
        // Cada ficha (y lo escrito) es una consulta: dentro, todas las palabras (Y);
        // entre fichas, basta con que se cumpla una (O). Sin tildes ni mayúsculas.
        let matchSearch = true;
        const consultas = consultasBusquedaGantt();
        if (consultas.length) {
            const respPerfil = state.perfilesTodosCache.find(p => p.id === t.responsable_id);
            const recursos = (state.actividadRecursosCache || [])
                .filter(r => r.pendiente_id === t.id)
                .map(r => {
                    const p = state.perfilesTodosCache.find(x => x.id === r.usuario_id);
                    return p ? nombreFormateado(p) : '';
                })
                .join(' | ');
            const esp = (state.especialidadesTodasCache || []).find(x => String(x.id) === String(t.especialidad_id));
            // Texto donde se busca: actividad, código, responsable, recursos, grupo y especialidad
            const texto = normalizarBusqueda([
                t.actividad, t.codigo_contenedor,
                respPerfil ? nombreFormateado(respPerfil) : '',
                recursos, t.grupo, esp ? esp.nombre : ''
            ].filter(Boolean).join(' | '));
            matchSearch = consultas.some(c => cumpleConsultaGantt(c, texto));
        }

        return matchSearch && matchGrupo && matchResp && matchRecursos && matchEstado &&
               matchIniDesde && matchIniHasta && matchFinDesde && matchFinHasta &&
               matchVencidas && matchPorVencer && matchSinFecha;
    });

    const sinFechas = state.tasksCache.length - tareasConFechas.length;
     tareas.sort((a, b) => {
        const fechaA = a.fecha_inicio_programado || '9999-12-31';
        const fechaB = b.fecha_inicio_programado || '9999-12-31';
        return fechaA.localeCompare(fechaB);
    });
    ultimasTareasGantt = tareas; // el PDF exporta exactamente esta lista

    const gruposOpts = [...new Set(state.tasksCache.map(t => t.grupo).filter(Boolean))].sort();
    const respOpts = state.perfilesCache
    .filter(p => {
        const cargo = (p.cargo || '').toLowerCase();
        return cargo.includes('supervisor') || cargo.includes('coordinador') || cargo.includes('bim manager');
    })
    .map(p => ({ id: p.id, name: nombreFormateado(p) }))
    .sort((a, b) => a.name.localeCompare(b.name));
    const recursosOpts = state.perfilesCache.filter(p => 
        (p.cargo || '').toLowerCase().includes('modelador') || p.rol === 'operador'
    );
    const estadosOpts = ['No iniciado', 'En proceso', 'En espera', 'Cerrado'];

    const filtrosActivos = Object.entries(ganttState).filter(([k, v]) => {
        if (['viewMode', 'currentGantt', 'colorModo', 'scrollGuardado'].includes(k)) return false;
        if (Array.isArray(v)) return v.length > 0;
        return v !== '' && v !== false && v !== null;
    }).length;

    const conteoEstado = {};
    tareas.forEach(t => {
        conteoEstado[t.estado] = (conteoEstado[t.estado] || 0) + 1;
    });

    container.innerHTML = `
        <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-3 bg-white p-3 rounded-lg border border-slate-200 shadow-sm mb-4">
            <div class="flex flex-1 items-center gap-2 flex-wrap">
                <div class="relative w-full max-w-xs flex items-center gap-1">
                    <div class="relative flex-1">
                        <i class="fa-solid fa-magnifying-glass absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-xs"></i>
                        <input type="text" id="gantt-search" placeholder="${ganttState.searchTerms.length ? 'O también…' : 'Palabras (Y), &quot;frase&quot;, -excluir'}" value="${escapeHtml(ganttState.search || '')}" 
                               class="w-full border border-slate-300 rounded-lg pl-8 pr-3 py-1.5 text-xs focus:outline-none focus:border-sky-600">
                    </div>
                    <button onclick="window.ganttAgregarTermino()" title="Guardar como ficha y buscar además otra cosa (O). También con Enter. En cada búsqueda deben aparecer todas las palabras; comillas = frase exacta; -palabra = excluir." class="px-2 py-1.5 border border-slate-300 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-50 whitespace-nowrap">+ O</button>
                </div>
                ${ganttState.searchTerms.map((term, i) => `<span class="inline-flex items-center gap-1 bg-sky-50 text-sky-700 border border-sky-200 rounded-full pl-2 pr-1 py-0.5 text-[11px] font-medium">${escapeHtml(term)}<button onclick="window.ganttQuitarTermino(${i})" title="Quitar" class="w-4 h-4 rounded-full hover:bg-sky-100"><i class="fa-solid fa-xmark text-[9px]"></i></button></span>`).join('<span class="text-[10px] text-slate-400 font-semibold">O</span>')}
                <button onclick="window.toggleGanttFilterDrawer()" class="px-3 py-1.5 border border-slate-300 rounded-lg text-xs font-medium text-slate-600 hover:bg-slate-50 flex items-center gap-1.5">
                    <i class="fa-solid fa-filter"></i> Filtros
                    ${filtrosActivos > 0 ? `<span class="bg-sky-600 text-white rounded-full px-1.5 text-[10px]">${filtrosActivos}</span>` : ''}
                </button>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <div class="flex border border-slate-300 rounded-lg overflow-hidden">
                    <button onclick="window.setGanttView('Day')" class="px-2.5 py-1.5 text-xs font-medium ${ganttState.viewMode === 'Day' ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}">Día</button>
                    <button onclick="window.setGanttView('Week')" class="px-2.5 py-1.5 text-xs font-medium ${ganttState.viewMode === 'Week' ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}">Semana</button>
                    <button onclick="window.setGanttView('Month')" class="px-2.5 py-1.5 text-xs font-medium ${ganttState.viewMode === 'Month' ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}">Mes</button>
                </div>
                
<div class="flex items-center border border-slate-300 rounded-lg overflow-hidden" title="Colorear las barras">
                    <span class="px-2 text-[11px] text-slate-500 bg-slate-50 self-stretch flex items-center"><i class="fa-solid fa-palette mr-1"></i>Color</span>
                    <button onclick="window.setGanttColor('estado')" class="px-2.5 py-1.5 text-xs font-medium ${ganttState.colorModo !== 'recursos' ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}">Estado</button>
                    <button onclick="window.setGanttColor('recursos')" class="px-2.5 py-1.5 text-xs font-medium ${ganttState.colorModo === 'recursos' ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}">Recursos</button>
                </div>

                                <button onclick="window.openExportModal()" class="px-3 py-1.5 bg-sky-600 text-white rounded-lg text-xs font-semibold hover:bg-sky-700 transition whitespace-nowrap">
                    <i class="fa-solid fa-file-pdf mr-1"></i> Exportar PDF
                </button>
                
                <button onclick="window.fetchAll().then(window.renderView)" class="px-3 py-1.5 bg-slate-100 text-slate-600 rounded-lg text-xs font-medium hover:bg-slate-200 transition whitespace-nowrap">
                    <i class="fa-solid fa-rotate-right mr-1"></i> Refrescar
                </button>
            </div>
        </div>

        ${tareas.length === 0 ? `
            <div class="card p-8 text-center text-slate-500">
                <i class="fa-solid fa-calendar-days text-3xl text-slate-300 mb-3"></i>
                <p class="text-sm font-semibold mb-1">No hay actividades para mostrar</p>
                <p class="text-xs">Las tareas necesitan tener Fecha Inicio y Fin Prog.</p>
            </div>
        ` : `
            <div class="grid grid-cols-2 md:grid-cols-5 gap-2 mb-4">
                ${estadosOpts.map(estado => {
                    const count = conteoEstado[estado] || 0;
                    const color = COLORES_ESTADO[estado];
                    return `
                        <div class="card p-2 flex items-center gap-2 border-l-4" style="border-left-color: ${color};">
                            <div class="w-2.5 h-2.5 rounded-full" style="background: ${color};"></div>
                            <div>
                                <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 leading-tight">${estado}</p>
                                <p class="text-base font-bold text-slate-800 leading-none mt-0.5">${count}</p>
                            </div>
                        </div>
                    `;
                }).join('')}
            </div>

            <div class="card p-4 overflow-hidden">
                <div class="flex items-center justify-between mb-3 pb-3 border-b border-slate-100">
                    <div class="flex flex-wrap items-center gap-3 text-[11px]">
                        <span class="font-bold text-slate-600 uppercase tracking-wide mr-2">Leyenda:</span>
                        ${ganttState.colorModo === 'recursos' ? (() => {
                            const con = tareas.filter(tieneRecursos).length;
                            return `
                            <div class="flex items-center gap-1.5">
                                <div class="w-3 h-3 rounded-sm" style="background: ${colorRecursos(true)};"></div>
                                <span class="text-slate-600">Con recursos: <b>${con}</b></span>
                            </div>
                            <div class="flex items-center gap-1.5">
                                <div class="w-3 h-3 rounded-sm" style="background: ${colorRecursos(false)};"></div>
                                <span class="text-slate-600">Sin recursos: <b>${tareas.length - con}</b></span>
                            </div>`;
                        })() : estadosOpts.map(estado => `
                            <div class="flex items-center gap-1.5">
                                <div class="w-3 h-3 rounded-sm" style="background: ${COLORES_ESTADO[estado]};"></div>
                                <span class="text-slate-600">${estado}</span>
                            </div>
                        `).join('')}
                        <div class="flex items-center gap-1.5 ml-2 pl-3 border-l border-slate-200">
                            <div class="w-0.5 h-4 bg-red-500"></div>
                            <span class="text-slate-600 font-semibold">Hoy</span>
                        </div>
                    </div>
                    <p class="text-[11px] text-slate-400">Mostrando ${tareas.length} de ${state.tasksCache.length}</p>
                </div>

                <div id="gantt-wrapper" class="relative w-full z-0">
                    <div id="gantt-container" class="relative"></div>
                </div>
            </div>

                        <p class="text-[11px] text-slate-400 mt-2">
                <i class="fa-solid fa-circle-info mr-1"></i>
                Las tareas que no tienen fecha de inicio o fin no se muestran en el Gantt.
            </p>
        `}

        <div id="ocupacion-wrapper" class="mt-4"></div>
    `;

    renderOcupacion(document.getElementById('ocupacion-wrapper'), tareas);
    if (!document.getElementById('gantt-filter-drawer')) {
        const drawerHtml = `
            <div id="gantt-filter-drawer-overlay" class="fixed inset-0 bg-slate-900/40 backdrop-blur-sm hidden z-40" onclick="window.toggleGanttFilterDrawer()"></div>
            <div id="gantt-filter-drawer" class="fixed top-0 right-0 h-full w-80 bg-white shadow-2xl transform translate-x-full transition-transform duration-300 ease-in-out z-50 overflow-y-auto">
                <div class="p-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
                    <h3 class="font-bold text-sm text-slate-800">Filtros del Gantt</h3>
                    <button onclick="window.toggleGanttFilterDrawer()" class="text-slate-400 hover:text-slate-700"><i class="fa-solid fa-xmark text-lg"></i></button>
                </div>
                <div class="p-4 space-y-4 text-xs">
                    <div>
                        <label class="block font-semibold text-slate-600 mb-1">Grupo</label>
                        <select id="gantt-drawer-grupo" class="inp" onchange="window.applyGanttFilter('filterGrupo', this.value)">
                            <option value="">Todos</option>
                            ${gruposOpts.map(g => `<option value="${escapeHtml(g)}" ${ganttState.filterGrupo === g ? 'selected' : ''}>${escapeHtml(g)}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 mb-1">Responsable</label>
                        <select id="gantt-drawer-resp" class="inp" onchange="window.applyGanttFilter('filterResp', this.value)">
                            <option value="">Todos</option>
                            ${respOpts.map(r => `<option value="${r.id}" ${ganttState.filterResp === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 mb-1">Recursos</label>
                        <select id="gantt-drawer-recursos" class="inp" onchange="window.applyGanttFilter('filterRecursos', this.value)">
                            <option value="">Todos</option>
                            ${recursosOpts.map(p => `<option value="${p.id}" ${ganttState.filterRecursos === p.id ? 'selected' : ''}>${escapeHtml(nombreFormateado(p))}</option>`).join('')}
                        </select>
                    </div>
                    <div>
                        <label class="block font-semibold text-slate-600 mb-2">Ocultar estados</label>
                        <div class="space-y-1.5 bg-slate-50 p-2 rounded-lg border border-slate-200">
                            ${estadosOpts.map(e => `
                                <label class="flex items-center gap-2 cursor-pointer">
                                    <input type="checkbox" class="rounded text-red-600" ${ganttState.estadosOcultos.includes(e) ? 'checked' : ''} onchange="window.toggleGanttEstadoOculto('${e}', this.checked)">
                                    <span class="text-slate-700">${e}</span>
                                </label>
                            `).join('')}
                        </div>
                    </div>
                    <div class="border-t border-slate-200 pt-4 space-y-2">
                        <h4 class="font-bold text-slate-700 mb-2">Semáforo</h4>
                        <label class="flex items-center gap-2 cursor-pointer"><input type="checkbox" class="rounded text-sky-600" ${ganttState.soloVencidas ? 'checked' : ''} onchange="window.applyGanttFilter('soloVencidas', this.checked)"> Solo vencidas</label>
                        <label class="flex items-center gap-2 cursor-pointer"><input type="checkbox" class="rounded text-sky-600" ${ganttState.soloPorVencer ? 'checked' : ''} onchange="window.applyGanttFilter('soloPorVencer', this.checked)"> Solo por vencer</label>
                    </div>
                    <div class="border-t border-slate-200 pt-4">
                        <button onclick="window.clearGanttFilters()" class="w-full px-3 py-2 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-50"><i class="fa-solid fa-eraser mr-1"></i> Limpiar filtros</button>
                    </div>
                </div>
            </div>
        `;
        document.body.insertAdjacentHTML('beforeend', drawerHtml);
    }

    if (tareas.length > 0) {
        setTimeout(() => inicializarGantt(tareas), 150);
    }
    const searchInput = document.getElementById('gantt-search');
    if (searchInput) {
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); window.ganttAgregarTermino(); }
        });
        searchInput.addEventListener('input', (e) => {
            ganttState.search = e.target.value;
            clearTimeout(window.ganttSearchTimeout);
            window.ganttSearchTimeout = setTimeout(() => {
                window.renderView();
                // Mantener el foco y el cursor en el input después de re-renderizar
                const newInput = document.getElementById('gantt-search');
                if (newInput) {
                    newInput.focus();
                    const val = newInput.value;
                    newInput.value = '';
                    newInput.value = val;
                }
            }, 500); // Espera 500ms después de dejar de escribir
        });
    }
}

function inicializarGantt(tareas) {
    const container = document.getElementById('gantt-container');
    if (!container) return;

    if (ganttState.currentGantt) {
        ganttState.currentGantt = null;
    }
    container.innerHTML = '';

    const tasksData = tareas.map(t => {
        const estadoClase = t.estado.replace(/\s/g, '-').toLowerCase();
        const nRep = getReprogramaciones(t.id).length;
        return {
            id: String(t.id),
            name: `${nRep ? `↻×${nRep} ` : ''}${t.codigo_contenedor || ''} ${t.actividad}`,
            start: t.fecha_inicio_programado,
            end: t.fecha_fin,
            progress: t.estado === 'Cerrado' ? 100 : t.estado === 'En proceso' ? 50 : 0,
            dependencies: '',
            custom_class: `gantt-bar-${estadoClase}`,
            _estado: t.estado,
            _grupo: t.grupo,
            _responsable: t.responsable
        };
    });

    const todayStr = hoyLima();
    tasksData.push({
        id: 'today-line',
        name: 'HOY',
        start: todayStr,
        end: todayStr,
        progress: 0,
        dependencies: '',
        custom_class: 'gantt-today-marker',
        _isToday: true
    });

    try {
        ganttState.currentGantt = new Gantt('#gantt-container', tasksData, {
            view_mode: ganttState.viewMode,
            language: 'es',
            header_height: 50,
            column_width: ganttState.viewMode === 'Day' ? 40 : ganttState.viewMode === 'Week' ? 60 : 100,
            step: 24,
            bar_height: 24,
            bar_corner_radius: 4,
            arrow_curve: 5,
            padding: 18,
            date_format: 'YYYY-MM-DD',
            scroll_to: 'today',
            custom_popup_html: (task) => {
                if (task.id === 'today-line') return '';
                const original = tareas.find(t => String(t.id) === task.id);
                if (!original) return '';
                const color = COLORES_ESTADO[original.estado] || '#94a3b8';
                return `
                    <div class="p-3 bg-white rounded-lg shadow-lg border border-slate-200 text-xs min-w-[240px]">
                        <div class="flex items-center gap-2 mb-1">
                            <div class="w-2.5 h-2.5 rounded-full" style="background: ${color};"></div>
                            <p class="font-bold text-slate-800">${escapeHtml(original.codigo_contenedor || '')}</p>
                        </div>
                        <p class="text-slate-700 mb-2 leading-snug">${escapeHtml(original.actividad)}</p>
                        <div class="text-[11px] text-slate-500 space-y-0.5 pt-2 border-t border-slate-100">
                            <p><b class="text-slate-700">Inicio:</b> ${fmtDate(original.fecha_inicio_programado)}</p>
                            <p><b class="text-slate-700">Fin:</b> ${fmtDate(original.fecha_fin)}</p>
                            <p><b class="text-slate-700">Estado:</b> <span style="color: ${color}; font-weight: 700;">${escapeHtml(original.estado)}</span></p>
                        </div>
                        ${(canEdit(original) || puedeDuplicar() || state.isVisitante) ? `
                        <div class="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                            <span class="text-[10px] text-slate-400">${canEdit(original) ? '<i class="fa-solid fa-pen-to-square mr-1"></i>Doble clic para editar' : state.isVisitante ? '<i class="fa-solid fa-eye mr-1"></i>Doble clic para ver la ficha' : ''}</span>
                            ${puedeDuplicar() ? `<button type="button" onmousedown="event.stopPropagation()" onclick="event.stopPropagation(); window.ganttDuplicar(${original.id})" class="px-2 py-0.5 rounded border border-indigo-200 text-indigo-600 hover:bg-indigo-50 text-[11px] font-semibold whitespace-nowrap"><i class="fa-solid fa-copy mr-1"></i>Duplicar</button>` : ''}
                        </div>` : ''}
                    </div>
                `;
            },
            // frappe-gantt 0.6.1 llama a on_click con el DOBLE clic sobre la barra
            on_click: (task) => abrirEdicionDesdeGantt(task)
        });

        retrasarFichaGantt(ganttState.currentGantt);
        sombrearDomingos(ganttState.currentGantt);

        pintarBarrasPorEstado(tareas);

        // Tras guardar desde el Gantt: volver a donde estaba el usuario
        const guardado = ganttState.scrollGuardado;
        ganttState.scrollGuardado = null;
        if (guardado && guardado.viewMode === ganttState.viewMode) {
            const restaurar = () => {
                const sc = document.querySelector('#gantt-container .gantt-container');
                if (!sc) return;
                sc.scrollLeft = guardado.left;
                sc.scrollTop = guardado.top;
                sc.dispatchEvent(new Event('scroll'));
            };
            restaurar();
            setTimeout(restaurar, 950); // después de fijar la cabecera y la línea de HOY
            if (guardado.ventanaY != null) window.scrollTo(0, guardado.ventanaY);
            return;
        }

        // Forzar el scroll a la fecha de hoy
        setTimeout(() => {
            const todayBar = document.querySelector('.gantt-container .bar-wrapper[data-id="today-line"]');
            const scrollerGantt = document.querySelector('#gantt-container .gantt-container');
            if (todayBar && scrollerGantt) {
                // Solo horizontal: la fila de HOY está al final y no debe bajar el scroll vertical
                const rBar = todayBar.getBoundingClientRect();
                const rSc = scrollerGantt.getBoundingClientRect();
                const objetivo = scrollerGantt.scrollLeft + (rBar.left - rSc.left) - rSc.width / 2;
                scrollerGantt.scrollTo({ left: Math.max(0, objetivo), behavior: 'smooth' });
            } else {
                const scroller = document.querySelector('.gantt-container .gantt');
                if (scroller) {
                    const today = hoyLima();
                    const tick = document.querySelector(`.gantt-container .grid-header .tick[data-date="${today}"]`);
                    if (tick) tick.scrollIntoView({ behavior: 'smooth', inline: 'center' });
                }
            }
        }, 600);

    } catch (err) {
        console.error('Error al crear Gantt:', err);
        container.innerHTML = `<div class="text-red-500 text-sm p-4">Error: ${err.message}</div>`;
    }
}

// Clic simple: la ficha aparece con un pequeño retardo para que el doble clic
// no la haga parpadear (frappe la muestra con 'focus' y con 'click').
function retrasarFichaGantt(gantt) {
    (gantt?.bars || []).forEach(bar => {
        const mostrar = bar.show_popup.bind(bar);
        bar.show_popup = () => {
            clearTimeout(ganttTimerFicha);
            ganttTimerFicha = setTimeout(mostrar, GANTT_RETARDO_FICHA);
        };
    });
}

// Duplicar: mismos permisos que en Tabla y Kanban
function puedeDuplicar() {
    return !!(state.isAdmin || state.isCoordinador || state.isSupervisor);
}

function guardarScrollGantt() {
    const sc = document.querySelector('#gantt-container .gantt-container');
    ganttState.scrollGuardado = {
        viewMode: ganttState.viewMode,
        left: sc ? sc.scrollLeft : 0,
        top: sc ? sc.scrollTop : 0,
        ventanaY: window.scrollY
    };
}

// Botón Duplicar de la ficha: abre el formulario "Duplicar Actividad" de la Tabla
window.ganttDuplicar = function(id) {
    clearTimeout(ganttTimerFicha);
    ganttState.currentGantt?.hide_popup();
    if (!puedeDuplicar()) return;
    guardarScrollGantt();
    window.duplicateTask(id);
};

// Doble clic: abre el formulario de edición de la Tabla con los mismos permisos
function abrirEdicionDesdeGantt(task) {
    clearTimeout(ganttTimerFicha);
    ganttState.currentGantt?.hide_popup();
    if (!task || task._isToday || task.id === 'today-line') return;
    const t = state.tasksCache.find(x => String(x.id) === String(task.id));
    if (!t) return;
    if (!canEdit(t) && !state.isVisitante) {
        toast('No tienes permiso para editar esta actividad');
        return;
    }
    guardarScrollGantt();
    window.editTask(t.id);
}

// Vista Día: cada domingo lleva la columna sombreada en rojo suave (detrás de
// las barras) y su fecha en rojo. El color sale de la paleta (--bad) y se
// escribe como atributo para que también salga en el PDF.
function sombrearDomingos(gantt) {
    if (!gantt || ganttState.viewMode !== 'Day' || !gantt.dates?.length) return;
    const svg = document.querySelector('#gantt-container svg.gantt');
    const capaGrid = gantt.layers?.grid;
    if (!svg || !capaGrid) return;
    const cw = gantt.options.column_width;
    const rojo = getComputedStyle(document.documentElement).getPropertyValue('--bad').trim() || '#B91C1C';
    const fondo = svg.querySelector('.grid-background');
    const alto = parseFloat(fondo?.getAttribute('height')) || parseFloat(svg.getAttribute('height')) || 0;
    const y0 = gantt.options.header_height + 10;

    const domingos = new Set();
    gantt.dates.forEach((d, i) => {
        if (d.getDay() !== 0) return;
        domingos.add(i);
        const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        r.setAttribute('x', i * cw);
        r.setAttribute('y', y0);
        r.setAttribute('width', cw);
        r.setAttribute('height', Math.max(0, alto - y0));
        r.setAttribute('fill', rojo);
        r.setAttribute('fill-opacity', '0.08');
        r.setAttribute('class', 'gantt-domingo');
        r.style.pointerEvents = 'none';
        capaGrid.appendChild(r); // la capa de barras va después: quedan encima
    });
    svg.querySelectorAll('.lower-text').forEach(txt => {
        const i = Math.round((parseFloat(txt.getAttribute('x')) - cw / 2) / cw);
        if (domingos.has(i)) {
            txt.classList.add('gantt-domingo-txt');
            txt.setAttribute('fill', rojo);
        }
    });
}

// Buscador: cada ficha "+ O" y lo escrito en el cuadro es una consulta.
//  - palabras sueltas: deben aparecer TODAS (Y), en cualquier orden y campo
//  - "frase entre comillas": ese texto seguido
//  - -palabra o -"frase": excluye las que la contienen
//  - sin tildes ni mayúsculas; la coma no separa (se busca tal cual)
// Entre consultas (fichas) basta con que se cumpla una (O).
function normalizarBusqueda(v) {
    return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
}

function parsearConsultaGantt(texto) {
    const incluir = [], excluir = [];
    const re = /(-?)"([^"]*)"?|(\S+)/g;
    let m;
    while ((m = re.exec(normalizarBusqueda(texto))) !== null) {
        let neg, val;
        if (m[2] !== undefined) { neg = m[1] === '-'; val = m[2].trim(); }
        else {
            val = m[3];
            neg = val.length > 1 && val.startsWith('-');
            if (neg) val = val.slice(1);
        }
        if (val) (neg ? excluir : incluir).push(val);
    }
    return { incluir, excluir };
}

function cumpleConsultaGantt(c, texto) {
    return c.incluir.every(q => texto.includes(q)) && !c.excluir.some(q => texto.includes(q));
}

function consultasBusquedaGantt() {
    return [...ganttState.searchTerms, ganttState.search || '']
        .map(parsearConsultaGantt)
        .filter(c => c.incluir.length || c.excluir.length);
}

window.ganttAgregarTermino = function() {
    const inp = document.getElementById('gantt-search');
    const texto = (inp ? inp.value : ganttState.search || '').trim();
    clearTimeout(window.ganttSearchTimeout);
    if (texto && !ganttState.searchTerms.some(x => normalizarBusqueda(x) === normalizarBusqueda(texto))) {
        ganttState.searchTerms.push(texto);
    }
    ganttState.search = '';
    window.renderView();
    document.getElementById('gantt-search')?.focus();
};

window.ganttQuitarTermino = function(i) {
    ganttState.searchTerms.splice(i, 1);
    window.renderView();
};

// Cancelar el formulario: no hay que restaurar nada en el próximo dibujo
window.ganttOlvidarScroll = () => { ganttState.scrollGuardado = null; };

// Recursos asignados = modeladores en actividad_recursos (el responsable no cuenta)
function tieneRecursos(t) {
    return (state.actividadRecursosCache || []).some(r => r.pendiente_id === t.id);
}

function colorRecursos(con) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(con ? '--ok' : '--warn').trim();
    return v || (con ? '#15803D' : '#C2410C');
}

// Color de la barra según el modo elegido (Estado o Recursos)
function colorBarraGantt(tarea) {
    if (!tarea) return '#94a3b8';
    if (ganttState.colorModo === 'recursos') return colorRecursos(tieneRecursos(tarea));
    return COLORES_ESTADO[tarea.estado] || '#94a3b8';
}

window.setGanttColor = function(modo) {
    if (ganttState.colorModo === modo) return;
    ganttState.colorModo = modo;
    guardarScrollGantt(); // mismo lugar al volver a dibujar
    window.renderView();
};

function pintarBarrasPorEstado(tareas) {
    const aplicar = () => {
        const wrappers = document.querySelectorAll('#gantt-container .bar-wrapper');
        if (wrappers.length === 0) return false;

        wrappers.forEach((wrapper) => {
            const bar = wrapper.querySelector('.bar');
            if (!bar) return;

            const labelEl = wrapper.querySelector('.bar-label');
            const nombre = labelEl ? labelEl.textContent.trim() : '';
            if (nombre === 'HOY') return;

            const idStr = wrapper.getAttribute('data-id') || bar.getAttribute('data-id');
            let tarea = idStr ? tareas.find(t => String(t.id) === String(idStr)) : null;

            if (!tarea) {
                const claseWrapper = wrapper.getAttribute('class') || '';
                const match = claseWrapper.match(/gantt-bar-([a-z-]+)/);
                if (match) {
                    const estadoClase = match[1].replace(/-/g, ' ');
                    tarea = tareas.find(t => t.estado.toLowerCase() === estadoClase);
                }
            }

            const color = colorBarraGantt(tarea);

            bar.style.fill = color;
            bar.setAttribute('fill', color);

            const progress = wrapper.querySelector('.bar-progress');
            if (progress) {
                progress.style.fill = color;
                progress.setAttribute('fill', color);
            }

            const handle = wrapper.querySelector('.handle');
            if (handle) {
                handle.style.fill = color;
                handle.setAttribute('fill', color);
            }
        });

        return true;
    };

    if (aplicar()) {
        setTimeout(aplicar, 300);
        setTimeout(aplicar, 800);
    } else {
        setTimeout(() => { aplicar(); setTimeout(aplicar, 300); }, 200);
    }

    setTimeout(() => { dibujarLineaHoyNativa(); fijarCabeceraGantt(); }, 900);
}

// Cabecera de fechas fija al hacer scroll vertical dentro del Gantt.
// frappe-gantt dibuja todo en un solo SVG, así que no sirve 'position: sticky':
// se lleva el fondo de cabecera y las fechas a un grupo al final del SVG
// (queda encima de las barras) y se desplaza con el scroll vertical.
function fijarCabeceraGantt() {
    const scroller = document.querySelector('#gantt-container .gantt-container');
    const svg = scroller?.querySelector('svg.gantt');
    if (!svg || svg.querySelector('g.cabecera-fija')) return;
    const fondo = svg.querySelector('.grid-header');
    const fechas = svg.querySelector('g.date');
    if (!fondo || !fechas) return;

    const grupo = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    grupo.setAttribute('class', 'cabecera-fija');
    grupo.appendChild(fondo);
    grupo.appendChild(fechas);
    svg.appendChild(grupo);

    const altoCabecera = parseFloat(fondo.getAttribute('height')) || 60;
    const altoSvg = parseFloat(svg.getAttribute('height')) || svg.getBoundingClientRect().height;

    const actualizar = () => {
        const y = scroller.scrollTop;
        grupo.setAttribute('transform', `translate(0, ${y})`);
        // La línea roja de HOY empieza justo debajo de la cabecera visible
        const linea = scroller.querySelector('#today-red-line');
        if (linea) {
            linea.style.bottom = 'auto';
            linea.style.top = `${y + altoCabecera}px`;
            linea.style.height = `${Math.max(0, altoSvg - altoCabecera - y)}px`;
        }
    };
    actualizar();
    scroller.addEventListener('scroll', actualizar);
}

function dibujarLineaHoyNativa() {
    const wrapper = document.getElementById('gantt-container');
    if (!wrapper) return;

    const scroller = wrapper.querySelector('.gantt-container') || wrapper;
    if (!scroller) return;

    const oldLine = scroller.querySelector('#today-red-line');
    if (oldLine) oldLine.remove();

    const todayElements = scroller.querySelectorAll('.bar-wrapper');
    let todayBar = null;
    todayElements.forEach(el => {
        const label = el.querySelector('.bar-label');
        if (label && label.textContent.trim() === 'HOY') todayBar = el;
    });
    if (!todayBar) return;

    const rectBar = todayBar.getBoundingClientRect();
    const rectScroller = scroller.getBoundingClientRect();
    const leftPos = rectBar.left - rectScroller.left + scroller.scrollLeft;

    if (!scroller.style.position || scroller.style.position === 'static') {
        scroller.style.position = 'relative';
    }

    const line = document.createElement('div');
    line.id = 'today-red-line';
    line.style.cssText = `
        position: absolute;
        top: 50px;
        bottom: 0;
        left: ${leftPos}px;
        width: 2px;
        background-color: #ef4444;
        z-index: 5;
        pointer-events: none;
    `;
    line.innerHTML = `
        <div style="
            position: absolute;
            top: 0;
            left: 50%;
            transform: translateX(-50%);
            background-color: #ef4444;
            color: white;
            font-size: 10px;
            font-weight: bold;
            padding: 2px 6px;
            border-radius: 4px;
            white-space: nowrap;
            box-shadow: 0 1px 2px rgba(0,0,0,0.15);
        ">HOY</div>
    `;

        scroller.appendChild(line);
}

window.setGanttView = function(mode) {
    ganttState.viewMode = mode;
    if (ganttState.currentGantt) {
        ganttState.currentGantt.change_view_mode(mode);
    }
    
    // En lugar de forzar un redibujado con todas las tareas, 
    // simplemente re-renderizamos la vista para que respete los filtros actuales.
    setTimeout(() => {
        window.renderView();
    }, 300);
};

window.toggleGanttFilterDrawer = function() {
    const drawer = document.getElementById('gantt-filter-drawer');
    const overlay = document.getElementById('gantt-filter-drawer-overlay');
    if (!drawer || !overlay) return;
    const isOpen = !drawer.classList.contains('translate-x-full');
    if (isOpen) {
        drawer.classList.add('translate-x-full');
        overlay.classList.add('hidden');
    } else {
        drawer.classList.remove('translate-x-full');
        overlay.classList.remove('hidden');
    }
};

window.applyGanttFilter = function(key, value) {
    ganttState[key] = value;
    window.renderView();
};

window.toggleGanttEstadoOculto = function(estado, checked) {
    if (checked) {
        if (!ganttState.estadosOcultos.includes(estado)) ganttState.estadosOcultos.push(estado);
    } else {
        ganttState.estadosOcultos = ganttState.estadosOcultos.filter(e => e !== estado);
    }
    window.renderView();
};

window.clearGanttFilters = function() {
    ganttState = {
        search: '', searchTerms: [], filterGrupo: '', filterResp: '', filterRecursos: '', estadosOcultos: [],
        iniDesde: '', iniHasta: '', finDesde: '', finHasta: '',
        soloVencidas: false, soloPorVencer: false, soloSinFecha: false,
        viewMode: ganttState.viewMode, currentGantt: ganttState.currentGantt,
        colorModo: ganttState.colorModo
    };

    // ▼ Añadir esta línea ▼
    const drawer = document.getElementById('gantt-filter-drawer');
    if (drawer) drawer.remove();
    const overlay = document.getElementById('gantt-filter-drawer-overlay');
    if (overlay) overlay.remove();
    // ▲ Añadir esta línea ▲

    window.renderView();
};
function rangoOcupacion() {
    const hoy = today();
    hoy.setHours(0, 0, 0, 0);
    const inicio = new Date(hoy);
    const desdeLunes = (hoy.getDay() + 6) % 7;
    inicio.setDate(hoy.getDate() - desdeLunes - OCUP_SEMANAS_ATRAS * 7);
    const fin = new Date(inicio);
    fin.setDate(inicio.getDate() + (OCUP_SEMANAS_ATRAS + OCUP_SEMANAS_ADELANTE) * 7 - 1);
    return { inicio, fin };
}

function renderOcupacion(container, tareasFiltradas) {
    const { inicio, fin } = rangoOcupacion();
    const dias = [];
    const cur = new Date(inicio);
    while (cur <= fin) {
        dias.push(new Date(cur));
        cur.setDate(cur.getDate() + 1);
    }

    const modeladores = state.perfilesCache.filter(p =>
        (p.cargo || '').toLowerCase().includes('modelador') || p.rol === 'operador'
    ).sort((a, b) => nombreFormateado(a).localeCompare(nombreFormateado(b)));

    const totalDias = dias.length;
    const anchoDiaPct = 100 / totalDias;

    const hoyDate = today();
    hoyDate.setHours(0, 0, 0, 0);
    const hoyIdx = Math.round((hoyDate - inicio) / 86400000);
    const hoyEnRango = hoyIdx >= 0 && hoyIdx < totalDias;
    const hoyLeft = hoyEnRango ? hoyIdx * anchoDiaPct : -1;

    const MESES_CORTO = ['Ene','Feb','Mar','Abr','May','Jun','Jul','Ago','Sep','Oct','Nov','Dic'];

    const COLOR_CRIT = {
        'Muy alto': '#b91c1c', // Rojo oscuro
        'Alto':     '#f59e0b', // Ámbar/Naranja
        'Medio':    '#2563eb', // Azul
        'Bajo':     '#a3e635'  // Verde lima (NUEVO: ya no es gris)
    };
    const BORDE_ESTADO = {
        'No iniciado':  '#64748b',
        'En proceso':   '#0ea5e9',
        'En espera':    '#eab308',
        
        'Cerrado':      '#10b981'
    };

    const cabeceraDias = dias.map((d, i) => {
        const esLunes = d.getDay() === 1;
        const esDomingo = d.getDay() === 0;
        const esPrimero = d.getDate() === 1;
        const esHoy = i === hoyIdx;
        const etiquetaMes = (esPrimero || i === 0) ? `<div class="text-[8px] font-bold text-slate-500 dark:text-slate-400 leading-none">${MESES_CORTO[d.getMonth()]}</div>` : '';
        const claseFondo = esHoy
            ? 'bg-sky-200 dark:bg-sky-900 ring-1 ring-inset ring-sky-500'
            : esDomingo
                ? 'bg-slate-200 dark:bg-slate-700'
                : '';
        return `<div class="text-center ${claseFondo} ${esLunes ? 'border-l border-slate-300 dark:border-slate-600' : ''}" style="width:${anchoDiaPct}%;">
            ${etiquetaMes}
            <div class="text-[9px] leading-tight ${esHoy ? 'text-sky-800 dark:text-sky-200 font-bold' : 'text-slate-600 dark:text-slate-300'}">${['D','L','M','M','J','V','S'][d.getDay()]}</div>
            <div class="text-[9px] font-bold ${esHoy ? 'text-sky-900 dark:text-white' : 'text-slate-700 dark:text-slate-200'}">${d.getDate()}</div>
        </div>`;
    }).join('');

    const filas = modeladores.map(p => {
        const tareasUsuario = tareasFiltradas.filter(t => {
            const esResp = t.responsable_id === p.id;
            const esRec = (state.actividadRecursosCache || []).some(r => r.pendiente_id === t.id && r.usuario_id === p.id);
            return esResp || esRec;
        });

        const conFechas = tareasUsuario.filter(t => t.fecha_inicio_programado && t.fecha_fin);

        const barrasCalc = conFechas.map(t => {
            const iniT = new Date(t.fecha_inicio_programado + 'T00:00:00');
            const finT = new Date(t.fecha_fin + 'T00:00:00');
            const iniIdx = Math.max(0, Math.round((iniT - inicio) / 86400000));
            const finIdx = Math.min(totalDias - 1, Math.round((finT - inicio) / 86400000));
            if (finIdx < 0 || iniIdx > totalDias - 1 || finIdx < iniIdx) return null;
            return { t, iniIdx, finIdx };
        }).filter(Boolean);

        const ordenadas = [...barrasCalc].sort((a, b) => a.iniIdx - b.iniIdx);
        const subfilas = [];
        ordenadas.forEach(b => {
            let asignada = -1;
            for (let s = 0; s < subfilas.length; s++) {
                if (subfilas[s] < b.iniIdx) { asignada = s; break; }
            }
            if (asignada === -1) { asignada = subfilas.length; subfilas.push(b.finIdx); }
            else { subfilas[asignada] = b.finIdx; }
            b.subfila = asignada;
        });
        const numSubfilas = Math.max(1, subfilas.length);

        const diasConTarea = new Set();
        barrasCalc.forEach(b => { for (let i = b.iniIdx; i <= b.finIdx; i++) diasConTarea.add(i); });

                // 1. SIEMPRE bloquear los días no laborables (DO, DE, FE, DM)
        const franjasNoLaborables = [];
        for (let i = 0; i < dias.length; i++) {
            const dStr = isoLocal(dias[i]);
            const tipo = tipoDia(p.id, dStr);
            
            // Marcamos como no laborable si es Domingo, Descanso, Feriado o Descanso Médico
            const esNoLaborable = (tipo === 'DO' || tipo === 'DE' || tipo === 'FE' || tipo === 'DM');
            
            if (esNoLaborable) {
                if (franjasNoLaborables.length > 0 && franjasNoLaborables[franjasNoLaborables.length - 1].finIdx === i - 1) {
                    franjasNoLaborables[franjasNoLaborables.length - 1].finIdx = i;
                } else {
                    franjasNoLaborables.push({ iniIdx: i, finIdx: i });
                }
            }
        }

        // 2. Generar el fondo rayado con mayor contraste
        const fondoFranjas = franjasNoLaborables.map(f => {
            const left = f.iniIdx * anchoDiaPct;
            const width = (f.finIdx - f.iniIdx + 1) * anchoDiaPct;
            
            // Fondo gris azulado claro en modo claro, gris oscuro en modo oscuro
            // El borde superior punteado ayuda a delimitar la zona
            return `
                <div class="absolute top-0 bottom-0 pointer-events-none 
                            bg-slate-200/60 dark:bg-slate-700/60 
                            border-t-2 border-dashed border-slate-400 dark:border-slate-500" 
                     style="left:${left}%;width:${width}%;">
                </div>
            `;
        }).join('');

        const alturaFila = 8 + numSubfilas * 22;

        // ▼▼▼ BARRAS SEGMENTADAS ▼▼▼
        const barras = barrasCalc.map(b => {
            const { t, iniIdx, finIdx, subfila } = b;
            const crit = getCriticidad(t);
            const bg = COLOR_CRIT[crit] || '#94a3b8';
            const borde = BORDE_ESTADO[t.estado] || '#94a3b8';
            const topPx = 4 + subfila * 22;

            const segmentos = [];
            let inicioSegmento = null;

            for (let i = iniIdx; i <= finIdx; i++) {
                const dStr = isoLocal(dias[i]);
                const tipo = tipoDia(p.id, dStr);
                const esLaborable = (tipo === 'T' || tipo === 'TE');

                if (esLaborable) {
                    if (inicioSegmento === null) inicioSegmento = i;
                } else {
                    if (inicioSegmento !== null) {
                        segmentos.push({ ini: inicioSegmento, fin: i - 1 });
                        inicioSegmento = null;
                    }
                }
            }
            if (inicioSegmento !== null) {
                segmentos.push({ ini: inicioSegmento, fin: finIdx });
            }

            if (segmentos.length === 0) return '';

            return segmentos.map((seg, idx) => {
                const left = seg.ini * anchoDiaPct;
                const width = (seg.fin - seg.ini + 1) * anchoDiaPct;
                const esPrimerSegmento = idx === 0;
                const nRep = getReprogramaciones(t.id).length;
                const titulo = `${t.actividad}\n${fmtDate(t.fecha_inicio_programado)} → ${fmtDate(t.fecha_fin)}\nEstado: ${t.estado}\nCriticidad: ${crit}${nRep ? `\nReprogramada ×${nRep}` : ''}`;

                return `<div onclick="event.stopPropagation(); window.editTask(${t.id})" class="absolute rounded shadow-sm cursor-pointer hover:brightness-110 transition" 
                            style="left:${left}%;width:${width}%;top:${topPx}px;height:18px;background:${bg};border-left:3px solid ${borde};" 
                            title="${escapeHtml(titulo)}">
                            ${esPrimerSegmento ? `<span class="absolute left-1 top-0 bottom-0 flex items-center text-[9px] font-semibold text-white/95 truncate pointer-events-none" style="max-width:calc(100% - 8px);">${nRep ? '↻ ' : ''}${escapeHtml(t.actividad)}</span>` : ''}
                        </div>`;
            }).join('');
        }).join('');
        // ▲▲▲ FIN BARRAS SEGMENTADAS ▲▲▲

        return `
            <div class="flex border-b border-slate-100 dark:border-slate-700 hover:bg-slate-50/50 dark:hover:bg-slate-700/20">
                <div class="sticky left-0 z-10 bg-white dark:bg-slate-800 border-r border-slate-200 dark:border-slate-700 p-2 flex items-center gap-2" style="width:200px;min-width:200px;">
                    <div class="w-6 h-6 rounded-full ${colorAvatar(p.id)} text-white text-[9px] font-bold flex items-center justify-center flex-shrink-0">${getIniciales(nombreFormateado(p)).toUpperCase()}</div>
                    <div class="min-w-0 flex-1">
                        <div class="text-[11px] font-semibold text-slate-800 dark:text-slate-200 truncate">${escapeHtml(nombreFormateado(p))}</div>
                        <div class="text-[9px] text-slate-500 dark:text-slate-400">${tareasUsuario.length} tarea${tareasUsuario.length === 1 ? '' : 's'}</div>
                    </div>
                </div>
                <div class="relative flex-1" style="min-height:${alturaFila}px;">
                    ${fondoFranjas}
                    ${hoyEnRango ? `<div class="absolute top-0 bottom-0 pointer-events-none" style="left:${hoyLeft}%;width:${anchoDiaPct}%;background:rgba(56,189,248,0.18);border-left:1px solid rgba(14,165,233,0.6);border-right:1px solid rgba(14,165,233,0.6);"></div>` : ''}
                    ${barras}
                </div>
            </div>
        `;
    }).join('');

    const prevBtn = `<button onclick="window.ocupacionMove(-1)" class="px-2 py-1 border border-slate-300 dark:border-slate-600 rounded text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700"><i class="fa-solid fa-chevron-left"></i></button>`;
    const nextBtn = `<button onclick="window.ocupacionMove(1)" class="px-2 py-1 border border-slate-300 dark:border-slate-600 rounded text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700"><i class="fa-solid fa-chevron-right"></i></button>`;
    const todayBtn = `<button onclick="window.ocupacionMove(0)" class="px-2 py-1 border border-slate-300 dark:border-slate-600 rounded text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700">Hoy</button>`;

    container.innerHTML = `
    <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-2 mb-2">
        <div>
            <h4 class="font-semibold text-sm text-slate-800 dark:text-white">Ocupación por modelador</h4>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">
                ${fmtDate(isoLocal(inicio))} → ${fmtDate(isoLocal(fin))} 
                · Fondo gris = día no laborable (domingo, descanso o feriado)
            </p>
        </div>
        <div class="flex items-center gap-1">
            ${prevBtn}${todayBtn}${nextBtn}
        </div>
    </div>
    <div class="isolate bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm overflow-hidden">
        <div id="ocupacion-scroll" class="overflow-auto">
            <div style="width:${OCUP_ANCHO_NOMBRE + totalDias * OCUP_ANCHO_DIA}px;">
                <div class="sticky top-0 z-20 flex border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900">
                    <div class="sticky left-0 z-10 bg-slate-50 dark:bg-slate-900 border-r border-slate-200 dark:border-slate-700 p-2 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400" style="width:200px;min-width:200px;">Modelador</div>
                    <div class="flex flex-1">${cabeceraDias}</div>
                </div>
                ${filas}
            </div>
        </div>
    </div>
    <div class="flex flex-col md:flex-row md:items-center gap-4 text-[11px] mt-3 p-3 bg-slate-50 dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-700">
        <div class="flex flex-wrap items-center gap-2">
            <span class="font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wide mr-1">Criticidad:</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded shadow-sm" style="background:#b91c1c"></span>Muy alto</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded shadow-sm" style="background:#f59e0b"></span>Alto</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded shadow-sm" style="background:#2563eb"></span>Medio</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-3 h-3 rounded shadow-sm" style="background:#a3e635"></span>Bajo</span>
        </div>
        
        <div class="w-px h-4 bg-slate-300 dark:bg-slate-600 hidden md:block"></div>
        
        <div class="flex flex-wrap items-center gap-2">
            <span class="font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wide mr-1">Borde de estado:</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-1 h-3 rounded" style="background:#64748b"></span>No iniciado</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-1 h-3 rounded" style="background:#0ea5e9"></span>En proceso</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-1 h-3 rounded" style="background:#eab308"></span>En espera</span>
            
            <span class="inline-flex items-center gap-1.5"><span class="w-1 h-3 rounded" style="background:#10b981"></span>Cerrado</span>
        </div>

        <div class="w-px h-4 bg-slate-300 dark:bg-slate-600 hidden md:block"></div>

        <div class="flex items-center gap-2">
            <span class="font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wide mr-1">No laborable:</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-4 h-3 rounded border-t-2 border-dashed border-slate-400 dark:border-slate-500 bg-slate-200/60 dark:bg-slate-700/60"></span>Día bloqueado</span>
        </div>
    </div>
`;

    // Scroll: se ubica en hoy al abrir; tras re-render (edición) conserva la posición.
    const sc = document.getElementById('ocupacion-scroll');
    if (sc) {
        if (ocupacionState.scrollLeft != null) {
            sc.scrollLeft = ocupacionState.scrollLeft;
            sc.scrollTop = ocupacionState.scrollTop || 0;
        } else {
            sc.scrollLeft = Math.max(0, (hoyIdx - 3) * OCUP_ANCHO_DIA);
        }
        ocupacionState.scrollLeft = sc.scrollLeft;
        ocupacionState.scrollTop = sc.scrollTop;
        sc.addEventListener('scroll', () => {
            ocupacionState.scrollLeft = sc.scrollLeft;
            ocupacionState.scrollTop = sc.scrollTop;
        });
    }
}
// ‹ Hoy ›: mueven el scroll una semana o vuelven a hoy (sin recargar)
window.ocupacionMove = function(dir) {
    const sc = document.getElementById('ocupacion-scroll');
    if (!sc) return;
    if (dir === 0) {
        const { inicio } = rangoOcupacion();
        const hoy = today();
        hoy.setHours(0, 0, 0, 0);
        const hoyIdx = Math.round((hoy - inicio) / 86400000);
        sc.scrollTo({ left: Math.max(0, (hoyIdx - 3) * OCUP_ANCHO_DIA), behavior: 'smooth' });
    } else {
        sc.scrollBy({ left: dir * 7 * OCUP_ANCHO_DIA, behavior: 'smooth' });
    }
};

// ============================================
// EXPORTACIÓN A PDF
// ============================================

window.openExportModal = function() {
    // Si el modal ya existe, lo eliminamos para que se cree de nuevo limpio
    const modalExistente = document.getElementById('modal-export-gantt');
    if (modalExistente) modalExistente.remove();

    const modalHtml = `
        <div id="modal-export-gantt" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-4 border border-slate-200 dark:border-slate-700">
                <div class="flex justify-between items-center border-b border-slate-200 dark:border-slate-700 pb-2">
                    <h3 class="font-bold text-sm text-slate-800 dark:text-white">Exportar Gantt a PDF</h3>
                    <button onclick="document.getElementById('modal-export-gantt').remove()" class="text-slate-400 hover:text-slate-700 dark:hover:text-white"><i class="fa-solid fa-xmark"></i></button>
                </div>
                
                <form id="form-export-gantt" class="space-y-3 text-xs">
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Rango de fechas</label>
                        <div class="grid grid-cols-2 gap-2">
                            <input type="date" id="exp-fecha-ini" required class="inp">
                            <input type="date" id="exp-fecha-fin" required class="inp">
                        </div>
                    </div>
                    
                    <div class="grid grid-cols-2 gap-2">
                        <div>
                            <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Tamaño</label>
                            <select id="exp-tamano" class="inp">
                                <option value="a4">A4</option>
                                <option value="a3">A3</option>
                                <option value="a2">A2</option>
                                <option value="letter">Carta</option>
                            </select>
                        </div>
                        <div>
                            <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Orientación</label>
                            <select id="exp-orientacion" class="inp">
                                <option value="l">Horizontal</option>
                                <option value="p">Vertical</option>
                            </select>
                        </div>
                    </div>

                    <div class="grid grid-cols-2 gap-2">
                        <div>
                            <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Vista</label>
                            <select id="exp-vista" class="inp">
                                <option value="Day" ${ganttState.viewMode === 'Day' ? 'selected' : ''}>Día</option>
                                <option value="Week" ${ganttState.viewMode === 'Week' ? 'selected' : ''}>Semana</option>
                                <option value="Month" ${ganttState.viewMode === 'Month' ? 'selected' : ''}>Mes</option>
                            </select>
                        </div>
                        <div>
                            <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Calidad</label>
                            <select id="exp-calidad" class="inp">
                                <option value="1">Normal (Rápido)</option>
                                <option value="2" selected>Alta (Recomendado)</option>
                                <option value="3">Muy Alta (Pesado)</option>
                            </select>
                        </div>
                        <div>
                            <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Reducción (%)</label>
                            <input type="number" id="exp-escala" class="inp" value="100" min="10" max="100" step="5">
                            <p class="text-[10px] text-slate-400 mt-1">100% = Tamaño completo. 50% = Mitad de tamaño. Útil para encajar muchas actividades.</p>
                        </div>
                    </div>

                    <div class="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                        <button type="button" onclick="document.getElementById('modal-export-gantt').remove()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="submit" id="btn-generar-pdf" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700 flex items-center gap-2">
                            <i class="fa-solid fa-download"></i> Descargar PDF
                        </button>
                    </div>
                </form>
            </div>
        </div>
    `;
    document.body.insertAdjacentHTML('beforeend', modalHtml);

    // Fechas por defecto basadas en las tareas reales
    const hoy = today();
    const haceUnMes = new Date(hoy); haceUnMes.setMonth(hoy.getMonth() - 1);
    const dentroUnMes = new Date(hoy); dentroUnMes.setMonth(hoy.getMonth() + 1);
    
    // Por defecto: las fechas que se ven en pantalla (si no, ±1 mes)
    const visible = rangoVisibleGantt();
    document.getElementById('exp-fecha-ini').value = visible?.ini || isoLocal(haceUnMes);
    document.getElementById('exp-fecha-fin').value = visible?.fin || isoLocal(dentroUnMes);

    document.getElementById('form-export-gantt').onsubmit = async (e) => {
        e.preventDefault();
        await generarPDFGantt();
    };
};

async function generarPDFGantt() {
    const btn = document.getElementById('btn-generar-pdf');
    const htmlOriginal = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Generando...';
    btn.disabled = true;

    const estadoOriginal = {
        iniDesde: ganttState.iniDesde,
        iniHasta: ganttState.iniHasta,
        finDesde: ganttState.finDesde,
        finHasta: ganttState.finHasta,
        viewMode: ganttState.viewMode
    };

    const fIni = document.getElementById('exp-fecha-ini').value;
    const fFin = document.getElementById('exp-fecha-fin').value;
    const tamano = document.getElementById('exp-tamano').value;
    const orientacion = document.getElementById('exp-orientacion').value;
    const vista = document.getElementById('exp-vista').value;
    const calidad = parseFloat(document.getElementById('exp-calidad').value);
    
    // NUEVO: Leer el porcentaje de reducción
    const porcentajeReduccion = parseFloat(document.getElementById('exp-escala').value) / 100;

    // 1. Las mismas actividades (filtros, búsqueda y orden) que se ven en pantalla,
    //    limitadas al rango de fechas elegido
    const tareasReales = ultimasTareasGantt.filter(t =>
        t.fecha_fin >= fIni &&
        t.fecha_inicio_programado <= fFin
    );

    // Para volver al mismo lugar del Gantt al terminar
    const scVista = document.querySelector('#gantt-container .gantt-container');
    const scrollVista = scVista
        ? { viewMode: ganttState.viewMode, left: scVista.scrollLeft, top: scVista.scrollTop, ventanaY: window.scrollY }
        : null;

    // 2. TAREAS FANTASMA EXACTAS
    const fFinMasUnDia = new Date(fFin + 'T00:00:00');
    fFinMasUnDia.setDate(fFinMasUnDia.getDate() + 1);
    const fFinStr = isoLocal(fFinMasUnDia);

    const tareasFantasma = [
        { id: 'corte-inicio', name: '', start: fIni, end: fIni, progress: 0, dependencies: '', custom_class: 'gantt-corte', _isPhantom: true },
        { id: 'corte-fin', name: '', start: fFin, end: fFinStr, progress: 0, dependencies: '', custom_class: 'gantt-corte', _isPhantom: true }
    ];

    const tareasParaExportar = [...tareasReales, ...tareasFantasma];

    // 3. Inicializar Gantt temporal
    await new Promise(resolve => {
        ganttState.viewMode = vista; 
        inicializarGanttParaPDF(tareasParaExportar);
        setTimeout(resolve, 1200);
    });

    const ganttWrapper = document.getElementById('gantt-container');
    const scrollContainer = ganttWrapper.closest('.overflow-x-auto');
    
    const uiElements = document.querySelectorAll('.gantt-ui-hide');
    uiElements.forEach(el => el.style.display = 'none');

    try {
        // 4. Expandir el contenedor para capturar TODO el alto y ancho
        if (scrollContainer) {
            scrollContainer.style.overflow = 'visible';
            scrollContainer.style.maxHeight = 'none';
            scrollContainer.style.height = 'auto';
            if (scrollContainer.firstElementChild) {
                scrollContainer.firstElementChild.style.width = scrollContainer.scrollWidth + 'px';
                scrollContainer.firstElementChild.style.height = 'auto';
            }
        }
        ganttWrapper.style.overflow = 'visible';
        ganttWrapper.style.width = 'max-content';
        ganttWrapper.style.height = 'max-content';
        const scrollInterno = ganttWrapper.querySelector('.gantt-container');
        if (scrollInterno) {
            scrollInterno.style.maxHeight = 'none';
            scrollInterno.style.overflow = 'visible';
        }

        await new Promise(resolve => setTimeout(resolve, 400));

        // 5. Capturar TODO el Gantt
        const canvasCompleto = await html2canvas(ganttWrapper, {
            scale: calidad,
            useCORS: true,
            backgroundColor: '#ffffff',
            width: ganttWrapper.scrollWidth,
            height: ganttWrapper.scrollHeight,
            windowWidth: ganttWrapper.scrollWidth,
            windowHeight: ganttWrapper.scrollHeight
        });

        // 6. Calcular recorte usando las barras fantasma
        const rectGantt = ganttWrapper.getBoundingClientRect();
        const barraInicio = ganttWrapper.querySelector('.bar-wrapper[data-id="corte-inicio"]');
        const barraFin = ganttWrapper.querySelector('.bar-wrapper[data-id="corte-fin"]');

        let pixelInicio = 0;
        let pixelFin = canvasCompleto.width;

        if (barraInicio) pixelInicio = (barraInicio.getBoundingClientRect().left - rectGantt.left) * calidad;
        if (barraFin) pixelFin = (barraFin.getBoundingClientRect().right - rectGantt.left) * calidad;

        pixelInicio = Math.max(0, pixelInicio);
        pixelFin = Math.min(canvasCompleto.width, pixelFin);
        const anchoRecorte = pixelFin - pixelInicio;

        // 7. Crear el canvas recortado (solo fechas)
        const canvasRecortado = document.createElement('canvas');
        canvasRecortado.width = anchoRecorte;
        canvasRecortado.height = canvasCompleto.height;
        const ctx = canvasRecortado.getContext('2d');
        ctx.drawImage(canvasCompleto, pixelInicio, 0, anchoRecorte, canvasCompleto.height, 0, 0, anchoRecorte, canvasCompleto.height);

        // 8. GENERAR PDF CON REDUCCIÓN MANUAL
        const { jsPDF } = window.jspdf;
        const pdf = new jsPDF(orientacion, 'mm', tamano);
        
        const pdfWidth = pdf.internal.pageSize.getWidth();
        const pdfHeight = pdf.internal.pageSize.getHeight();
        
        // Calcular la proporción de la imagen
        const imgAspect = canvasRecortado.width / canvasRecortado.height;
        const pageAspect = pdfWidth / pdfHeight;

        // Calcular tamaño base (ajustado a la hoja)
        let baseWidth, baseHeight;
        if (imgAspect > pageAspect) {
            baseWidth = pdfWidth;
            baseHeight = pdfWidth / imgAspect;
        } else {
            baseHeight = pdfHeight;
            baseWidth = pdfHeight * imgAspect;
        }

        // Aplicar el porcentaje de reducción manual
        const finalWidth = baseWidth * porcentajeReduccion;
        const finalHeight = baseHeight * porcentajeReduccion;

        // Centrar en la hoja
        const xOffset = (pdfWidth - finalWidth) / 2;
        const yOffset = (pdfHeight - finalHeight) / 2;

        const imgData = canvasRecortado.toDataURL('image/jpeg', 0.95);
        
        pdf.addImage(imgData, 'JPEG', xOffset, yOffset, finalWidth, finalHeight);

        pdf.save(`Gantt_BIM_${fIni}_al_${fFin}.pdf`);

    } catch (error) {
        console.error('Error al generar PDF:', error);
        alert('Hubo un error al generar el PDF. Revisa la consola.');
    } finally {
        uiElements.forEach(el => el.style.display = '');
        if (scrollContainer) {
            scrollContainer.style.overflow = '';
            scrollContainer.style.maxHeight = '';
            scrollContainer.style.height = '';
            if (scrollContainer.firstElementChild) {
                scrollContainer.firstElementChild.style.width = '';
                scrollContainer.firstElementChild.style.height = '';
            }
        }
        ganttWrapper.style.overflow = '';
        ganttWrapper.style.width = '';
        ganttWrapper.style.height = '';

        ganttState.iniDesde = estadoOriginal.iniDesde; ganttState.iniHasta = estadoOriginal.iniHasta;
        ganttState.finDesde = estadoOriginal.finDesde; ganttState.finHasta = estadoOriginal.finHasta;
        ganttState.viewMode = estadoOriginal.viewMode;
        ganttState.scrollGuardado = scrollVista;
        
        window.renderView();
        btn.innerHTML = htmlOriginal;
        btn.disabled = false;
        const modal = document.getElementById('modal-export-gantt');
        if (modal) modal.remove();
    }
}


function inicializarGanttParaPDF(tasksData) {
    const container = document.getElementById('gantt-container');
    if (!container) return;

    if (ganttState.currentGantt) {
        ganttState.currentGantt = null;
    }
    container.innerHTML = '';

    // Mapear las tareas para frappe-gantt
    const datosGantt = tasksData.map(t => {
        const estadoClase = (t.estado || '').replace(/\s/g, '-').toLowerCase();
        return {
            id: String(t.id),
            name: t._isPhantom ? '' : (() => {
                const nRep = getReprogramaciones(t.id).length;
                return `${nRep ? `↻×${nRep} ` : ''}${t.codigo_contenedor || ''} ${t.actividad || ''}`;
            })(),
            start: t.start || t.fecha_inicio_programado,
            end: t.end || t.fecha_fin,
            progress: t.progress !== undefined ? t.progress : (t.estado === 'Cerrado' ? 100 : t.estado === 'En proceso' ? 50 : 0),
            dependencies: '',
            custom_class: t._isPhantom ? 'gantt-phantom' : `gantt-bar-${estadoClase}`,
            _estado: t.estado,
            _isPhantom: t._isPhantom
        };
    });

    try {
        ganttState.currentGantt = new Gantt('#gantt-container', datosGantt, {
            view_mode: ganttState.viewMode,
            language: 'es',
            header_height: 50,
            column_width: ganttState.viewMode === 'Day' ? 40 : ganttState.viewMode === 'Week' ? 60 : 100,
            step: 24,
            bar_height: 24,
            bar_corner_radius: 4,
            arrow_curve: 5,
            padding: 18,
            date_format: 'YYYY-MM-DD',
            custom_popup_html: () => '' // Sin popups en el PDF
        });

        // Pintar barras (ignorando las fantasma)
        pintarBarrasPorEstado(tasksData.filter(t => !t._isPhantom));
        sombrearDomingos(ganttState.currentGantt); // solo en vista Día, igual que en pantalla

        // Ocultar visualmente las barras fantasma
        setTimeout(() => {
            document.querySelectorAll('.gantt-phantom').forEach(el => {
                el.style.opacity = '0';
                el.style.pointerEvents = 'none';
            });
        }, 100);

    } catch (err) {
        console.error('Error al crear Gantt para PDF:', err);
    }
}
