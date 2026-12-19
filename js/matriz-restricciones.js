// =====================================================================
// IMPORTAR MATRIZ DE RESTRICCIONES (Excel de Oficina Técnica, hoja "Consolidado")
// Requiere sql/030_matriz_restricciones.sql (columnas matriz_* en pendientes_bim).
//
// Reglas (definidas con el usuario, 2026-12-19):
// - Se importan solo filas con Área General = BIM y Estado distinto de Cumplido.
// - Clave de la fila = Clasificación + N° (el N° se repite entre clasificaciones).
// - Nueva: actividad = Descripción, nota = Comentarios (después de la marca
//   "Matriz de restricciones:"), fin = Fecha compromiso actual (vacía = sin fecha),
//   responsable = BIM Manager, estado Pendiente/vacío -> No iniciado,
//   En proceso -> En proceso, grupo según Clasificación, especialidad según
//   Especialidad. Inicio programado y subcontrata NO se llenan (son manuales).
// - Ya existe: solo se reemplaza lo que va después de la marca en la nota.
//   Si la fecha compromiso cambió, se pide la causa (ventana de reprogramación)
//   o se omite. Fecha vacía en el Excel = no se toca. El estado no se toca.
// - Alertas: renumeración (misma actividad con otro N°), mismo N° con
//   descripción muy distinta, y posibles duplicados con actividades creadas a mano.
// - Archivadas se omiten. Filas que desaparecen de la matriz: no pasa nada.
// - Importan admin, coordinador y supervisor.
// - Todo se lee en el navegador: el Excel no se sube a ningún lado.
// =====================================================================
import { supabaseClient, state, fetchAll } from './db.js';
import { escapeHtml, toast, fmtDate, fechaEnRango } from './utils.js';
import { detectarReprogramacion, pedirMotivoReprogramacion, registrarReprogramacion, fijarLineaBasePlanificacion } from './reprogramaciones.js';

export const MARCA_MATRIZ = 'Matriz de restricciones:';

// Similitud para las alertas (0 a 1, coeficiente de Dice sobre palabras)
const UMBRAL_MISMA = 0.5;       // mismo N°: por debajo = "descripción muy distinta"
const UMBRAL_RENUMERADA = 0.8;  // otro N°, misma clasificación: por encima = posible renumeración
const UMBRAL_DUPLICADO = 0.6;   // actividades creadas a mano: por encima = posible duplicado

const GRUPO_POR_CLASIFICACION = {
    'EVENTOS COMPENSABLES': 'EVENTOS COMPENSABLES',
    'PROCURA': 'PROCURAS',
    'PROCURAS': 'PROCURAS',
    'RFC': 'DISEÑO - RFCS Y REDISEÑOS',
    'RFCS': 'DISEÑO - RFCS Y REDISEÑOS',
    'NODS': 'DISEÑO - NODS',
    'NOD': 'DISEÑO - NODS'
};

// Texto de la columna Especialidad -> nombre del catálogo de especialidades
const ESPECIALIDAD_POR_TEXTO = {
    'IISS': 'IISS', 'IIEE': 'IIEE', 'IIMM': 'IIMM', 'TIC': 'TIC', 'BIM': 'BIM',
    'ARQ': 'ARQ', 'ARQUITECTURA': 'ARQ',
    'EST': 'EST', 'ESTRUCTURA': 'EST', 'ESTRUCTURAS': 'EST',
    'EQP': 'EQP', 'EQUIPAMIENTO': 'EQP', 'EQUIPAMIENTO MEDICO': 'EQP',
    'COMUNICACIONES': 'TIC', 'LS': 'LS', 'TP': 'TP',
    'SANITARIAS': 'IISS', 'ELECTRICAS': 'IIEE', 'MECANICAS': 'IIMM'
};

