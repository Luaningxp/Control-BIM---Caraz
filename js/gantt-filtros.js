// ------------------------------------------------------------------
// FILTROS DEL GANTT (nivel pro)
// Regla: dentro de un filtro con varias opciones marcadas basta con cumplir
// una (O); entre filtros distintos se tienen que cumplir todos (Y).
// Los filtros y las vistas guardadas son personales (localStorage).
// ------------------------------------------------------------------
import { state } from './db.js';
import { escapeHtml, nombreFormateado, semaforo, getCriticidad, hoyLima, sumarDias, lunesDeSemana, fmtDate } from './utils.js';
import { esDiaLaborable } from './roster.js';
import { calcularEstancadas, umbralEstancada } from './flujo.js';
import { TIPOS_REPROGRAMACION } from './reprogramaciones.js';
import { esDeMatriz } from './matriz-restricciones.js';

export const ESTADOS = ['No iniciado', 'En proceso', 'En espera', 'Cerrado'];

export const filtrosVacios = () => ({
    grupos: [], especialidades: [], criticidades: [], origen: '',
    responsables: [], recursos: [], misActividades: false, sinResponsable: false,
    asignacion: '', nRecursos: [],
    reprog: '', reprogMin: '', reprogTipos: [], reprogCausas: [], reprogCuando: '', reprogDesde: '', reprogHasta: '', desvioMin: '',
    estadosOcultos: ['Cerrado'], semaforos: [], estancadas: false, motivosEspera: [],
    fechaAtajo: '', iniDesde: '', iniHasta: '', finDesde: '', finHasta: ''
});

const ATAJOS_FECHA = {
    activas_semana: 'Activas esta semana',
    terminan_semana: 'Terminan esta semana',
    inician_2sem: 'Inician en las próximas 2 semanas',
    lookahead6: 'Lookahead 6 semanas'
};
const CUANDO_REPROG = { semana: 'Esta semana', '4sem': 'Últimas 4 semanas', rango: 'Rango de fechas' };
const SEMAFOROS = ['Vencida', 'Por vencer', 'En plazo', 'Cerrado'];
const CRITICIDADES = ['Muy alto', 'Alto', 'Medio', 'Bajo'];
const N_RECURSOS = { '1': '1 recurso', '2': '2 recursos', '3+': '3 o más' };

// ---------------- Persistencia personal ----------------
const claveUsuario = (base) => `${base}_${state.currentUser?.id || 'anon'}`;
function leerLS(base, defecto) {
    try { const v = localStorage.getItem(claveUsuario(base)); return v ? JSON.parse(v) : defecto; } catch { return defecto; }
}
function escribirLS(base, valor) {
    try { localStorage.setItem(claveUsuario(base), JSON.stringify(valor)); } catch { /* sin almacenamiento */ }
}
export function cargarFiltrosGuardados() {
    const g = leerLS('gantt_filtros_v1', null);
    if (!g || typeof g !== 'object') return null;
    return { f: { ...filtrosVacios(), ...(g.f || {}) }, searchTerms: Array.isArray(g.searchTerms) ? g.searchTerms : [] };
}
export function guardarFiltros(f, searchTerms) { escribirLS('gantt_filtros_v1', { f, searchTerms }); }
export function leerVistas() { const v = leerLS('gantt_vistas_v1', []); return Array.isArray(v) ? v : []; }
export function escribirVistas(v) { escribirLS('gantt_vistas_v1', v); }

// ---------------- Contexto (se calcula una vez por dibujo) ----------------
export function crearContexto(tareas) {
    const hoy = hoyLima();
    const lunes = lunesDeSemana(hoy);
    const domingo = sumarDias(lunes, 6);
    const recursosPor = new Map();
    (state.actividadRecursosCache || []).forEach(r => {
        const k = String(r.pendiente_id);
        if (!recursosPor.has(k)) recursosPor.set(k, new Set());
        if (r.usuario_id) recursosPor.get(k).add(r.usuario_id);
    });
    // Reprogramaciones migradas NO cuentan (igual que el Pareto)
    const reprogPor = new Map();
    (state.reprogramacionesCache || []).forEach(r => {
        if (r.es_migrada) return;
        const k = String(r.pendiente_id);
        if (!reprogPor.has(k)) reprogPor.set(k, []);
        reprogPor.get(k).push({ ...r, _fecha: fechaLima(r.created_at) });
    });
    let estancadas = new Set();
    try {
        estancadas = new Set(calcularEstancadas({
            tareas, manpower: state.manpowerCache || [], recursos: state.actividadRecursosCache,
            esLaborable: esDiaLaborable, hoy, n: umbralEstancada(state.parametrosApp)
        }).map(e => String(e.t.id)));
    } catch (e) { console.warn('Gantt: no se pudieron calcular estancadas', e); }
    return { hoy, lunes, domingo, recursosPor, reprogPor, estancadas, uid: state.currentUser?.id };
}

const fmtLimaFecha = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' });
function fechaLima(ts) { try { return ts ? fmtLimaFecha.format(new Date(ts)) : null; } catch { return null; } }
const diasEntre = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const vacio = (v) => v === '' || v === false || v === null || v === undefined || (Array.isArray(v) && v.length === 0);

function reprogRelevantes(t, f, ctx) {
    let lista = ctx.reprogPor.get(String(t.id)) || [];
    if (f.reprogTipos.length) lista = lista.filter(r => f.reprogTipos.includes(r.tipo));
    if (f.reprogCausas.length) lista = lista.filter(r => f.reprogCausas.includes(String(r.causa_id)));
    if (f.reprogCuando === 'semana') lista = lista.filter(r => r._fecha && r._fecha >= ctx.lunes && r._fecha <= ctx.domingo);
    else if (f.reprogCuando === '4sem') lista = lista.filter(r => r._fecha && r._fecha >= sumarDias(ctx.lunes, -21));
    else if (f.reprogCuando === 'rango') {
        if (f.reprogDesde) lista = lista.filter(r => r._fecha && r._fecha >= f.reprogDesde);
        if (f.reprogHasta) lista = lista.filter(r => r._fecha && r._fecha <= f.reprogHasta);
    }
    return lista;
}