// ---------- utilidades de texto ----------
const sinTildes = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const norm = (s) => sinTildes(s).toUpperCase().replace(/\s+/g, ' ').trim();
const normCabecera = (s) => sinTildes(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
const claveFila = (clasif, numero) => `${norm(clasif)}#${String(numero ?? '').trim()}`;

function palabras(s) {
    return new Set(sinTildes(s).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
}
export function similitud(a, b) {
    if (!a || !b) return 0;
    if (norm(a) === norm(b)) return 1;
    const A = palabras(a), B = palabras(b);
    if (!A.size || !B.size) return 0;
    let comunes = 0;
    A.forEach(w => { if (B.has(w)) comunes++; });
    return (2 * comunes) / (A.size + B.size);
}

// Nota de la app: lo escrito ANTES de la marca se conserva; lo de después = Comentarios del Excel
export function unirNota(notaApp, comentarios) {
    const nota = String(notaApp || '');
    const i = nota.indexOf(MARCA_MATRIZ);
    const manual = (i >= 0 ? nota.slice(0, i) : nota).trimEnd();
    const com = String(comentarios || '').trim();
    const seccion = com ? `${MARCA_MATRIZ}\n${com}` : '';
    const final = [manual, seccion].filter(Boolean).join('\n\n');
    return final || null;
}

// Fecha de una celda (número de serie de Excel, Date o texto) -> 'AAAA-MM-DD'
function leerFecha(v) {
    if (v === null || v === undefined || v === '') return { iso: null };
    let y, m, d;
    if (typeof v === 'number') {
        const p = window.XLSX?.SSF?.parse_date_code(v);
        if (!p) return { iso: null, invalida: String(v) };
        y = p.y; m = p.m; d = p.d;
    } else if (v instanceof Date) {
        y = v.getFullYear(); m = v.getMonth() + 1; d = v.getDate();
    } else {
        const s = String(v).trim();
        if (!s) return { iso: null };
        let r = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
        if (r) { d = +r[1]; m = +r[2]; y = +r[3]; if (y < 100) y += 2000; }
        else if ((r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +r[1]; m = +r[2]; d = +r[3]; }
        else return { iso: null, invalida: s };
    }
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (!fechaEnRango(iso)) return { iso: null, invalida: iso };
    return { iso };
}

// ---------- lectura del Excel ----------
const CABECERAS = {
    numero: ['N', 'NO', 'NRO', 'NUMERO'],
    clasificacion: ['CLASIFICACION'],
    area: ['AREAGENERAL'],
    especialidad: ['ESPECIALIDAD'],
    descripcion: ['DESCRIPCION'],
    fechaActual: ['FECHACOMPROMISOACTUAL'],
    estado: ['ESTADO'],
    comentarios: ['COMENTARIOS']
};

function buscarCabecera(filas) {
    for (let r = 0; r < Math.min(filas.length, 30); r++) {
        const fila = (filas[r] || []).map(normCabecera);
        const col = {};
        for (const [k, nombres] of Object.entries(CABECERAS)) {
            col[k] = fila.findIndex(c => nombres.includes(c));
        }
        if (col.numero >= 0 && col.clasificacion >= 0 && col.descripcion >= 0 && col.area >= 0 && col.estado >= 0) {
            return { fila: r, col };
        }
    }
    return null;
}

export function leerMatriz(wb) {
    const XLSX = window.XLSX;
    const nombres = [...wb.SheetNames].sort((a, b) => (norm(b) === 'CONSOLIDADO') - (norm(a) === 'CONSOLIDADO'));
    for (const nombre of nombres) {
        const ws = wb.Sheets[nombre];
        if (!ws || !ws['!ref']) continue;
        const rango = XLSX.utils.decode_range(ws['!ref']);
        rango.s.r = 0; rango.s.c = 0;
        rango.e.c = Math.min(rango.e.c, 60); // la hoja trae miles de columnas vacías
        const filas = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, range: rango });
        const cab = buscarCabecera(filas);
        if (!cab) continue;
        const c = cab.col;
        const val = (row, k) => c[k] >= 0 ? row[c[k]] : null;
        const out = [];
        for (let r = cab.fila + 1; r < filas.length; r++) {
            const row = filas[r] || [];
            const texto = (k) => String(val(row, k) ?? '').replace(/\r\n?/g, '\n').trim();
            const desc = texto('descripcion');
            const numeroRaw = val(row, 'numero');
            const numero = numeroRaw === null || numeroRaw === undefined ? '' :
                (typeof numeroRaw === 'number' ? String(Math.round(numeroRaw)) : String(numeroRaw).trim());
            if (!desc && !numero) continue;
            const f = leerFecha(val(row, 'fechaActual'));
            out.push({
                fila: r + 1,
                numero,
                clasificacion: String(val(row, 'clasificacion') ?? '').trim(),
                area: String(val(row, 'area') ?? '').trim(),
                especialidad: String(val(row, 'especialidad') ?? '').trim(),
                descripcion: desc,
                fechaActual: f.iso,
                fechaInvalida: f.invalida || null,
                estado: String(val(row, 'estado') ?? '').trim(),
                comentarios: texto('comentarios')
            });
        }
        return { hoja: nombre, filas: out };
    }
    return null;
}

// ---------- reglas de mapeo ----------
function especialidadId(texto) {
    const cat = state.especialidadesCache || [];
    const porNombre = new Map(cat.map(e => [norm(e.nombre), e.id]));
    const general = porNombre.get('GENERAL') || null;
    // "BIM / IIEE" -> IIEE ; "BIM / IIMM IIEE" -> IIMM ; "BIM" -> BIM
    const partes = norm(texto).split('/').map(p => p.trim()).filter(Boolean);
    const sinBim = partes.filter(p => p !== 'BIM');
    const candidato = (sinBim[0] || partes[0] || '');
    const opciones = [candidato, candidato.replace(/\./g, ''), ...candidato.replace(/\./g, '').split(' ')];
    for (const o of opciones) {
        const n = ESPECIALIDAD_POR_TEXTO[o] || o;
        if (porNombre.has(n)) return porNombre.get(n);
    }
    return general;
}

function grupoDe(clasificacion) {
    const destino = GRUPO_POR_CLASIFICACION[norm(clasificacion)];
    if (!destino) return null;
    const g = (state.gruposCache || []).find(x => norm(x.nombre) === norm(destino));
    return g ? g.nombre : null;
}

const estadoInicial = (estadoExcel) => norm(estadoExcel) === 'EN PROCESO' ? 'En proceso' : 'No iniciado';

function bimManager() {
    return (state.perfilesCache || []).find(p => norm(p.cargo) === 'BIM MANAGER') || null;
}

// ---------- análisis (sin guardar nada) ----------
export function analizarMatriz(filasExcel, tareas) {
    const omitidas = [];
    const filas = [];
    const vistas = new Map();
    for (const f of filasExcel) {
        if (norm(f.area) !== 'BIM') continue;
        if (norm(f.estado) === 'CUMPLIDO') continue;
        if (!f.descripcion) { omitidas.push({ f, motivo: 'Fila sin descripción' }); continue; }
        if (!f.numero || !f.clasificacion) { omitidas.push({ f, motivo: 'Fila sin N° o sin clasificación' }); continue; }
        const k = claveFila(f.clasificacion, f.numero);
        if (vistas.has(k)) { omitidas.push({ f, motivo: `N° repetido en la matriz (igual que la fila ${vistas.get(k)})` }); continue; }
        vistas.set(k, f.fila);
        filas.push({ f, clave: k, t: null, decision: null, avisos: [] });
    }

    const vinculadas = tareas.filter(t => t.matriz_numero && t.matriz_clasificacion);
    const porClave = new Map(vinculadas.map(t => [claveFila(t.matriz_clasificacion, t.matriz_numero), t]));
    const descDe = (t) => t.matriz_descripcion || t.actividad;
    const tomadas = new Set();

    // 1) Mismo N° y misma clasificación con descripción parecida -> misma actividad
    const distintas = [];
    for (const e of filas) {
        const t = porClave.get(e.clave);
        if (!t) continue;
        if (t.archivada_en) { e.omitir = 'La actividad está archivada en la app'; e.t = t; tomadas.add(t.id); continue; }
        if (similitud(e.f.descripcion, descDe(t)) >= UMBRAL_MISMA) { e.t = t; tomadas.add(t.id); }
        else distintas.push({ e, t });
    }

    // 2) Sin pareja: ¿se renumeró? (misma clasificación, otro N°, descripción casi igual)
    for (const e of filas) {
        if (e.t || e.omitir) continue;
        let mejor = null, sMejor = 0;
        for (const t of vinculadas) {
            if (t.archivada_en || tomadas.has(t.id)) continue;
            if (norm(t.matriz_clasificacion) !== norm(e.f.clasificacion)) continue;
            const s = similitud(e.f.descripcion, descDe(t));
            if (s >= UMBRAL_RENUMERADA && s > sMejor) { mejor = t; sMejor = s; }
        }
        if (mejor) {
            tomadas.add(mejor.id);
            e.decision = { tipo: 'renumeracion', t: mejor, eleccion: 'renumerada' };
        }
    }

    // 3) Mismo N° con descripción muy distinta (y la actividad no se fue a otro N°)
    for (const { e, t } of distintas) {
        if (e.decision) continue;
        if (tomadas.has(t.id)) {
            e.avisos.push(`El N° ${e.f.numero} lo tenía "${t.actividad}", que ahora aparece con otro N°.`);
            continue;
        }
        tomadas.add(t.id);
        e.decision = { tipo: 'descripcion', t, eleccion: 'misma' };
    }

    // 4) Sin pareja: posibles duplicados con actividades creadas a mano (sin vínculo)
    const sueltas = tareas.filter(t => !t.archivada_en && !t.matriz_numero);
    for (const e of filas) {
        if (e.t || e.omitir || e.decision) continue;
        const cands = sueltas
            .map(t => ({ t, s: similitud(e.f.descripcion, t.actividad) }))
            .filter(x => x.s >= UMBRAL_DUPLICADO)
            .sort((a, b) => b.s - a.s)
            .slice(0, 3);
        if (cands.length) {
            e.decision = { tipo: 'vincular', cands, eleccion: cands[0].s >= 0.85 ? String(cands[0].t.id) : 'nueva' };
        }
    }

    return { filas, omitidas };
}

// Qué pasará con una fila según las decisiones tomadas
function resolver(e) {
    if (e.omitir) return { modo: 'omitir', motivo: e.omitir };
    const d = e.decision;
    if (!d) return e.t ? { modo: 'actualizar', t: e.t } : { modo: 'crear' };
    if (d.tipo === 'renumeracion') return d.eleccion === 'renumerada' ? { modo: 'actualizar', t: d.t, renumerar: true } : { modo: 'crear' };
    if (d.tipo === 'descripcion') return d.eleccion === 'misma' ? { modo: 'actualizar', t: d.t } : { modo: 'crear', desvincular: d.t };
    if (d.tipo === 'vincular') {
        if (d.eleccion === 'nueva') return { modo: 'crear' };
        const c = d.cands.find(x => String(x.t.id) === d.eleccion);
        return c ? { modo: 'actualizar', t: c.t, vincular: true } : { modo: 'crear' };
    }
    return { modo: 'crear' };
}

function cambiosDe(e, r) {
    const t = r.t;
    const notaNueva = unirNota(t.nota, e.f.comentarios);
    const cambiaNota = (notaNueva || '') !== (t.nota || '');
    let fecha = null;
    if (e.f.fechaActual && e.f.fechaActual !== t.fecha_fin) {
        if (t.estado === 'Cerrado') fecha = { tipo: 'cerrada' };
        else if (!t.fecha_fin) fecha = { tipo: 'planificar', nueva: e.f.fechaActual };
        else fecha = { tipo: 'reprogramar', anterior: t.fecha_fin, nueva: e.f.fechaActual };
    }
    return { notaNueva, cambiaNota, fecha };
}

// ---------- interfaz ----------
export function puedeImportarMatriz() {
    return !!(state.isAdmin || state.isCoordinador || state.isSupervisor);
}

window.importarMatrizRestricciones = function () {
    if (!puedeImportarMatriz()) { toast('Solo administradores, coordinador y supervisores importan la matriz.'); return; }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.xlsx,.xlsm,.xls';
    input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        toast('Leyendo la matriz…');
        try {
            const wb = window.XLSX.read(await file.arrayBuffer(), { type: 'array' });
            const datos = leerMatriz(wb);
            if (!datos) { alert('No se encontró la tabla de la matriz: hace falta una fila de encabezados con N°, Clasificación, Área General, Descripción y Estado (hoja "Consolidado").'); return; }
            if (!bimManager()) { alert('No hay ningún usuario con cargo "BIM Manager": es el responsable de las actividades importadas. Asígnalo en Configuración > Usuarios.'); return; }
            const analisis = analizarMatriz(datos.filas, state.tasksTodasCache || []);
            mostrarVistaPrevia(file.name, datos, analisis);
        } catch (err) {
            console.error(err);
            alert('No se pudo leer el Excel: ' + err.message);
        }
    };
    input.click();
};