// Cada criterio: claves que usa + prueba. Se evalúa solo si alguna clave está activa.
const CRITERIOS = [
    { id: 'grupos', keys: ['grupos'], test: (t, f) => f.grupos.includes(t.grupo || '__sin__') },
    { id: 'especialidades', keys: ['especialidades'], test: (t, f) => f.especialidades.includes(String(t.especialidad_id)) },
    { id: 'origen', keys: ['origen'], test: (t, f) => f.origen === 'matriz' ? esDeMatriz(t) : !esDeMatriz(t) },
    { id: 'criticidades', keys: ['criticidades'], test: (t, f) => f.criticidades.includes(getCriticidad(t)) },
    { id: 'responsables', keys: ['responsables'], test: (t, f) => f.responsables.includes(t.responsable_id) },
    { id: 'recursos', keys: ['recursos'], test: (t, f, c) => { const s = c.recursosPor.get(String(t.id)); return !!s && f.recursos.some(u => s.has(u)); } },
    { id: 'misActividades', keys: ['misActividades'], test: (t, f, c) => t.responsable_id === c.uid || !!c.recursosPor.get(String(t.id))?.has(c.uid) },
    { id: 'sinResponsable', keys: ['sinResponsable'], test: (t) => !t.responsable_id },
    { id: 'asignacion', keys: ['asignacion'], test: (t, f, c) => { const n = c.recursosPor.get(String(t.id))?.size || 0; return f.asignacion === 'con' ? n > 0 : n === 0; } },
    { id: 'nRecursos', keys: ['nRecursos'], test: (t, f, c) => { const n = c.recursosPor.get(String(t.id))?.size || 0; return f.nRecursos.some(v => v === '3+' ? n >= 3 : n === Number(v)); } },
    {
        id: 'reprog', keys: ['reprog', 'reprogMin', 'reprogTipos', 'reprogCausas', 'reprogCuando', 'reprogDesde', 'reprogHasta'],
        test: (t, f, c) => {
            const total = (c.reprogPor.get(String(t.id)) || []).length;
            if (f.reprog === 'no') return total === 0;
            const n = reprogRelevantes(t, f, c).length;
            const min = Math.max(1, Number(f.reprogMin) || 1);
            return n >= min;
        }
    },
    { id: 'desvio', keys: ['desvioMin'], test: (t, f) => !!(t.fecha_fin && t.fecha_fin_original) && diasEntre(t.fecha_fin_original, t.fecha_fin) >= Math.max(1, Number(f.desvioMin) || 1) },
    { id: 'estadosOcultos', keys: ['estadosOcultos'], test: (t, f) => !f.estadosOcultos.includes(t.estado) },
    { id: 'semaforos', keys: ['semaforos'], test: (t, f) => f.semaforos.includes(semaforo(t)) },
    { id: 'estancadas', keys: ['estancadas'], test: (t, f, c) => c.estancadas.has(String(t.id)) },
    { id: 'motivosEspera', keys: ['motivosEspera'], test: (t, f) => t.estado === 'En espera' && f.motivosEspera.includes(t.motivo_espera_id ? String(t.motivo_espera_id) : '__sin__') },
    {
        id: 'fechaAtajo', keys: ['fechaAtajo'], test: (t, f, c) => {
            const ini = t.fecha_inicio_programado, fin = t.fecha_fin;
            if (!ini || !fin) return false;
            switch (f.fechaAtajo) {
                case 'activas_semana': return ini <= c.domingo && fin >= c.lunes;
                case 'terminan_semana': return fin >= c.lunes && fin <= c.domingo;
                case 'inician_2sem': return ini >= c.hoy && ini <= sumarDias(c.hoy, 13);
                case 'lookahead6': return ini <= sumarDias(c.lunes, 41) && fin >= c.lunes;
                default: return true;
            }
        }
    },
    { id: 'iniDesde', keys: ['iniDesde'], test: (t, f) => !!t.fecha_inicio_programado && t.fecha_inicio_programado >= f.iniDesde },
    { id: 'iniHasta', keys: ['iniHasta'], test: (t, f) => !!t.fecha_inicio_programado && t.fecha_inicio_programado <= f.iniHasta },
    { id: 'finDesde', keys: ['finDesde'], test: (t, f) => !!t.fecha_fin && t.fecha_fin >= f.finDesde },
    { id: 'finHasta', keys: ['finHasta'], test: (t, f) => !!t.fecha_fin && t.fecha_fin <= f.finHasta }
];
const criterioDe = (key) => CRITERIOS.find(c => c.keys.includes(key));
const activo = (crit, f) => crit.id === 'reprog'
    ? !!(f.reprog || f.reprogMin || f.reprogTipos.length || f.reprogCausas.length || f.reprogCuando)
    : crit.keys.some(k => !vacio(f[k]));

export function cumpleFiltros(t, f, ctx, omitirId = null) {
    for (const crit of CRITERIOS) {
        if (crit.id === omitirId || !activo(crit, f)) continue;
        if (!crit.test(t, f, ctx)) return false;
    }
    return true;
}

// Cuántas actividades quedarían al marcar una opción (respetando los demás filtros)
function contador(base, key, valor, f, ctx) {
    const crit = criterioDe(key);
    const fx = { ...f, [key]: Array.isArray(f[key]) ? [valor] : valor };
    if (key === 'estadosOcultos') { // aquí la opción "muestra" un estado
        return base.filter(t => t.estado === valor).length;
    }
    return base.filter(t => crit.test(t, fx, ctx)).length;
}