const celdaDesc = (txt, max = 90) => {
    const s = String(txt || '');
    return `<span title="${escapeHtml(s)}">${escapeHtml(s.length > max ? s.slice(0, max) + '…' : s)}</span>`;
};
const refFila = (f) => `<span class="whitespace-nowrap font-mono text-[10px] text-slate-500 dark:text-slate-400">${escapeHtml(f.clasificacion)} · N° ${escapeHtml(f.numero)}</span>`;
const codigo = (t) => `<span class="font-mono text-[10px] text-slate-500">${escapeHtml(t.codigo_contenedor || '#' + t.id)}</span>`;

function htmlDecision(e, i) {
    const d = e.decision;
    const radio = (valor, texto) => `
        <label class="flex items-start gap-2 cursor-pointer">
            <input type="radio" name="mr-dec-${i}" value="${escapeHtml(valor)}" ${d.eleccion === valor ? 'checked' : ''} data-dec="${i}" class="mt-0.5">
            <span>${texto}</span>
        </label>`;
    let titulo, cuerpo;
    if (d.tipo === 'renumeracion') {
        titulo = `¿Se renumeró o es una actividad nueva? (${escapeHtml(d.t.matriz_numero)} → ${escapeHtml(e.f.numero)})`;
        cuerpo = `
            <div class="text-slate-600 dark:text-slate-300">En la app: ${codigo(d.t)} ${escapeHtml(d.t.matriz_clasificacion)} · N° ${escapeHtml(d.t.matriz_numero)} — ${celdaDesc(d.t.actividad)}</div>
            <div class="text-slate-600 dark:text-slate-300">En la matriz: ${refFila(e.f)} — ${celdaDesc(e.f.descripcion)}</div>
            <div class="flex flex-col gap-1 pt-1">
                ${radio('renumerada', `<b>Renumerada:</b> es la misma actividad, pasa al N° ${escapeHtml(e.f.numero)}`)}
                ${radio('nueva', '<b>Nueva:</b> crear otra actividad')}
            </div>`;
    } else if (d.tipo === 'descripcion') {
        titulo = `Mismo N° con descripción muy distinta (${escapeHtml(e.f.clasificacion)} · N° ${escapeHtml(e.f.numero)})`;
        cuerpo = `
            <div class="text-slate-600 dark:text-slate-300">En la app: ${codigo(d.t)} ${celdaDesc(d.t.matriz_descripcion || d.t.actividad)}</div>
            <div class="text-slate-600 dark:text-slate-300">En la matriz: ${celdaDesc(e.f.descripcion)}</div>
            <div class="flex flex-col gap-1 pt-1">
                ${radio('misma', '<b>Es la misma:</b> actualizar esa actividad')}
                ${radio('nueva', '<b>Reutilizaron el N°:</b> crear una actividad nueva (la anterior queda desvinculada de la matriz)')}
            </div>`;
    } else {
        titulo = `¿Ya existe en la app? (${escapeHtml(e.f.clasificacion)} · N° ${escapeHtml(e.f.numero)})`;
        cuerpo = `
            <div class="text-slate-600 dark:text-slate-300">En la matriz: ${celdaDesc(e.f.descripcion)}</div>
            <div class="flex flex-col gap-1 pt-1">
                ${d.cands.map(c => radio(String(c.t.id), `<b>Vincular con</b> ${codigo(c.t)} ${celdaDesc(c.t.actividad)} <span class="text-[10px] text-slate-400">(${Math.round(c.s * 100)}% parecida)</span>`)).join('')}
                ${radio('nueva', '<b>Crear nueva</b>')}
            </div>`;
    }
    return `
        <div class="border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 rounded-lg p-3 space-y-1 text-xs">
            <div class="font-semibold text-amber-800 dark:text-amber-300"><i class="fa-solid fa-triangle-exclamation mr-1"></i>${titulo}</div>
            ${cuerpo}
        </div>`;
}