// ---------------- Opciones de cada filtro ----------------
function opciones(tareasBase) {
    const perfil = (id) => (state.perfilesTodosCache || []).find(p => p.id === id);
    const nombre = (id) => { const p = perfil(id); return p ? nombreFormateado(p) : 'Usuario'; };
    const grupos = [...new Set(tareasBase.map(t => t.grupo || '__sin__'))]
        .sort((a, b) => a === '__sin__' ? 1 : b === '__sin__' ? -1 : a.localeCompare(b, 'es'))
        .map(g => ({ v: g, l: g === '__sin__' ? 'Sin grupo' : g }));
    const espIds = new Set(tareasBase.map(t => String(t.especialidad_id)));
    const especialidades = (state.especialidadesTodasCache || []).filter(e => espIds.has(String(e.id)))
        .map(e => ({ v: String(e.id), l: e.nombre }));
    const respIds = [...new Set(tareasBase.map(t => t.responsable_id).filter(Boolean))];
    const responsables = respIds.map(id => ({ v: id, l: nombre(id) })).sort((a, b) => a.l.localeCompare(b.l, 'es'));
    const idsTareas = new Set(tareasBase.map(t => String(t.id)));
    const recIds = [...new Set((state.actividadRecursosCache || []).filter(r => idsTareas.has(String(r.pendiente_id))).map(r => r.usuario_id).filter(Boolean))];
    const recursos = recIds.map(id => ({ v: id, l: nombre(id) })).sort((a, b) => a.l.localeCompare(b.l, 'es'));
    const causas = (state.causasTodasCache || []).map(c => ({ v: String(c.id), l: c.nombre }));
    return {
        grupos, especialidades, responsables, recursos,
        criticidades: CRITICIDADES.map(v => ({ v, l: v })),
        nRecursos: Object.entries(N_RECURSOS).map(([v, l]) => ({ v, l })),
        reprogTipos: Object.entries(TIPOS_REPROGRAMACION).map(([v, l]) => ({ v, l })),
        reprogCausas: causas,
        motivosEspera: [...causas, { v: '__sin__', l: 'Sin motivo' }],
        semaforos: SEMAFOROS.map(v => ({ v, l: v === 'En plazo' ? 'A tiempo' : v })),
        estadosOcultos: ESTADOS.map(v => ({ v, l: v }))
    };
}

// Registro de opciones por índice (evita meter textos con comillas en onclick)
export let registroOpciones = {};

// ---------------- Fichas de filtros activos ----------------
export function fichasActivas(f, ops) {
    const out = [];
    const etiqueta = (key, v) => (ops[key] || []).find(o => o.v === v)?.l || v;
    const multi = { grupos: 'Grupo', especialidades: 'Especialidad', criticidades: 'Criticidad', responsables: 'Responsable', recursos: 'Recurso', nRecursos: 'Nº recursos', reprogTipos: 'Tipo reprog.', reprogCausas: 'Causa reprog.', semaforos: 'Semáforo', motivosEspera: 'Motivo espera' };
    Object.entries(multi).forEach(([k, nom]) => f[k].forEach(v => out.push({ key: k, v, texto: `${nom}: ${etiqueta(k, v)}` })));
    const def = filtrosVacios().estadosOcultos;
    const ocultosIguales = f.estadosOcultos.length === def.length && def.every(e => f.estadosOcultos.includes(e));
    if (!ocultosIguales) out.push({ key: 'estadosOcultos', v: null, texto: f.estadosOcultos.length ? `Ocultos: ${f.estadosOcultos.join(', ')}` : 'Todos los estados' });
    if (f.misActividades) out.push({ key: 'misActividades', texto: 'Mis actividades' });
    if (f.sinResponsable) out.push({ key: 'sinResponsable', texto: 'Sin responsable' });
    if (f.asignacion) out.push({ key: 'asignacion', texto: f.asignacion === 'con' ? 'Con recursos' : 'Sin recursos' });
    if (f.reprog) out.push({ key: 'reprog', texto: f.reprog === 'no' ? 'Nunca reprogramadas' : 'Reprogramadas' });
    if (f.reprogMin) out.push({ key: 'reprogMin', texto: `Reprogramadas ≥ ${f.reprogMin} veces` });
    if (f.reprogCuando) out.push({ key: 'reprogCuando', texto: `Reprogramadas: ${f.reprogCuando === 'rango' ? `${f.reprogDesde ? fmtDate(f.reprogDesde) : '…'} – ${f.reprogHasta ? fmtDate(f.reprogHasta) : '…'}` : CUANDO_REPROG[f.reprogCuando]}` });
    if (f.desvioMin) out.push({ key: 'desvioMin', texto: `Desvío línea base ≥ ${f.desvioMin} d` });
    if (f.origen) out.push({ key: 'origen', texto: f.origen === 'matriz' ? 'Origen: matriz (MR)' : 'Origen: creadas en la app' });
    if (f.estancadas) out.push({ key: 'estancadas', texto: 'Estancadas' });
    if (f.fechaAtajo) out.push({ key: 'fechaAtajo', texto: ATAJOS_FECHA[f.fechaAtajo] });
    if (f.iniDesde) out.push({ key: 'iniDesde', texto: `Inicio ≥ ${fmtDate(f.iniDesde)}` });
    if (f.iniHasta) out.push({ key: 'iniHasta', texto: `Inicio ≤ ${fmtDate(f.iniHasta)}` });
    if (f.finDesde) out.push({ key: 'finDesde', texto: `Fin ≥ ${fmtDate(f.finDesde)}` });
    if (f.finHasta) out.push({ key: 'finHasta', texto: `Fin ≤ ${fmtDate(f.finHasta)}` });
    return out;
}