function htmlResumen(analisis) {
    const nuevas = [], actualizar = [], sinCambios = [], omitidas = [...analisis.omitidas.map(o => ({ f: o.f, motivo: o.motivo }))];
    const avisos = [];
    for (const e of analisis.filas) {
        e.avisos.forEach(a => avisos.push({ f: e.f, a }));
        if (e.f.fechaInvalida) avisos.push({ f: e.f, a: `Fecha compromiso no válida (${e.f.fechaInvalida}): se ignora.` });
        const r = resolver(e);
        if (r.modo === 'omitir') { omitidas.push({ f: e.f, motivo: r.motivo, t: e.t }); continue; }
        if (r.modo === 'crear') { nuevas.push({ e, r }); continue; }
        const c = cambiosDe(e, r);
        if (c.fecha?.tipo === 'cerrada') avisos.push({ f: e.f, a: `La actividad ${r.t.codigo_contenedor || '#' + r.t.id} está Cerrada en la app: no se cambia su fecha.` });
        if (c.cambiaNota || (c.fecha && c.fecha.tipo !== 'cerrada') || r.renumerar || r.vincular) actualizar.push({ e, r, c });
        else sinCambios.push({ e, r });
    }
    const nReprog = actualizar.filter(x => x.c.fecha?.tipo === 'reprogramar').length;

    const chip = (n, txt, cls) => `<div class="px-3 py-2 rounded-lg ${cls}"><div class="text-lg font-bold leading-none">${n}</div><div class="text-[10px] uppercase font-semibold mt-1">${txt}</div></div>`;
    const espNombre = (id) => (state.especialidadesCache || []).find(x => x.id === id)?.nombre || '—';

    return {
        nuevas, actualizar,
        html: `
        <div class="flex flex-wrap gap-2 text-slate-700 dark:text-slate-200">
            ${chip(nuevas.length, 'Nuevas', 'bg-emerald-50 dark:bg-emerald-900/30')}
            ${chip(actualizar.length, 'Se actualizan', 'bg-sky-50 dark:bg-sky-900/30')}
            ${chip(nReprog, 'Fecha distinta (pide causa)', 'bg-purple-50 dark:bg-purple-900/30')}
            ${chip(sinCambios.length, 'Sin cambios', 'bg-slate-100 dark:bg-slate-700')}
            ${chip(omitidas.length, 'Omitidas', 'bg-slate-100 dark:bg-slate-700')}
        </div>
        ${avisos.length ? `
        <div class="text-xs space-y-1">
            <div class="font-semibold text-slate-700 dark:text-slate-200">Avisos</div>
            <ul class="list-disc pl-5 text-slate-600 dark:text-slate-300">${avisos.map(x => `<li>${refFila(x.f)} ${escapeHtml(x.a)}</li>`).join('')}</ul>
        </div>` : ''}
        ${nuevas.length ? `
        <details open class="text-xs">
            <summary class="font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Se crean (${nuevas.length})</summary>
            <table class="w-full mt-1"><thead><tr class="text-left text-[10px] uppercase text-slate-400"><th class="p-1">Matriz</th><th class="p-1">Descripción</th><th class="p-1">Fin</th><th class="p-1">Estado</th><th class="p-1">Especialidad</th><th class="p-1">Grupo</th></tr></thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-700">${nuevas.map(({ e }) => `
                <tr><td class="p-1 align-top">${refFila(e.f)}</td><td class="p-1">${celdaDesc(e.f.descripcion)}</td>
                <td class="p-1 whitespace-nowrap">${e.f.fechaActual ? fmtDate(e.f.fechaActual) : '<span class="text-slate-400">Sin fecha</span>'}</td>
                <td class="p-1 whitespace-nowrap">${estadoInicial(e.f.estado)}</td>
                <td class="p-1">${escapeHtml(espNombre(especialidadId(e.f.especialidad)))}</td>
                <td class="p-1">${escapeHtml(grupoDe(e.f.clasificacion) || 'Sin grupo')}</td></tr>`).join('')}</tbody></table>
        </details>` : ''}
        ${actualizar.length ? `
        <details open class="text-xs">
            <summary class="font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Se actualizan (${actualizar.length})</summary>
            <table class="w-full mt-1"><thead><tr class="text-left text-[10px] uppercase text-slate-400"><th class="p-1">Matriz</th><th class="p-1">Actividad</th><th class="p-1">Cambios</th></tr></thead>
            <tbody class="divide-y divide-slate-100 dark:divide-slate-700">${actualizar.map(({ e, r, c }) => {
                const cambios = [];
                if (r.vincular) cambios.push('Se vincula a la matriz');
                if (r.renumerar) cambios.push(`N° ${escapeHtml(r.t.matriz_numero)} → ${escapeHtml(e.f.numero)}`);
                if (c.cambiaNota) cambios.push('Comentarios');
                if (c.fecha?.tipo === 'planificar') cambios.push(`Fin: sin fecha → ${fmtDate(c.fecha.nueva)}`);
                if (c.fecha?.tipo === 'reprogramar') cambios.push(`<b class="text-purple-700 dark:text-purple-300">Fin ${fmtDate(c.fecha.anterior)} → ${fmtDate(c.fecha.nueva)} (pide causa)</b>`);
                return `<tr><td class="p-1 align-top">${refFila(e.f)}</td><td class="p-1">${codigo(r.t)} ${celdaDesc(r.t.actividad, 70)}</td><td class="p-1">${cambios.join(' · ')}</td></tr>`;
            }).join('')}</tbody></table>
        </details>` : ''}
        ${omitidas.length ? `
        <details class="text-xs">
            <summary class="font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Omitidas (${omitidas.length})</summary>
            <ul class="list-disc pl-5 mt-1 text-slate-600 dark:text-slate-300">${omitidas.map(o => `<li>${refFila(o.f)} ${celdaDesc(o.f.descripcion, 60)}: <b>${escapeHtml(o.motivo)}</b></li>`).join('')}</ul>
        </details>` : ''}`
    };
}

function mostrarVistaPrevia(nombreArchivo, datos, analisis) {
    const overlay = document.createElement('div');
    overlay.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4';
    overlay.style.zIndex = '60';
    const decisiones = analisis.filas.map((e, i) => ({ e, i })).filter(x => x.e.decision);

    const pintar = () => {
        const res = htmlResumen(analisis);
        overlay.querySelector('#mr-resumen').innerHTML = res.html;
        const btn = overlay.querySelector('#mr-aplicar');
        const total = res.nuevas.length + res.actualizar.length;
        btn.disabled = total === 0;
        btn.textContent = total ? `Aplicar (${res.nuevas.length} nuevas, ${res.actualizar.length} actualizaciones)` : 'Nada que aplicar';
    };

    overlay.innerHTML = `
        <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-5xl w-full max-h-[90vh] flex flex-col">
            <div class="p-4 border-b border-slate-100 dark:border-slate-700">
                <h3 class="font-bold text-sm text-slate-800 dark:text-white"><i class="fa-solid fa-table-list text-sky-600 mr-1"></i> Importar matriz de restricciones · vista previa</h3>
                <p class="text-[11px] text-slate-500 dark:text-slate-400">${escapeHtml(nombreArchivo)} · hoja "${escapeHtml(datos.hoja)}" · ${analisis.filas.length + analisis.omitidas.length} filas BIM no cumplidas. Todavía no se guardó nada.</p>
            </div>
            <div class="p-4 overflow-y-auto space-y-3 flex-1">
                ${decisiones.length ? `
                <div class="space-y-2">
                    <div class="text-xs font-semibold text-slate-700 dark:text-slate-200">Revisa estas alertas (${decisiones.length})</div>
                    ${decisiones.map(({ e, i }) => htmlDecision(e, i)).join('')}
                </div>` : ''}
                <div id="mr-resumen" class="space-y-3"></div>
            </div>
            <div class="p-4 border-t border-slate-100 dark:border-slate-700 flex justify-between items-center gap-2">
                <p class="text-[10px] text-slate-500 dark:text-slate-400">Las fechas distintas se confirman una por una con su causa (o se omiten).</p>
                <div class="flex gap-2">
                    <button type="button" id="mr-cancelar" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-xs text-slate-600 dark:text-slate-300">Cancelar</button>
                    <button type="button" id="mr-aplicar" class="px-4 py-1.5 bg-sky-600 text-white text-xs font-semibold rounded hover:bg-sky-700 disabled:opacity-50"></button>
                </div>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    pintar();

    overlay.addEventListener('change', (ev) => {
        const i = ev.target?.dataset?.dec;
        if (i === undefined) return;
        analisis.filas[Number(i)].decision.eleccion = ev.target.value;
        pintar();
    });
    overlay.querySelector('#mr-cancelar').onclick = () => overlay.remove();
    overlay.querySelector('#mr-aplicar').onclick = async (ev) => {
        const btn = ev.currentTarget;
        btn.disabled = true; btn.textContent = 'Guardando…';
        try {
            const resultado = await aplicar(analisis);
            overlay.remove();
            await fetchAll();
            window.renderView();
            mostrarResultado(resultado);
        } catch (err) {
            console.error(err);
            alert('Error al importar: ' + err.message);
            overlay.remove();
            await fetchAll(); window.renderView();
        }
    };
}

// ---------- guardar ----------
async function aplicar(analisis) {
    const ahora = new Date().toISOString();
    const resp = bimManager();
    const res = { creadas: 0, actualizadas: 0, reprogramadas: 0, planificadas: 0, fechasOmitidas: 0, errores: [] };
    const ops = analisis.filas.map(e => ({ e, r: resolver(e) }));

    // Una actividad de la app solo puede quedar vinculada a una fila
    const usadas = new Set();
    for (const op of ops) {
        if (op.r.modo !== 'actualizar') continue;
        if (usadas.has(op.r.t.id)) { op.r = { modo: 'crear' }; res.errores.push(`${op.e.f.clasificacion} N° ${op.e.f.numero}: la actividad elegida ya estaba vinculada a otra fila; se creó una nueva.`); continue; }
        usadas.add(op.r.t.id);
    }

    // Quién tiene cada clave hoy (para liberar las que se van a reutilizar)
    const dueño = new Map();
    for (const t of state.tasksTodasCache || []) {
        if (t.matriz_numero && t.matriz_clasificacion) dueño.set(claveFila(t.matriz_clasificacion, t.matriz_numero), t.id);
    }
    const liberar = new Set();
    for (const op of ops) {
        if (op.r.modo === 'crear' && op.r.desvincular) liberar.add(op.r.desvincular.id);
        if (op.r.modo === 'omitir') continue;
        const k = claveFila(op.e.f.clasificacion, op.e.f.numero);
        const actual = dueño.get(k);
        const destino = op.r.modo === 'actualizar' ? op.r.t.id : null;
        // La clave la tiene otra actividad: se le quita (si esa también se actualiza,
        // en el paso 2 recibe su clave nueva; si no, queda desvinculada de la matriz)
        if (actual && actual !== destino) liberar.add(actual);
    }

    // 1) Liberar claves (desvincular)
    for (const id of liberar) {
        const { error } = await supabaseClient.from('pendientes_bim')
            .update({ matriz_clasificacion: null, matriz_numero: null }).eq('id', id);
        if (error) res.errores.push(`No se pudo desvincular la actividad #${id}: ${error.message}`);
    }

    // 2) Actualizar las existentes (nota, vínculo, fecha si no tenía)
    const reprogramar = [];
    for (const op of ops) {
        if (op.r.modo !== 'actualizar') continue;
        const { e, r } = op;
        const c = cambiosDe(e, r);
        const payload = {
            matriz_clasificacion: e.f.clasificacion,
            matriz_numero: e.f.numero,
            matriz_descripcion: e.f.descripcion,
            matriz_importado_en: ahora
        };
        if (c.cambiaNota) payload.nota = c.notaNueva;
        if (c.fecha?.tipo === 'planificar') payload.fecha_fin = c.fecha.nueva;
        const { error } = await supabaseClient.from('pendientes_bim').update(payload).eq('id', r.t.id);
        if (error) { res.errores.push(`${r.t.codigo_contenedor || '#' + r.t.id}: ${error.message}`); continue; }
        if (c.cambiaNota || r.renumerar || r.vincular) res.actualizadas++;
        if (c.fecha?.tipo === 'planificar') res.planificadas++;
        if (c.fecha?.tipo === 'reprogramar') reprogramar.push({ t: r.t, nueva: c.fecha.nueva });
    }

    // 3) Crear las nuevas
    const inserts = ops.filter(op => op.r.modo === 'crear').map(({ e }) => ({
        actividad: e.f.descripcion,
        grupo: grupoDe(e.f.clasificacion),
        especialidad_id: especialidadId(e.f.especialidad),
        responsable: resp.cargo || resp.email,
        responsable_id: resp.id,
        estado: estadoInicial(e.f.estado),
        fecha_inicio_programado: null,
        fecha_fin: e.f.fechaActual || null,
        nota: unirNota('', e.f.comentarios),
        subcontrata: null,
        importancia: 'Medio',
        urgencia: 'Medio',
        estado_cde: 'WIP',
        codigo_aptitud: 'S0',
        user_id: state.currentUser.id,
        matriz_clasificacion: e.f.clasificacion,
        matriz_numero: e.f.numero,
        matriz_descripcion: e.f.descripcion,
        matriz_importado_en: ahora
    }));
    for (let i = 0; i < inserts.length; i += 50) {
        const lote = inserts.slice(i, i + 50);
        const { error } = await supabaseClient.from('pendientes_bim').insert(lote);
        if (!error) { res.creadas += lote.length; continue; }
        // Si falla el lote, se intenta una por una para saber cuál falla
        for (const fila of lote) {
            const { error: e1 } = await supabaseClient.from('pendientes_bim').insert([fila]);
            if (e1) res.errores.push(`${fila.matriz_clasificacion} N° ${fila.matriz_numero}: ${e1.message}`);
            else res.creadas++;
        }
    }

    // 4) Fechas distintas: ventana de reprogramación, una por una
    for (const { t, nueva } of reprogramar) {
        const payload = { fecha_inicio_programado: t.fecha_inicio_programado, fecha_fin: nueva };
        const reprog = detectarReprogramacion(t, payload);
        if (!reprog) continue;
        const motivo = await pedirMotivoReprogramacion(reprog, {
            permitirPlanificacion: !!state.isAdmin,
            actividad: `${t.codigo_contenedor || '#' + t.id} · ${t.actividad}`,
            textoCancelar: 'Omitir (dejar la fecha de la app)'
        });
        if (!motivo) { res.fechasOmitidas++; continue; }
        const { error } = await supabaseClient.from('pendientes_bim').update({ fecha_fin: nueva }).eq('id', t.id);
        if (error) { res.errores.push(`${t.codigo_contenedor || '#' + t.id} (fecha): ${error.message}`); continue; }
        const err2 = motivo.planificacion
            ? await fijarLineaBasePlanificacion(t.id)
            : await registrarReprogramacion(t.id, reprog, motivo);
        if (err2) res.errores.push(`${t.codigo_contenedor || '#' + t.id}: la fecha se guardó pero no la reprogramación (${err2.message})`);
        res.reprogramadas++;
    }
    return res;
}