// ---------------- Ayuda "?" (al pasar el mouse o al tocar) ----------------
// summary/details: el clic en el "?" no debe abrir ni cerrar la sección
export const ayuda = (html, clase = '') => `<span class="gf-ayuda ${clase}" tabindex="0" onclick="event.preventDefault(); event.stopPropagation()">?<span class="gf-ayuda-txt">${html}</span></span>`;

export const AYUDA_GENERAL = `<b>Cómo filtrar el Gantt</b>
<ul>
<li>Abre <b>Filtros</b> y marca lo que quieras ver. Cada número indica cuántas actividades quedarían.</li>
<li>Varias opciones en un mismo filtro: basta con cumplir <b>una (O)</b>. Ej.: grupo NODs o Procuras.</li>
<li>Filtros distintos se suman: se cumplen <b>todos (Y)</b>. Ej.: Sin recursos y Activas esta semana.</li>
<li>El buscador también se suma: palabras (Y), "frase exacta", -excluir; con <b>+ O</b> o Enter guardas otra búsqueda alternativa.</li>
<li>Las fichas sobre el Gantt muestran lo aplicado; la <b>×</b> quita cada una.</li>
<li><b>Vistas guardadas</b>: pon un nombre y guarda la combinación para usarla luego con un clic (solo en tu navegador).</li>
<li>Tus filtros se recuerdan al recargar, y el PDF exporta lo filtrado con su leyenda.</li>
</ul>`;