function mostrarResultado(r) {
    const lineas = [
        `Creadas: ${r.creadas}`,
        `Actualizadas: ${r.actualizadas}`,
        r.planificadas ? `Con fecha fin nueva (no tenían): ${r.planificadas}` : '',
        `Reprogramadas: ${r.reprogramadas}`,
        r.fechasOmitidas ? `Fechas omitidas: ${r.fechasOmitidas}` : ''
    ].filter(Boolean);
    if (r.errores.length) {
        alert(`Importación terminada con errores.\n\n${lineas.join('\n')}\n\nErrores:\n- ${r.errores.slice(0, 20).join('\n- ')}`);
    } else {
        toast(`Matriz importada · ${lineas.join(' · ')}`);
    }
}

// ---------- distinguir las actividades que vienen de la matriz ----------
export const esDeMatriz = (t) => !!(t && t.matriz_numero && t.matriz_clasificacion);

const textoMatriz = (t) => `Matriz de restricciones · ${t.matriz_clasificacion} · N° ${t.matriz_numero}`;

// Código visible: MR-<N°> (el N° solo puede repetirse entre clasificaciones)
export const codigoMatriz = (t) => esDeMatriz(t) ? `MR-${String(t.matriz_numero).trim()}` : '';

// Etiqueta "MR-212" (Tabla, Kanban, fichas). En el Gantt (SVG) va como texto: prefijoGantt(t).
export function badgeMatriz(t) {
    if (!esDeMatriz(t)) return '';
    return `<span class="inline-block shrink-0 px-1 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 font-sans font-bold text-[9px] leading-4 whitespace-nowrap" title="${escapeHtml(textoMatriz(t))}">${escapeHtml(codigoMatriz(t))}</span>`;
}
export const prefijoGantt = (t) => esDeMatriz(t) ? `[${codigoMatriz(t)}] ` : '';