const AYUDAS = {
    'Fechas': `<b>Atajos</b> (semana de lunes a domingo):<ul>
<li><b>Activas esta semana</b>: su barra toca la semana en curso.</li>
<li><b>Terminan esta semana</b>: fecha fin dentro de la semana.</li>
<li><b>Inician en 2 semanas</b>: inicio entre hoy y 13 días más.</li>
<li><b>Lookahead 6 semanas</b>: activas desde el lunes actual hasta 6 semanas adelante.</li></ul>
Los rangos de inicio y fin se suman al atajo. Deja un extremo vacío para no limitarlo.`,
    'Personas': `<ul><li><b>Mis actividades</b>: donde eres responsable o recurso.</li>
<li><b>Responsable</b> y <b>Recursos</b>: marca una o varias personas (basta con una).</li>
<li>Si marcas responsable y recurso a la vez, se tienen que cumplir los dos.</li></ul>`,
    'Asignación de recursos': `<ul><li><b>Con recursos</b>: tiene al menos un modelador asignado como recurso.</li>
<li><b>Sin recursos</b>: nadie asignado además del responsable (útil para repartir trabajo).</li>
<li><b>Cantidad</b>: 1, 2 o 3 o más recursos.</li></ul>El responsable no cuenta como recurso.`,
    'Reprogramación': `<ul><li><b>Reprogramadas</b>: con al menos un cambio de fechas registrado. <b>Nunca</b>: sin ninguno.</li>
<li><b>Al menos N veces</b>, <b>Tipo</b>, <b>Causa</b> y <b>Cuándo</b> se combinan: cuenta solo las reprogramaciones que cumplen todo eso.</li>
<li><b>Desviadas de la línea base</b>: fecha fin actual N días o más después de la fecha fin original.</li></ul>
Las reprogramaciones migradas no cuentan.`,
    'Estado y salud': `<ul><li><b>Ocultar estados</b>: marca lo que NO quieres ver (Cerrado viene oculto).</li>
<li><b>Semáforo</b>: vencida, por vencer (7 días o menos) o a tiempo.</li>
<li><b>Estancadas</b>: misma regla de Restricciones (sin horas en Manpower los últimos días laborables).</li>
<li><b>En espera por motivo</b>: solo actividades En espera con ese motivo.</li></ul>`,
    'Clasificación': `Filtra por <b>grupo</b>, <b>especialidad</b>, <b>criticidad</b> u <b>origen</b> (MR = vino de la matriz de restricciones). Marca varias opciones para ver cualquiera de ellas.`
};

// ---------------- Panel ----------------
export function htmlPanel(f, tareasBase, ctx, abierto) {
    const ops = opciones(tareasBase);
    registroOpciones = ops;
    // Base por criterio (todas las demás condiciones aplicadas) para los contadores
    const baseCache = {};
    const baseDe = (key) => {
        const id = criterioDe(key).id;
        if (!baseCache[id]) baseCache[id] = tareasBase.filter(t => cumpleFiltros(t, f, ctx, id));
        return baseCache[id];
    };

    const lista = (key, { alto = false, invertido = false } = {}) => {
        const base = baseDe(key);
        const items = ops[key] || [];
        if (!items.length) return '<p class="text-slate-400 italic">Sin opciones</p>';
        return `<div class="space-y-1 ${alto ? 'max-h-40 overflow-y-auto pr-1' : ''} bg-slate-50 p-2 rounded-lg border border-slate-200">
            ${items.map((o, i) => {
                const n = contador(base, key, o.v, f, ctx);
                const marcado = f[key].includes(o.v);
                return `<label class="flex items-center gap-2 cursor-pointer ${n === 0 && !marcado ? 'opacity-50' : ''}">
                    <input type="checkbox" class="rounded ${invertido ? 'text-red-600' : 'text-sky-600'}" ${marcado ? 'checked' : ''} onchange="window.ganttToggleOpcion('${key}', ${i}, this.checked)">
                    <span class="flex-1 text-slate-700 truncate" title="${escapeHtml(o.l)}">${escapeHtml(o.l)}</span>
                    <span class="text-[10px] text-slate-400 tabular-nums">${n}</span>
                </label>`;
            }).join('')}
        </div>`;
    };
    const radios = (key, opcionesR) => {
        const base = baseDe(key);
        return `<div class="flex flex-wrap gap-1">${opcionesR.map(([v, l]) => {
            const n = v ? contador(base, key, v, f, ctx) : base.length;
            const sel = f[key] === v;
            return `<button type="button" onclick="window.ganttSetFiltro('${key}', '${v}')" class="px-2 py-1 rounded-full border text-[11px] ${sel ? 'bg-sky-600 text-white border-sky-600' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'}">${l} <span class="${sel ? 'text-sky-100' : 'text-slate-400'}">${n}</span></button>`;
        }).join('')}</div>`;
    };
    const check = (key, texto) => {
        const n = contador(baseDe(key), key, true, f, ctx);
        return `<label class="flex items-center gap-2 cursor-pointer"><input type="checkbox" class="rounded text-sky-600" ${f[key] ? 'checked' : ''} onchange="window.ganttSetFiltro('${key}', this.checked)"><span class="flex-1 text-slate-700">${texto}</span><span class="text-[10px] text-slate-400">${n}</span></label>`;
    };
    const fecha = (key) => `<input type="date" class="inp" value="${f[key] || ''}" onchange="window.ganttSetFiltro('${key}', this.value)">`;
    const numero = (key, ph) => `<input type="number" min="1" step="1" class="inp" placeholder="${ph}" value="${f[key] || ''}" onchange="window.ganttSetFiltro('${key}', this.value)">`;
    const seccion = (titulo, icono, cuerpo, keys) => {
        const n = keys.filter(k => !vacio(f[k]) && !(k === 'estadosOcultos')).length;
        return `<details class="border-t border-slate-200 pt-3" ${abierto.has(titulo) || n ? 'open' : ''} ontoggle="window.ganttSeccionToggle('${titulo}', this.open)">
            <summary class="cursor-pointer font-bold text-slate-700 flex items-center gap-2 select-none"><i class="fa-solid ${icono} text-slate-400 w-4"></i>${titulo}${n ? `<span class="bg-sky-600 text-white rounded-full px-1.5 text-[10px]">${n}</span>` : ''}${AYUDAS[titulo] ? ayuda(AYUDAS[titulo]) : ''}</summary>
            <div class="mt-3 space-y-3">${cuerpo}</div>
        </details>`;
    };
    const etq = (t) => `<label class="block font-semibold text-slate-600 mb-1">${t}</label>`;
    const vistas = leerVistas();

    return `
        <div class="p-4 border-b border-slate-200 flex justify-between items-center bg-slate-50 sticky top-0 z-10">
            <h3 class="font-bold text-sm text-slate-800 flex items-center gap-2">Filtros del Gantt ${ayuda(AYUDA_GENERAL)}</h3>
            <button onclick="window.toggleGanttFilterDrawer()" class="text-slate-400 hover:text-slate-700"><i class="fa-solid fa-xmark text-lg"></i></button>
        </div>
        <div class="p-4 space-y-3 text-xs">
            <p class="text-[11px] text-slate-500 leading-snug">Varias opciones en un mismo filtro: basta con una (O). Filtros distintos: se cumplen todos (Y). El número indica cuántas actividades quedarían.</p>
            <div>
                <div class="gf-fila flex items-center gap-2 mb-1"><span class="font-semibold text-slate-600"><i class="fa-solid fa-bookmark mr-1 text-slate-400"></i>Vistas guardadas</span>${ayuda('Guarda la combinación actual de filtros y búsqueda con un nombre. Clic en el nombre para aplicarla; el tacho la borra. Si repites un nombre, se reemplaza. Se guardan solo en este navegador.')}</div>
                <div class="space-y-1">
                    ${vistas.length ? vistas.map((v, i) => `<div class="flex items-center gap-1">
                        <button type="button" onclick="window.ganttAplicarVista(${i})" class="flex-1 text-left px-2 py-1 rounded border border-slate-200 hover:bg-sky-50 hover:border-sky-300 truncate" title="Aplicar">${escapeHtml(v.nombre)}</button>
                        <button type="button" onclick="window.ganttBorrarVista(${i})" class="px-1.5 py-1 text-slate-400 hover:text-red-600" title="Borrar vista"><i class="fa-solid fa-trash-can"></i></button>
                    </div>`).join('') : '<p class="text-slate-400 italic">Aún no tienes vistas guardadas.</p>'}
                    <div class="flex gap-1 pt-1">
                        <input id="gantt-vista-nombre" type="text" maxlength="60" class="inp flex-1" placeholder="Nombre (ej. Sin recursos esta semana)">
                        <button type="button" onclick="window.ganttGuardarVista()" class="px-2 py-1 bg-sky-600 text-white rounded font-semibold whitespace-nowrap"><i class="fa-solid fa-floppy-disk mr-1"></i>Guardar</button>
                    </div>
                </div>
            </div>
            ${seccion('Fechas', 'fa-calendar-days', `
                <div>${etq('Atajos')}${radios('fechaAtajo', [['', 'Todas'], ...Object.entries(ATAJOS_FECHA)])}</div>
                <div>${etq('Inicio programado')}<div class="grid grid-cols-2 gap-2">${fecha('iniDesde')}${fecha('iniHasta')}</div></div>
                <div>${etq('Fecha fin')}<div class="grid grid-cols-2 gap-2">${fecha('finDesde')}${fecha('finHasta')}</div></div>
            `, ['fechaAtajo', 'iniDesde', 'iniHasta', 'finDesde', 'finHasta'])}
            ${seccion('Personas', 'fa-users', `
                ${check('misActividades', 'Mis actividades (responsable o recurso)')}
                ${check('sinResponsable', 'Sin responsable')}
                <div>${etq('Responsable')}${lista('responsables', { alto: true })}</div>
                <div>${etq('Recursos (modeladores)')}${lista('recursos', { alto: true })}</div>
            `, ['misActividades', 'sinResponsable', 'responsables', 'recursos'])}
            ${seccion('Asignación de recursos', 'fa-user-plus', `
                ${radios('asignacion', [['', 'Todas'], ['con', 'Con recursos'], ['sin', 'Sin recursos']])}
                <div>${etq('Cantidad de recursos')}${lista('nRecursos')}</div>
                <p class="text-[10px] text-slate-400">El responsable no cuenta como recurso.</p>
            `, ['asignacion', 'nRecursos'])}
            ${seccion('Reprogramación', 'fa-rotate', `
                ${radios('reprog', [['', 'Todas'], ['si', 'Reprogramadas'], ['no', 'Nunca reprogramadas']])}
                <div>${etq('Reprogramadas al menos (veces)')}${numero('reprogMin', 'Ej. 2')}</div>
                <div>${etq('Tipo')}${lista('reprogTipos')}</div>
                <div>${etq('Causa')}${lista('reprogCausas', { alto: true })}</div>
                <div>${etq('¿Cuándo se reprogramó?')}${radios('reprogCuando', [['', 'Siempre'], ...Object.entries(CUANDO_REPROG)])}
                    ${f.reprogCuando === 'rango' ? `<div class="grid grid-cols-2 gap-2 mt-2">${fecha('reprogDesde')}${fecha('reprogHasta')}</div>` : ''}</div>
                <div>${etq('Desviadas de la línea base (días, fin actual vs fin original)')}${numero('desvioMin', 'Ej. 5')}</div>
                <p class="text-[10px] text-slate-400">Las reprogramaciones migradas no cuentan.</p>
            `, ['reprog', 'reprogMin', 'reprogTipos', 'reprogCausas', 'reprogCuando', 'desvioMin'])}
            ${seccion('Estado y salud', 'fa-heart-pulse', `
                <div>${etq('Ocultar estados')}${lista('estadosOcultos', { invertido: true })}</div>
                <div>${etq('Semáforo')}${lista('semaforos')}</div>
                ${check('estancadas', `Estancadas (sin horas en ${umbralEstancada(state.parametrosApp)} días laborables)`)}
                <div>${etq('En espera por motivo')}${lista('motivosEspera', { alto: true })}</div>
            `, ['semaforos', 'estancadas', 'motivosEspera'])}
            ${seccion('Clasificación', 'fa-layer-group', `
                <div>${etq('Grupo')}${lista('grupos', { alto: true })}</div>
                <div>${etq('Especialidad')}${lista('especialidades', { alto: true })}</div>
                <div>${etq('Criticidad')}${lista('criticidades')}</div>
                <div>${etq('Origen')}${radios('origen', [['', 'Todas'], ['matriz', 'Matriz (MR)'], ['app', 'Creadas en la app']])}</div>
            `, ['grupos', 'especialidades', 'criticidades', 'origen'])}
            <div class="border-t border-slate-200 pt-4">
                <button onclick="window.clearGanttFilters()" class="w-full px-3 py-2 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-50"><i class="fa-solid fa-eraser mr-1"></i> Limpiar filtros</button>
            </div>
        </div>`;
}

export function opcionesParaFichas(tareasBase) { return opciones(tareasBase); }