// ---------- búsqueda por código de la matriz ----------
// "MR-212", "mr 212", "MR212" -> solo esa(s) de la matriz; "MR" o "MR-" -> todas las de la matriz.
// Solo el número ("212") -> las de N° 212 exacto, además de lo que ya encuentra el buscador.
export function consultaMatriz(q) {
    const m = String(q || '').trim().toLowerCase().match(/^mr[\s\-]*(\d+)?$/);
    return m ? { numero: m[1] || null } : null;
}
export function coincideConsultaMatriz(t, cm) {
    return esDeMatriz(t) && (!cm.numero || String(t.matriz_numero).trim() === cm.numero);
}
export function coincideNumeroMatriz(t, q) {
    const n = String(q || '').trim();
    return /^\d+$/.test(n) && esDeMatriz(t) && String(t.matriz_numero).trim() === n;
}
// Gantt (búsqueda por palabras): texto extra de la actividad y consulta adaptada.
// "¦" marca el fin del número para que MR-21 no encuentre MR-212.
export const textoBusquedaMatriz = (t) => esDeMatriz(t) ? ` mr-${String(t.matriz_numero).trim().toLowerCase()}¦ ` : '';
export const adaptarConsultaMatriz = (q) => String(q || '')
    .replace(/(^|\s)mr[\s\-]*(\d+)(?=\s|$)/gi, '$1mr-$2¦')
    .replace(/(^|\s)mr(?=\s|$)/gi, '$1mr-');

// Línea de solo lectura en la ficha de edición
export function mostrarInfoMatriz(t) {
    const el = document.getElementById('task-matriz-info');
    if (!el) return;
    if (!esDeMatriz(t)) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    const cuando = t.matriz_importado_en
        ? new Date(t.matriz_importado_en).toLocaleString('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '—';
    el.innerHTML = `${badgeMatriz(t)} <span>De la matriz de restricciones: <b>${escapeHtml(t.matriz_clasificacion)} · N° ${escapeHtml(t.matriz_numero)}</b> · última importación ${escapeHtml(cuando)}</span>`;
    el.classList.remove('hidden');
}
