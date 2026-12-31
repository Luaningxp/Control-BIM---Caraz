// =====================================================================
// VISOR 3D (V1): modelos .glb exportados por el add-in de Revit "WebModelExport".
//
// Formato esperado (definido con el usuario, 2026-12-10):
//  - Un .glb por modelo, en metros, Y hacia arriba, comprimido con
//    EXT_meshopt_compression (o Draco). Coordenadas COMPARTIDAS.
//  - Nodos: raíz -> Nivel -> Categoría -> elemento (con nombre en cada nodo).
//    Cada elemento puede tener varias mallas hijas (una por material) y los
//    repetidos comparten malla.
//  - node.extras del elemento (= object.userData), metrados opcionales en m², m, m³:
//      { id, uid, cat, fam, tipo, nivel, params: { ... }, metrados: { area, longitud, volumen } }
//  - scene.extras: { archivo, modelo_id, fecha_export, version_addin, parametros: [...] }
//
// Formato COMPACTO "WME-C1" (2026-12-11, para modelos grandes; el visor lee los dos):
//  - scene.extras.formato = "WME-C1"
//  - scene.extras.parametros = ["P1", "P2", ...]   nombres, UNA vez (columna = índice)
//  - scene.extras.valores    = ["texto", 12.5, ...] diccionario de valores únicos
//                              (texto, número o booleano; "" = parámetro vacío)
//  - scene.extras.tipos      = [{ fam, tipo, cat?, p: [col, val, col, val, ...] }]
//                              parámetros de TIPO, una vez por tipo
//  - node.extras del elemento: { id, uid, cat, nivel, t: índiceTipo, p: [col, val, ...], area_m2, ... }
//      col = índice en parametros, val = índice en valores. Parámetro omitido =
//      no existe para ese elemento. Instancia pisa a tipo. fam/tipo salen del tipo.
//  - Al abrir se expande a userData.params como el formato normal.
//  - El navegador no lee un bloque JSON de más de ~500 MB (límite de texto de
//    Chrome): se avisa antes de abrir o subir.
//
// Reglas del visor:
//  - Federado: varios .glb a la vez. Árbol Modelo -> Nivel -> Categoría -> elemento.
//  - Archivo local: no se sube a ningún sitio. Al salir de la pestaña se
//    libera la memoria. Modelos del proyecto (V2): .glb en Cloudflare R2, ver
//    la sección MODELOS DEL PROYECTO más abajo.
//  - Coordenadas grandes: se resta UN desplazamiento común (centro del primer
//    modelo cargado) a todos los modelos, así siguen alineados y la imagen no
//    tiembla. El panel muestra las coordenadas reales.
//  - Clic: Raycaster sobre lo visible y se sube por object.parent hasta el
//    nodo con userData.uid. Elemento = modelo + uid (dos modelos pueden repetir).
//  - Navegación como Revizto (modo "Revizto"), con camera-controls:
//      izq. arrastrar = girar alrededor del punto pinchado (puntito azafrán),
//      der. o rueda presionada = desplazar, rueda = acercar al cursor,
//      clic = seleccionar, Ctrl+clic = sumar a la selección, doble clic = encuadrar,
//      Alt+clic = teletransporte. Teclado: W/S A/D Q/E (+Shift), Ctrl+F, Ctrl+Inicio,
//      Ctrl+0..9 (o solo 0..9) vistas, Ctrl+H ocultar/mostrar, X corte, Esc, Tab paneles.
//  - Cortes de sección (2026-12-21): ver la sección CORTES DE SECCIÓN al final.
//  - Solo se vuelve a dibujar cuando la cámara se mueve o algo cambia.
//  - Rendimiento (V1.1): al cargar, las mallas de cada modelo se agrupan por
//    material en BatchedMesh (una llamada de dibujo por material; la geometría
//    compartida se sube una sola vez). Cada elemento guarda sus instancias
//    { b, id } para ocultar (setVisibleAt) y resaltar (setColorAt). El clic usa
//    three-mesh-bvh. Mientras la cámara se mueve se dibuja a resolución ×1.
//  - three.js se descarga solo al abrir esta pestaña (import map en index.html).
//  - Auditoría (2026-12-10): colorear por parámetro, tablas con metrados, CSV y
//    plantillas (ver la sección AUDITORÍA EN EL VISOR más abajo).
// =====================================================================
import { state, supabaseClient } from './db.js';
import { escapeHtml, toast, nombreFormateado } from './utils.js';
import { colorTema } from './tema.js';
import { normCodigo, normNombre, tipoEspecial, esParamSiNo, textoSiNo, clasificarPartida, PARTIDA_COMPLETA, PARTIDA_GRUPOS } from './auditoria-reglas.js';
import { auditarDesdeVisor } from './auditoria.js';

const DRACO_PATH = 'https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/libs/draco/gltf/';
const MAX_ELEMENTOS_LISTA = 300;     // elementos por categoría antes de "ver más"
const MAX_RESULTADOS_BUSQUEDA = 200;

// Estabilidad y fluidez (2026-12-31):
//  - Límite de cuadros por segundo (localStorage visor_fps_max, 60 por defecto).
//  - Lo transparente usa un material simple de una cara y se oculta mientras se navega.
//  - Si se pierde la tarjeta de video (contexto WebGL), aviso y recuperación sola.
//  - Tras agrupar en lotes se suelta la geometría original (los choques leen del lote)
//    y las normales se guardan en 8 bits.
const FPS_OPCIONES = [[30, '30 fps'], [60, '60 fps'], [0, 'Sin límite']];
const FPS_DEFECTO = 60;
const PAUSA_NAVEGAR_MS = 200;   // tras soltar: nitidez completa y transparentes de vuelta
function leerFpsMax() {
    try {
        const t = localStorage.getItem('visor_fps_max');
        const n = Number(t);
        return t !== null && FPS_OPCIONES.some(([val]) => val === n) ? n : FPS_DEFECTO;
    } catch (e) { return FPS_DEFECTO; }
}
function guardarFpsMax(n) {
    try { localStorage.setItem('visor_fps_max', String(n)); } catch (e) { /* sin almacenamiento */ }
    if (v) { v.fpsMax = n; v.proximo = 0; v.fps = 0; v.cuadros = []; }
}

let T = null;            // módulo three
let libs = null;         // { CameraControls, GLTFLoader, DRACOLoader, MeshoptDecoder }
let v = null;            // motor del visor (renderer, escena, cámara...); null = liberado
let raiz = null;         // nodo DOM del visor (se conserva entre re-render de la misma pestaña)

// =====================================================================
// AUDITORÍA EN EL VISOR (2026-12-10)
//  - Colorear por un parámetro (o categoría, familia, tipo, nivel) en los
//    modelos elegidos (ninguno marcado = todos). Tres modos:
//      automático (todos los valores, color de paleta editable),
//      por selección (se marcan los valores que se quieren y su color),
//      por rangos numéricos (desde / hasta / color).
//  - El resto (lo que no tiene color) se ve normal, transparente u oculto.
//    Transparente = copia "fantasma" de cada lote con un material gris
//    translúcido; comparte la geometría del lote (no ocupa memoria extra).
//  - Tablas: Detalle (un elemento por fila) y Resumen (por valor o rango) con
//    metrados. Metrados: extras.metrados { area, longitud, volumen } que escribe
//    el add-in (BuiltInParameter, no depende del idioma de Revit) y, si no
//    vienen, los parámetros Área/Area, Longitud/Length, Volumen/Volume.
//    Las tablas cuentan solo lo coloreado y visible (casillas + filtro de nivel).
//  - CSV: UTF-8 con BOM, separador coma, punto decimal.
//  - Plantillas en Supabase (sql/027_visor_plantillas.sql): crear = todos menos
//    visitante; editar y eliminar = su autor o un admin. Recuerdan los modelos
//    por scene.extras.modelo_id (UniqueId de ProjectInformation) o por el
//    nombre del archivo Revit.
// =====================================================================
const AUD_ESPECIALES = { _cat: 'Categoría', _fam: 'Familia', _tipo: 'Tipo', _nivel: 'Nivel' };
const AUD_VACIO = '(vacío)';
const AUD_COLOR_VACIO = '#dc2626';
const AUD_PALETA = ['#2563eb', '#16a34a', '#f59e0b', '#9333ea', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5', '#0d9488', '#c026d3', '#ca8a04'];
const AUD_MAX_VALORES = 300;      // valores listados en el panel (el coloreo usa todos)
const AUD_MAX_FILAS = 200;        // filas del Detalle antes de "ver más" (el CSV lleva todas)
const AUD_ALIAS = {
    area: ['area', 'areadesuperficie', 'surfacearea'],
    longitud: ['longitud', 'length', 'largo'],
    volumen: ['volumen', 'volume']
};

function audVacia() {
    return {
        abierta: false,
        modelos: new Set(),        // ids de modelos marcados (vacío = todos)
        parametro: '',             // '' = sin colorear
        modo: 'auto',              // auto | seleccion | rangos
        colores: new Map(),        // valor -> #hex
        marcados: new Set(),       // modo selección
        excluidos: new Set(),      // modo automático (desmarcados)
        rangos: [],                // [{ desde, hasta, color }]
        resto: 'transparente',     // normal | transparente | oculto
        columnas: [],              // parámetros extra en la tabla
        tabla: 'detalle',
        filas: AUD_MAX_FILAS,
        filtroValores: '',
        plantillas: null,          // null = sin cargar
        errorPlantillas: '',
        plantillaSel: '',
        guardandoComo: false,
        orden: new Map(),          // clave de grupo -> posición
        grupos: Array(AUD_MAX_GRUPOS).fill(''),   // agrupar tablas por (hasta 5 niveles, en cascada)
        ordenGrupos: 'nombre',     // nombre | n | area | longitud | volumen
        ordenCols: [],             // [{ k, dir }] criterios de orden del Detalle (Shift+clic suma)
        sumas: {},                 // parámetro -> true (forzar suma) | false (no sumar); sin clave = automático
        desplegados: new Set(),    // rutas de grupos desplegados (por defecto todos plegados)
        decimales: leerDecimales(), // decimales que se MUESTRAN (el cálculo usa el valor real)
        filtros: [],               // condiciones [{ p, op, valores:Set, texto, desde, hasta, buscar }]
        logica: 'y',               // y = cumplir todas · o = cualquiera
        colorUnico: '#2563eb',     // color de lo filtrado cuando no se colorea por parámetro
        cons: { cod: false, prot: false, pcomp: false, wbs: false }, consSufMax: 0,   // revisiones de consistencia marcadas
        consAlcance: 'modelo',     // modelo | conjunta
        consRes: null,             // resultado (null = recalcular)
        consEstado: new Map()      // elemento -> ok | mayoria | otro
    };
}

function audActiva() { return !!d.aud?.parametro || filtrosListos().length > 0; }

function hexAleatorio(i) {
    if (i < AUD_PALETA.length) return AUD_PALETA[i];
    const c = new T.Color().setHSL(((i * 137.508) % 360) / 360, 0.62, 0.48, T.SRGBColorSpace);
    return '#' + c.getHexString(T.SRGBColorSpace);
}

function normClave(k) { return String(k).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

/** Número desde un valor de Revit: 12.5 · "12,5" · "1.234,5 m²" · "1,234.5". null si no hay número. */
function aNumero(x) {
    if (typeof x === 'number') return isFinite(x) ? x : null;
    if (x == null) return null;
    const m = String(x).replace(/\s/g, '').match(/-?\d[\d.,]*/);
    if (!m) return null;
    let t = m[0].replace(/[.,]$/, '');
    const p = t.lastIndexOf('.'), c = t.lastIndexOf(',');
    if (p >= 0 && c >= 0) t = p > c ? t.replace(/,/g, '') : t.replace(/\./g, '').replace(',', '.');
    else if (c >= 0) t = (t.match(/,/g).length > 1) ? t.replace(/,/g, '') : t.replace(',', '.');
    else if ((t.match(/\./g) || []).length > 1) t = t.replace(/\./g, '');
    const n = parseFloat(t);
    return isFinite(n) ? n : null;
}

/**
 * Metrados del elemento con su origen: { area, longitud, volumen, origen: { area: 'metrados' | 'parámetro X' } }.
 * Primero extras.metrados del add-in (claves sin importar mayúsculas ni tildes), luego los campos
 * area_m2 / longitud_m / volumen_m3 del elemento; si falta, el
 * parámetro de Revit (Área/Area…), que suele venir como texto ya redondeado.
 */
function metradosDe(el) {
    if (el.met) return el.met;
    const u = el.obj.userData || {};
    const res = { area: null, longitud: null, volumen: null, origen: {} };
    const buscar = (obj, fuente) => {
        if (!obj || typeof obj !== 'object') return;
        const porClave = new Map(Object.entries(obj).map(([k, val]) => [normClave(k), [k, val]]));
        Object.keys(AUD_ALIAS).forEach(k => {
            if (res[k] != null) return;
            for (const a of AUD_ALIAS[k]) {
                if (!porClave.has(a)) continue;
                const [nombre, val] = porClave.get(a);
                const n = aNumero(val);
                if (n != null) { res[k] = n; res.origen[k] = fuente === 'metrados' ? 'metrados del add-in' : `parámetro "${nombre}" de Revit`; break; }
            }
        });
    };
    buscar(u.metrados, 'metrados');
    // Campos sueltos del elemento que escribe WebModelExport 1.4 (camposBasicos): area_m2, longitud_m, volumen_m3
    [['area', 'area_m2'], ['longitud', 'longitud_m'], ['volumen', 'volumen_m3']].forEach(([k, campo]) => {
        if (res[k] != null || u[campo] == null) return;
        const n = aNumero(u[campo]);
        if (n != null) { res[k] = n; res.origen[k] = `${campo} del add-in`; }
    });
    buscar(u.params, 'params');
    el.met = res;
    return res;
}

function textoValor(x) {
    if (x == null) return '';
    if (typeof x === 'object') return JSON.stringify(x);
    return String(x).trim();
}

/** Valor de un parámetro para mostrar: los Sí/No de Revit (1/0) como "Yes (1)" / "No (0)". */
function textoParam(k, x) {
    const s = textoValor(x);
    return s && esParamSiNo(k) ? textoSiNo(s) : s;
}

function valorDe(el, p) {
    const u = el.obj.userData || {};
    let x;
    if (p === '_cat') x = u.cat ?? el.cat;
    else if (p === '_fam') x = u.fam;
    else if (p === '_tipo') x = u.tipo;
    else if (p === '_nivel') x = el.nivel;
    else x = u.params?.[p];
    const s = p.startsWith('_') ? textoValor(x) : textoParam(p, x);
    return s === '' ? AUD_VACIO : s;
}

function etiquetaParam(p) { return AUD_ESPECIALES[p] || p; }

function modelosAud(a = d.aud) {
    return a.modelos.size ? d.modelos.filter(m => a.modelos.has(m.id)) : d.modelos;
}

function clavesParametros(lista) {
    const s = new Set();
    lista.forEach(m => {
        if (!m.paramKeys) {
            m.paramKeys = new Set();
            m.elementos.forEach(el => { const p = el.obj.userData?.params; if (p && typeof p === 'object') Object.keys(p).forEach(k => m.paramKeys.add(k)); });
        }
        m.paramKeys.forEach(k => s.add(k));
    });
    return [...s].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
}

// ---------------------------------------------------------------------
// Filtros de la auditoría (hasta 6 condiciones, todas (Y) o cualquiera (O))
// ---------------------------------------------------------------------
const AUD_MAX_GRUPOS = 5;          // niveles de agrupación de las tablas
const AUD_MAX_FILTROS = 6;
const AUD_OPS = {
    en: 'es uno de', no_en: 'no es ninguno de', contiene: 'contiene', no_contiene: 'no contiene',
    vacio: 'está vacío', no_vacio: 'no está vacío', mayor: 'número ≥', menor: 'número ≤', entre: 'número entre'
};
const AUD_MAX_VALORES_FILTRO = 200;

/** ¿La condición tiene lo necesario para filtrar? (si no, se ignora) */
function filtroListo(f) {
    if (!f.p) return false;
    if (f.op === 'en' || f.op === 'no_en') return f.valores.size > 0;
    if (f.op === 'contiene' || f.op === 'no_contiene') return !!String(f.texto || '').trim();
    if (f.op === 'mayor') return aNumero(f.desde) != null;
    if (f.op === 'menor') return aNumero(f.hasta) != null;
    if (f.op === 'entre') return aNumero(f.desde) != null || aNumero(f.hasta) != null;
    return true;   // vacío / no vacío
}

function cumpleFiltro(el, f) {
    const val = valorDe(el, f.p);
    const vacio = val === AUD_VACIO;
    switch (f.op) {
        case 'en': return f.valores.has(val);
        case 'no_en': return !f.valores.has(val);
        case 'contiene': return !vacio && val.toLowerCase().includes(String(f.texto).trim().toLowerCase());
        case 'no_contiene': return vacio || !val.toLowerCase().includes(String(f.texto).trim().toLowerCase());
        case 'vacio': return vacio;
        case 'no_vacio': return !vacio;
        default: {
            const n = aNumero(vacio ? null : val);
            if (n == null) return false;
            const de = aNumero(f.desde), a = aNumero(f.hasta);
            if (f.op === 'mayor') return n >= de;
            if (f.op === 'menor') return n <= a;
            return (de == null || n >= de) && (a == null || n <= a);
        }
    }
}

function filtrosListos(hasta = Infinity, cj = d.aud) { return cj.filtros.slice(0, hasta).filter(filtroListo); }

/** ¿El elemento pasa los filtros? hasta = solo los primeros N (para las listas en cascada). */
function pasaFiltrosAud(el, hasta = Infinity, cj = d.aud) {
    const fs = filtrosListos(hasta, cj);
    if (!fs.length) return true;
    return cj.logica === 'o' ? fs.some(f => cumpleFiltro(el, f)) : fs.every(f => cumpleFiltro(el, f));
}

/** Valores del parámetro del filtro i, contando solo lo que pasa los filtros anteriores (cascada, en modo Y). */
function valoresFiltro(i, a = d.aud) {
    const f = a.filtros[i];
    const cuenta = new Map();
    modelosAud(a).forEach(m => m.elementos.forEach(el => {
        if (a.logica !== 'o' && !pasaFiltrosAud(el, i, a)) return;
        const val = valorDe(el, f.p);
        cuenta.set(val, (cuenta.get(val) || 0) + 1);
    }));
    f.valores.forEach(val => { if (!cuenta.has(val)) cuenta.set(val, 0); });   // marcados que ya no aparecen
    return [...cuenta.entries()].map(([valor, n]) => ({ valor, n }))
        .sort((x, y) => (x.valor === AUD_VACIO) - (y.valor === AUD_VACIO) || x.valor.localeCompare(y.valor, 'es', { numeric: true }));
}

function nuevoFiltro() { return { p: '', op: 'en', valores: new Set(), texto: '', desde: '', hasta: '', buscar: '' }; }

function textoFiltro(f) {
    const p = etiquetaParam(f.p);
    if (f.op === 'en' || f.op === 'no_en') {
        const v = [...f.valores];
        return `${p} ${f.op === 'en' ? '=' : '≠'} ${v.slice(0, 3).join(' | ')}${v.length > 3 ? ` (+${v.length - 3})` : ''}`;
    }
    if (f.op === 'contiene' || f.op === 'no_contiene') return `${p} ${AUD_OPS[f.op]} "${f.texto}"`;
    if (f.op === 'vacio' || f.op === 'no_vacio') return `${p} ${AUD_OPS[f.op]}`;
    if (f.op === 'mayor') return `${p} ≥ ${f.desde}`;
    if (f.op === 'menor') return `${p} ≤ ${f.hasta}`;
    return `${p} entre ${f.desde || '…'} y ${f.hasta || '…'}`;
}

/** Lista de filtros de un conjunto (cj = d.aud o un conjunto A/B de choques; clave = 'aud' | 'A' | 'B'). */
function htmlFiltros(claves, a = d.aud, clave = 'aud', titulo = '2 · Filtros') {
    const opcionesParam = (sel) => `<option value="">— Parámetro —</option>
        <optgroup label="Datos del elemento">${Object.entries(AUD_ESPECIALES).map(([k, t]) => `<option value="${k}" ${sel === k ? 'selected' : ''}>${t}</option>`).join('')}</optgroup>
        <optgroup label="Parámetros">${claves.map(k => `<option value="${escapeHtml(k)}" ${sel === k ? 'selected' : ''}>${escapeHtml(k)}</option>`).join('')}${sel && !AUD_ESPECIALES[sel] && !claves.includes(sel) ? `<option value="${escapeHtml(sel)}" selected>${escapeHtml(sel)} (no está en estos modelos)</option>` : ''}</optgroup>`;
    const filas = a.filtros.map((f, i) => {
        let cuerpo = '';
        if (f.p && (f.op === 'en' || f.op === 'no_en')) {
            const vals = valoresFiltro(i, a);
            const q = f.buscar.trim().toLowerCase();
            const vis = q ? vals.filter(x => x.valor.toLowerCase().includes(q)) : vals;
            cuerpo = `<div class="flex items-center gap-2 mt-1">
                    ${vals.length > 10 ? `<input type="search" class="inp text-xs vz-aud-f-buscar flex-1" data-i="${i}" data-cj="${clave}" placeholder="Buscar valor…" value="${escapeHtml(f.buscar)}">` : '<span class="flex-1 text-slate-400">' + f.valores.size + ' marcado(s)</span>'}
                    <button type="button" data-acc="aud-f-todos" data-i="${i}" data-cj="${clave}" class="text-sky-700 hover:underline">Todos</button><button type="button" data-acc="aud-f-ninguno" data-i="${i}" data-cj="${clave}" class="text-sky-700 hover:underline">Ninguno</button>
                </div>
                <div class="overflow-auto border border-slate-100 rounded mt-1" style="max-height: 9rem;">
                    ${vis.slice(0, AUD_MAX_VALORES_FILTRO).map(x => `<label class="flex items-center gap-1.5 px-1 py-0.5 hover:bg-slate-50">
                        <input type="checkbox" class="vz-aud-f-val" data-i="${i}" data-cj="${clave}" data-v="${escapeHtml(x.valor)}" ${f.valores.has(x.valor) ? 'checked' : ''}>
                        <span class="flex-1 truncate ${x.valor === AUD_VACIO ? 'italic text-slate-500' : ''}" title="${escapeHtml(x.valor)}">${escapeHtml(x.valor)}</span>
                        <span class="text-slate-400 tabular-nums">${x.n.toLocaleString('es-PE')}</span></label>`).join('') || '<p class="text-slate-400 p-1">Sin valores.</p>'}
                    ${vis.length > AUD_MAX_VALORES_FILTRO ? `<p class="text-slate-400 p-1">Se listan ${AUD_MAX_VALORES_FILTRO} de ${vis.length}. Busca para ver los demás.</p>` : ''}
                </div>`;
        } else if (f.op === 'contiene' || f.op === 'no_contiene') {
            cuerpo = `<input type="text" class="inp text-xs mt-1 vz-aud-f-dato" data-i="${i}" data-cj="${clave}" data-k="texto" value="${escapeHtml(f.texto)}" placeholder="Texto (sin distinguir mayúsculas)">`;
        } else if (f.op === 'mayor' || f.op === 'menor' || f.op === 'entre') {
            const inp = (k, ph) => `<input type="text" inputmode="decimal" class="inp text-xs vz-aud-f-dato" data-i="${i}" data-cj="${clave}" data-k="${k}" value="${escapeHtml(f[k])}" placeholder="${ph}">`;
            cuerpo = `<div class="flex gap-1 mt-1">${f.op !== 'menor' ? inp('desde', 'desde') : ''}${f.op !== 'mayor' ? inp('hasta', 'hasta') : ''}</div>`;
        }
        return `<div class="border border-slate-200 rounded p-1.5 ${filtroListo(f) ? '' : 'opacity-80'}">
            <div class="flex items-center gap-1">
                <select class="inp text-xs vz-aud-f-param" data-i="${i}" data-cj="${clave}" style="flex: 1 1 0; min-width: 0;">${opcionesParam(f.p)}</select>
                <select class="inp text-xs vz-aud-f-op" data-i="${i}" data-cj="${clave}" style="width: 7.5rem;">${Object.entries(AUD_OPS).map(([k, t]) => `<option value="${k}" ${f.op === k ? 'selected' : ''}>${t}</option>`).join('')}</select>
                <button type="button" data-acc="aud-f-quitar" data-i="${i}" data-cj="${clave}" class="text-slate-400 hover:text-red-600 px-0.5" title="Quitar filtro"><i class="fa-solid fa-xmark"></i></button>
            </div>${cuerpo}</div>`;
    }).join('');
    const listos = filtrosListos(Infinity, a).length;
    let pasan = 0, total = 0;
    if (listos) modelosAud(a).forEach(m => m.elementos.forEach(el => { total++; if (pasaFiltrosAud(el, Infinity, a)) pasan++; }));
    return `<div class="flex items-center justify-between mb-1">
            <span class="font-semibold">${titulo} <span class="font-normal text-slate-400">(opcional)</span></span>
            ${a.filtros.length > 1 ? `<select class="inp text-xs vz-aud-f-logica" data-cj="${clave}" style="width: auto;" title="Cómo se combinan las condiciones">
                <option value="y" ${a.logica !== 'o' ? 'selected' : ''}>Cumplir todas (Y)</option>
                <option value="o" ${a.logica === 'o' ? 'selected' : ''}>Cumplir cualquiera (O)</option></select>` : ''}
        </div>
        <div class="space-y-1.5">${filas}</div>
        <div class="flex items-center justify-between mt-1">
            ${a.filtros.length < AUD_MAX_FILTROS ? `<button type="button" data-acc="aud-f-mas" data-cj="${clave}" class="text-sky-700 hover:underline"><i class="fa-solid fa-plus"></i> Agregar filtro</button>` : `<span class="text-slate-400">Máximo ${AUD_MAX_FILTROS} filtros</span>`}
            ${listos ? `<span class="text-slate-500">${pasan.toLocaleString('es-PE')} de ${total.toLocaleString('es-PE')} elementos</span>` : ''}
        </div>`;
}

// ---------------------------------------------------------------------
// Scroll estable (2026-12-11): al redibujar un panel (filtros, coloreado,
// tablas, árbol...) se conserva el scroll de TODAS las cajas con scroll del
// visor: las fijas (paneles, pestañas) y las internas que se vuelven a crear
// (lista de valores de un filtro, tabla...). Clave de cada caja = id propio o
// id del contenedor más cercano + posición entre sus cajas con scroll.
// Una función de dibujo puede devolver SCROLL_ARRIBA para no restaurar.
// ---------------------------------------------------------------------
const SEL_SCROLL = '.overflow-auto, .overflow-y-auto, .overflow-x-auto, .vz-scroll, .vz-tab';
const SCROLL_ARRIBA = Symbol('scroll-arriba');
function clavesScroll() {
    const mapa = new Map();
    if (!raiz) return mapa;
    const cuenta = new Map();
    raiz.querySelectorAll(SEL_SCROLL).forEach(e => {
        let k;
        if (e.id) k = `#${e.id}`;
        else {
            const pad = e.parentElement?.closest('[id]');
            const base = pad ? pad.id : '';
            const lado = e.dataset.lado && e.dataset.k ? `${e.dataset.lado}:${e.dataset.k}` : '';
            if (lado) k = `${base}>${lado}`;
            else { const i = cuenta.get(base) || 0; cuenta.set(base, i + 1); k = `${base}>${i}`; }
        }
        mapa.set(k, e);
    });
    return mapa;
}
function conservarScroll(fn) {
    if (!raiz) return fn();
    const antes = [];
    clavesScroll().forEach((e, k) => { if (e.scrollTop || e.scrollLeft) antes.push([k, e.scrollTop, e.scrollLeft]); });
    const r = fn();
    if (r === SCROLL_ARRIBA || !antes.length || !raiz) return r;
    const ahora = clavesScroll();
    antes.forEach(([k, t, l]) => { const e = ahora.get(k); if (e) { if (e.scrollTop !== t) e.scrollTop = t; if (e.scrollLeft !== l) e.scrollLeft = l; } });
    return r;
}

function dibujarAudFiltros() { return conservarScroll(dibujarAudFiltrosBase); }
function dibujarAuditoria() { return conservarScroll(dibujarAuditoriaBase); }
function dibujarAudValores() { return conservarScroll(dibujarAudValoresBase); }
function dibujarAudTabla() { return conservarScroll(dibujarAudTablaBase); }
function dibujarConsistencia() { return conservarScroll(dibujarConsistenciaBase); }
function dibujarClash() { return conservarScroll(dibujarClashBase); }
function dibujarClashResultados() { return conservarScroll(dibujarClashResultadosBase); }
function dibujarNube() { return conservarScroll(dibujarNubeBase); }
function dibujarArbol() { return conservarScroll(dibujarArbolBase); }
function dibujarPanel() { return conservarScroll(dibujarPanelBase); }
function dibujarMeta() { return conservarScroll(dibujarMetaBase); }

function dibujarAudFiltrosBase() {
    const c = raiz?.querySelector('#vz-aud-filtros');
    if (c) c.innerHTML = htmlFiltros(clavesParametros(modelosAud()));
}

/** Tras cambiar un filtro: recolorea y redibuja el panel conservando el foco del campo de búsqueda. */
function filtrosCambiados({ soloLista = false } = {}, clave = 'aud') {
    const act = document.activeElement;
    const foco = act && act.classList?.contains('vz-aud-f-buscar') ? { i: act.dataset.i, cj: act.dataset.cj, pos: act.selectionStart } : null;
    if (clave !== 'aud') dibujarClash();
    else if (soloLista) dibujarAudFiltros();
    else { aplicarAuditoria(); dibujarAuditoria(); }
    if (foco) {
        const n = raiz.querySelector(`.vz-aud-f-buscar[data-i="${foco.i}"][data-cj="${foco.cj}"]`);
        n?.focus(); n?.setSelectionRange(foco.pos, foco.pos);
    }
}

/** Valores del parámetro en los modelos elegidos (y que pasan los filtros): [{ valor, n }] ordenados. */
function valoresAud() {
    const a = d.aud;
    if (!a.parametro) return [];
    const cuenta = new Map();
    modelosAud().forEach(m => m.elementos.forEach(el => {
        if (!pasaFiltrosAud(el)) return;
        const val = valorDe(el, a.parametro);
        cuenta.set(val, (cuenta.get(val) || 0) + 1);
    }));
    return [...cuenta.entries()].map(([valor, n]) => ({ valor, n }))
        .sort((x, y) => (x.valor === AUD_VACIO) - (y.valor === AUD_VACIO) || x.valor.localeCompare(y.valor, 'es', { numeric: true }));
}

/** Da color fijo (de paleta) a los valores que aún no tienen. */
function asegurarColores(valores) {
    const a = d.aud;
    let i = a.colores.size;
    valores.forEach(({ valor }) => {
        if (a.colores.has(valor)) return;
        a.colores.set(valor, valor === AUD_VACIO ? AUD_COLOR_VACIO : hexAleatorio(i++));
    });
}

function grupoDe(el, enAlcance) {
    const a = d.aud;
    if (!enAlcance.has(el.modelo.id)) return null;
    if (!pasaFiltrosAud(el)) return null;
    if (!a.parametro) return { clave: '_filtro', etiqueta: 'Filtrado', hex: a.colorUnico };
    const val = valorDe(el, a.parametro);
    if (a.modo === 'auto') return a.excluidos.has(val) ? null : { clave: val, etiqueta: val, hex: a.colores.get(val) };
    if (a.modo === 'seleccion') return a.marcados.has(val) ? { clave: val, etiqueta: val, hex: a.colores.get(val) } : null;
    const n = aNumero(val === AUD_VACIO ? null : val);
    if (n == null) return null;
    for (let i = 0; i < a.rangos.length; i++) {
        const r = a.rangos[i];
        const desde = aNumero(r.desde), hasta = aNumero(r.hasta);
        if ((desde == null || n >= desde) && (hasta == null || n <= hasta) && (desde != null || hasta != null)) {
            return { clave: `r${i}`, etiqueta: etiquetaRango(r), hex: r.color };
        }
    }
    return null;
}

function etiquetaRango(r) {
    const f = (x) => { const n = aNumero(x); return n == null ? '' : n.toLocaleString('es-PE', { maximumFractionDigits: 4 }); };
    const de = f(r.desde), a = f(r.hasta);
    if (de && a) return `${de} – ${a}`;
    if (de) return `≥ ${de}`;
    if (a) return `≤ ${a}`;
    return '(rango vacío)';
}

// ---------------------------------------------------------------------
// Pintar: selección (azafrán) > color de auditoría > color del material
// ---------------------------------------------------------------------
function colorEnLote(b, hex) {
    // el material del lote es blanco (ver agruparModelo): el color de la instancia es el color final
    const cache = b.userData.coloresAud || (b.userData.coloresAud = new Map());
    if (cache.has(hex)) return cache.get(hex);
    const t = new T.Color(hex).multiplyScalar(1.4);   // compensa la sombra de la luz: se parece más a la muestra
    const c = new T.Color(Math.min(t.r, 1), Math.min(t.g, 1), Math.min(t.b, 1));
    cache.set(hex, c);
    return c;
}

let BLANCO = null;
function pintar(el, sel) {
    if (!BLANCO) BLANCO = new T.Color(1, 1, 1);
    const hex = el.clashHex || el.audHex;
    el.inst.forEach(({ b, id }) => b.setColorAt(id, sel ? b.userData.colorSel : hex ? colorEnLote(b, hex) : (b.userData.colorBase || BLANCO)));
}

/** Copia translúcida de un lote (comparte geometría). Se crea la primera vez que hace falta. */
function fantasma(b) {
    if (b.fantasma) return b.fantasma;
    if (!v.matFantasma) {
        // Material simple (sin brillos) y de una cara: con muchas capas superpuestas cada
        // píxel se pinta decenas de veces, así la tarjeta de video hace mucho menos trabajo.
        v.matFantasma = new T.MeshLambertMaterial({ color: 0x9aa3ad, transparent: true, opacity: 0.12, depthWrite: false, side: T.FrontSide });
        configurarMaterialCorte(v.matFantasma, corteEncendido(), corteInterseccion());
    }
    const g = new T.BatchedMesh(1, 1, 1, v.matFantasma);
    const ud = b.userData, geo = b.geometry;
    b.userData = {};                       // userData del lote tiene referencias circulares (no se copia)
    b.geometry = new T.BufferGeometry();   // evita clonar la geometría grande
    try { g.copy(b); } finally { b.userData = ud; b.geometry.dispose(); b.geometry = geo; }
    g.geometry.dispose();
    g.geometry = geo;
    // copy() deja las texturas del fantasma compartiendo imagen con el lote: se separan
    ['_indirectTexture', '_matricesTexture', '_colorsTexture'].forEach(k => {
        const tx = g[k];
        if (!tx) return;
        const t = tx.clone();
        t.source = new (T.TextureSource || T.Source)({ data: tx.image.data.slice(), width: tx.image.width, height: tx.image.height });
        t.needsUpdate = true;
        g[k] = t;
    });
    g.material = v.matFantasma;
    g.userData = { fantasma: true };
    g.raycast = () => {};                  // no se puede elegir lo transparente
    g.sortObjects = false;
    g.matrixAutoUpdate = false;
    g.renderOrder = 1;
    if (!BLANCO) BLANCO = new T.Color(1, 1, 1);
    const n = ud.elems.length;
    for (let id = 0; id < n; id++) {
        try { g.setVisibleAt(id, false); if (g._colorsTexture) g.setColorAt(id, BLANCO); } catch (e) { /* instancia libre */ }
    }
    g.visible = !v.navegando;
    b.parent.add(g);
    b.fantasma = g;
    return g;
}

/** Recalcula el color de cada elemento según la auditoría y vuelve a aplicar visibilidad. */
function aplicarAuditoria() {
    const a = d.aud;
    if (a.consRes || d.clashVista?.origen === 'cons') {   // modelos o filtros cambiaron: la consistencia se recalcula
        a.consRes = null;
        if (d.clashVista?.origen === 'cons') limpiarVistaChoque();
        if (raiz && ui.abajo === 'cons' && !ui.plegado) setTimeout(dibujarConsistencia, 0);
    }
    const activa = audActiva();
    const enAlcance = new Set(modelosAud().map(m => m.id));
    a.orden = new Map();
    if (activa) {
        if (!a.parametro) a.orden.set('_filtro', 0);
        else if (a.modo === 'rangos') a.rangos.forEach((r, i) => a.orden.set(`r${i}`, i));
        else { const vals = valoresAud(); asegurarColores(vals); vals.forEach((x, i) => a.orden.set(x.valor, i)); }
    }
    const selSet = new Set(d.sel);
    d.modelos.forEach(m => m.elementos.forEach(el => {
        const g = activa ? grupoDe(el, enAlcance) : null;
        el.audGrupo = g;
        el.audResto = activa && !g;
        const hex = g ? g.hex : null;
        if (hex !== (el.audHex || null)) { el.audHex = hex; pintar(el, selSet.has(el)); }
    }));
    aplicarVisibilidad();
}

// ---------------------------------------------------------------------
// Panel de auditoría
// ---------------------------------------------------------------------
function puedeEditarPlantilla(p) {
    return !!p && !state.isVisitante && (state.isAdmin || (p.creado_por && p.creado_por === state.currentUser?.id));
}

function dibujarAuditoriaBase() {
    const cont = raiz?.querySelector('#vz-aud');
    if (!cont) return;
    const a = d.aud;
    if (!d.modelos.length) { cont.innerHTML = '<p class="text-xs text-slate-400">Abre un modelo para usar la auditoría.</p>'; dibujarAudTabla(); return; }
    if (!a.abierta) { cont.innerHTML = '<div class="text-xs text-slate-500"><p class="mb-2">Colorea por parámetro, filtra y saca tablas con metrados.</p><button type="button" data-acc="auditoria" class="text-xs px-3 py-1.5 rounded text-white" style="background: var(--struct);"><i class="fa-solid fa-palette"></i> Activar auditoría</button></div>'; dibujarAudTabla(); return; }
    const lista = modelosAud();
    const claves = clavesParametros(lista);
    const opt = (val, txt) => `<option value="${escapeHtml(val)}" ${a.parametro === val ? 'selected' : ''}>${escapeHtml(txt)}</option>`;
    const radio = (val, txt) => `<label class="flex items-center gap-1"><input type="radio" name="vz-aud-modo" value="${val}" ${a.modo === val ? 'checked' : ''}> ${txt}</label>`;
    const parametroFuera = a.parametro && !AUD_ESPECIALES[a.parametro] && !claves.includes(a.parametro);
    cont.innerHTML = `<div>
        <div class="flex items-center gap-2 mb-2">
            <h3 class="text-sm font-semibold flex-1"><i class="fa-solid fa-palette"></i> Auditoría</h3>
            <button type="button" data-acc="aud-cerrar" class="text-slate-400 hover:text-slate-700 px-1" title="Desactivar la auditoría (los colores se mantienen)"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div id="vz-aud-plantillas" class="flex flex-wrap items-center gap-1 mb-3 text-xs">${htmlPlantillas()}</div>
        <div>
            <div class="text-xs space-y-3">
                <div>
                    <div class="font-semibold mb-1">1 · Modelos <span class="font-normal text-slate-400">(ninguno marcado = todos)</span></div>
                    ${d.modelos.map(m => `<label class="flex items-center gap-1 py-0.5"><input type="checkbox" class="vz-aud-modelo" value="${m.id}" ${a.modelos.has(m.id) ? 'checked' : ''}> <span class="truncate" title="${escapeHtml(m.archivo)}">${escapeHtml(m.archivo)}</span></label>`).join('')}
                </div>
                <div id="vz-aud-filtros">${htmlFiltros(claves)}</div>
                <div>
                    <div class="font-semibold mb-1">3 · Colorear por ${filtrosListos().length ? '<span class="font-normal text-slate-400">(opcional con filtros)</span>' : ''}</div>
                    <select id="vz-aud-param" class="inp text-xs">
                        <option value="">— Sin colorear —</option>
                        <optgroup label="Datos del elemento">${Object.entries(AUD_ESPECIALES).map(([k, t]) => opt(k, t)).join('')}</optgroup>
                        <optgroup label="Parámetros">${claves.map(k => opt(k, k)).join('')}${parametroFuera ? opt(a.parametro, `${a.parametro} (no está en estos modelos)`) : ''}</optgroup>
                    </select>
                </div>
                ${a.parametro ? `<div>
                    <div class="font-semibold mb-1">4 · Modo</div>
                    <div class="flex flex-wrap gap-3">${radio('auto', 'Automático')}${radio('seleccion', 'Por selección')}${radio('rangos', 'Por rangos')}</div>
                </div>
                <div id="vz-aud-valores">${htmlValoresAud()}</div>` : `<div id="vz-aud-valores">${htmlValoresAud()}</div>`}
                <div>
                    <div class="font-semibold mb-1">5 · El resto <span class="font-normal text-slate-400">(lo que no tiene color)</span></div>
                    <select id="vz-aud-resto" class="inp text-xs">
                        <option value="normal" ${a.resto === 'normal' ? 'selected' : ''}>Normal (color del modelo)</option>
                        <option value="transparente" ${a.resto === 'transparente' ? 'selected' : ''}>Transparente</option>
                        <option value="oculto" ${a.resto === 'oculto' ? 'selected' : ''}>Oculto</option>
                    </select>
                </div>
                <div>
                    <div class="font-semibold mb-1">6 · Columnas extra de la tabla</div>
                    <div class="flex flex-wrap gap-1 mb-1">${a.columnas.map((c, i) => `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100">${escapeHtml(c)} <button type="button" data-acc="aud-col-quitar" data-i="${i}" class="text-slate-400 hover:text-red-600" title="Quitar columna"><i class="fa-solid fa-xmark"></i></button></span>`).join('') || '<span class="text-slate-400">Ninguna</span>'}</div>
                    <select id="vz-aud-col" class="inp text-xs"><option value="">+ Agregar parámetro…</option>${claves.filter(k => !a.columnas.includes(k)).map(k => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('')}</select>
                </div>
                <div>
                    <div class="font-semibold mb-1">7 · Consistencia <span class="font-normal text-slate-400">(solo alerta, resultado en la pestaña de abajo)</span></div>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cons-cod" ${a.cons.cod ? 'checked' : ''}> Código ↔ nombre de partida</label>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cons-prot" ${a.cons.prot ? 'checked' : ''}> Protocolo ↔ link de calidad</label>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cons-pcomp" ${a.cons.pcomp ? 'checked' : ''}> Partida completa · sufijos hasta
                        <select id="vz-cons-sufmax" class="inp text-xs" style="width:auto">${[0, 1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}" ${a.consSufMax === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cons-wbs" ${a.cons.wbs ? 'checked' : ''}> Código WBS → actividad</label>
                    <label class="flex items-center gap-1 py-0.5">Alcance
                        <select id="vz-cons-alcance" class="inp text-xs" style="width:auto">
                            <option value="modelo" ${a.consAlcance === 'modelo' ? 'selected' : ''}>Por modelo</option>
                            <option value="conjunta" ${a.consAlcance === 'conjunta' ? 'selected' : ''}>Conjunta (todos los modelos)</option>
                        </select></label>
                </div>
                <button type="button" data-acc="aud-limpiar" class="text-xs px-2.5 py-1.5 border border-slate-300 rounded hover:bg-slate-50" ${a.parametro ? '' : 'disabled'}><i class="fa-solid fa-eraser"></i> Quitar colores</button>
                <button type="button" data-acc="aud-f-limpiar" class="text-xs px-2.5 py-1.5 border border-slate-300 rounded hover:bg-slate-50" ${a.filtros.length ? '' : 'disabled'}><i class="fa-solid fa-filter-circle-xmark"></i> Quitar filtros</button>
            </div>
        </div>
    </div>`;
    cont.querySelectorAll('button[disabled]').forEach(b => b.disabled = true);
    dibujarAudTabla();
}

function htmlValoresAud() {
    const a = d.aud;
    if (!a.parametro) {
        return filtrosListos().length
            ? `<label class="flex items-center gap-2">Color de lo filtrado <input type="color" id="vz-aud-color-unico" value="${a.colorUnico}" style="width:1.6rem;height:1.2rem;padding:0;border:0;background:none;cursor:pointer;"></label>`
            : '<p class="text-slate-400">Elige qué colorear o agrega un filtro.</p>';
    }
    if (a.modo === 'rangos') return htmlRangosAud();
    const vals = valoresAud();
    asegurarColores(vals);
    const q = a.filtroValores.trim().toLowerCase();
    const filtrados = q ? vals.filter(x => x.valor.toLowerCase().includes(q)) : vals;
    const marcado = (val) => a.modo === 'auto' ? !a.excluidos.has(val) : a.marcados.has(val);
    const nMarc = vals.filter(x => marcado(x.valor)).length;
    return `<div class="flex items-center justify-between mb-1">
            <span class="font-semibold">Valores <span class="font-normal text-slate-400">(${nMarc} de ${vals.length} con color)</span></span>
            <span class="flex gap-2"><button type="button" data-acc="aud-todos" class="text-sky-700 hover:underline">Todos</button><button type="button" data-acc="aud-ninguno" class="text-sky-700 hover:underline">Ninguno</button></span>
        </div>
        ${vals.length > 12 ? `<input id="vz-aud-filtro-val" type="search" class="inp text-xs mb-1" placeholder="Filtrar valores…" value="${escapeHtml(a.filtroValores)}">` : ''}
        <div class="overflow-auto border border-slate-100 rounded" style="max-height: 14rem;">
            ${filtrados.slice(0, AUD_MAX_VALORES).map(x => `<label class="flex items-center gap-1.5 px-1 py-0.5 hover:bg-slate-50">
                <input type="checkbox" class="vz-aud-val" data-v="${escapeHtml(x.valor)}" ${marcado(x.valor) ? 'checked' : ''}>
                <input type="color" class="vz-aud-color" data-v="${escapeHtml(x.valor)}" value="${a.colores.get(x.valor)}" style="width:1.6rem;height:1.1rem;padding:0;border:0;background:none;cursor:pointer;">
                <span class="flex-1 truncate ${x.valor === AUD_VACIO ? 'italic text-slate-500' : ''}" title="${escapeHtml(x.valor)}">${escapeHtml(x.valor)}</span>
                <span class="text-slate-400 tabular-nums">${x.n.toLocaleString('es-PE')}</span>
            </label>`).join('') || '<p class="text-slate-400 p-1">Sin valores.</p>'}
            ${filtrados.length > AUD_MAX_VALORES ? `<p class="text-slate-400 p-1">Se listan ${AUD_MAX_VALORES} de ${filtrados.length}. Filtra para ver los demás (el coloreo usa todos).</p>` : ''}
        </div>`;
}

function htmlRangosAud() {
    const a = d.aud;
    const vals = valoresAud();
    let numericos = 0, min = Infinity, max = -Infinity;
    vals.forEach(x => { const n = aNumero(x.valor === AUD_VACIO ? null : x.valor); if (n != null) { numericos += x.n; min = Math.min(min, n); max = Math.max(max, n); } });
    const total = vals.reduce((s, x) => s + x.n, 0);
    const cuenta = a.rangos.map(() => 0);
    const enAlcance = new Set(modelosAud().map(m => m.id));
    modelosAud().forEach(m => m.elementos.forEach(el => { const g = grupoDe(el, enAlcance); if (g) cuenta[Number(g.clave.slice(1))]++; }));
    const f = (n) => n.toLocaleString('es-PE', { maximumFractionDigits: 4 });
    return `<div class="font-semibold mb-1">Rangos <span class="font-normal text-slate-400">(${numericos.toLocaleString('es-PE')} de ${total.toLocaleString('es-PE')} con número${numericos ? `; de ${f(min)} a ${f(max)}` : ''})</span></div>
        <p class="text-slate-400 mb-1">Desde y hasta incluidos; vacío = sin límite. Si un valor cae en dos rangos, gana el primero.</p>
        <table class="w-full mb-1"><tbody>
            ${a.rangos.map((r, i) => `<tr>
                <td class="pr-1"><input type="text" inputmode="decimal" class="inp text-xs vz-aud-rango" data-i="${i}" data-k="desde" value="${escapeHtml(r.desde ?? '')}" placeholder="desde"></td>
                <td class="pr-1"><input type="text" inputmode="decimal" class="inp text-xs vz-aud-rango" data-i="${i}" data-k="hasta" value="${escapeHtml(r.hasta ?? '')}" placeholder="hasta"></td>
                <td class="pr-1"><input type="color" class="vz-aud-rango" data-i="${i}" data-k="color" value="${r.color}" style="width:1.6rem;height:1.2rem;padding:0;border:0;background:none;cursor:pointer;"></td>
                <td class="pr-1 text-right text-slate-400 tabular-nums w-10">${cuenta[i].toLocaleString('es-PE')}</td>
                <td><button type="button" data-acc="aud-rango-quitar" data-i="${i}" class="text-slate-400 hover:text-red-600" title="Quitar rango"><i class="fa-solid fa-xmark"></i></button></td>
            </tr>`).join('')}
        </tbody></table>
        <div class="flex gap-3">
            <button type="button" data-acc="aud-rango-mas" class="text-sky-700 hover:underline"><i class="fa-solid fa-plus"></i> Agregar rango</button>
            ${numericos ? `<button type="button" data-acc="aud-rango-auto" class="text-sky-700 hover:underline" title="Reemplaza los rangos por 5 tramos iguales entre el mínimo y el máximo">5 rangos automáticos</button>` : ''}
        </div>`;
}

/** Filas de la tabla: elementos coloreados y visibles por el usuario (casillas + filtro de nivel). */
function filasAud() {
    const a = d.aud;
    const filas = [];
    modelosAud().forEach(m => m.elementos.forEach(el => { if (el.audGrupo && el.userVis && pasaFiltro(el)) filas.push(el); }));
    const base = (x, y) => (a.orden.get(x.audGrupo.clave) ?? 0) - (a.orden.get(y.audGrupo.clave) ?? 0) || x.modelo.id - y.modelo.id || comparar(valorCol(x, '_id'), valorCol(y, '_id'), 1);
    const crit = a.ordenCols.filter(c => c.k);
    filas.sort((x, y) => {
        for (const c of crit) { const r = comparar(valorCol(x, c.k), valorCol(y, c.k), c.dir); if (r) return r; }
        return base(x, y);
    });
    return filas;
}

const COLS_FIJAS = { _color: 'Valor coloreado', _modelo: 'Modelo', _id: 'ID', _cat: 'Categoría', _fam: 'Familia', _tipo: 'Tipo', _nivel: 'Nivel', area: 'Área (m²)', longitud: 'Longitud (m)', volumen: 'Volumen (m³)' };
function nombreCol(k) { return COLS_FIJAS[k] || (k.startsWith('p:') ? k.slice(2) : k); }

/** Valor de una columna para ordenar: número (metrados, posición del color) o texto ('' = vacío). */
function valorCol(el, k) {
    const u = el.obj.userData || {};
    if (k === '_color') return d.aud.orden.get(el.audGrupo?.clave) ?? null;
    if (k === '_modelo') return el.modelo.archivo;
    if (k === '_id') return textoValor(u.id);
    if (k === 'area' || k === 'longitud' || k === 'volumen') return metradosDe(el)[k];
    if (AUD_ESPECIALES[k]) { const s = valorDe(el, k); return s === AUD_VACIO ? '' : s; }
    if (k.startsWith('p:')) return textoParam(k.slice(2), u.params?.[k.slice(2)]);
    return '';
}

/** Compara dos valores: números como números, textos en orden natural (2 antes que 10); vacíos siempre al final. */
function comparar(x, y, dir) {
    const vx = x == null || x === '', vy = y == null || y === '';
    if (vx || vy) return vx === vy ? 0 : vx ? 1 : -1;
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
    return String(x).localeCompare(String(y), 'es', { numeric: true, sensitivity: 'base' }) * dir;
}

/** Valor por el que se agrupa (Modelo, valor coloreado, categoría… o un parámetro). */
function valorGrupo(el, k) {
    if (k === '_modelo') return el.modelo.archivo;
    if (k === '_color') return el.audGrupo.etiqueta;
    return valorDe(el, k);
}
function nombreGrupo(k) { return k === '_modelo' ? 'Modelo' : k === '_color' ? 'Valor coloreado' : etiquetaParam(k); }

// Parámetros numéricos que se suman en el Detalle (subtotal por grupo y total). Lo fija htmlTablaAud
// antes de agrupar; en el resto de usos queda vacío y no cuesta nada.
let colsSuma = [];

function totVacio() { return { n: 0, area: 0, longitud: 0, volumen: 0, p: {} }; }
function sumar(tot, el) {
    const mt = metradosDe(el);
    tot.n++;
    ['area', 'longitud', 'volumen'].forEach(k => { if (mt[k] != null) tot[k] += mt[k]; });
    if (colsSuma.length) {
        const pr = el.obj.userData?.params;
        colsSuma.forEach(c => { const n = numParam(el.modelo, c, pr?.[c]); if (n != null) tot.p[c] = (tot.p[c] || 0) + n; });
    }
}

/** Unidad del parámetro según el add-in (scene.extras.unidadesParametros, paralelo a parametros); '' si no tiene. */
function unidadParam(m, c) {
    if (!m.unidades) {
        m.unidades = new Map();
        const ps = m.extras?.parametros, us = m.extras?.unidadesParametros;
        if (Array.isArray(ps) && Array.isArray(us)) ps.forEach((nom, i) => { const u = us[i]; if (typeof u === 'string' && u.trim() && !/^general$/i.test(u.trim())) m.unidades.set(nom, u.trim()); });
    }
    return m.unidades.get(c) || '';
}

/** Número "puro": 3.20, 12, -1,5 (no 2.01.04, fechas, textos ni Sí/No). */
const RE_NUM_PURO = /^[+-]?\d+(?:[.,]\d+)?$/;
function numPuro(x) {
    if (typeof x === 'number') return isFinite(x) ? x : null;
    if (typeof x !== 'string') return null;
    const t = x.trim();
    return RE_NUM_PURO.test(t) ? parseFloat(t.replace(',', '.')) : null;
}
/** Valor numérico de una celda de parámetro para sumar (con unidad del add-in se acepta "3.20 m"). */
function numParam(m, c, x) {
    if (x == null || x === '' || typeof x === 'boolean' || esParamSiNo(c)) return null;
    const n = numPuro(x);
    if (n != null) return n;
    return unidadParam(m, c) && typeof x === 'string' && !/^\s*\d{4}-\d{2}-\d{2}/.test(x) ? aNumero(x) : null;
}

/**
 * ¿Se suma la columna? Automático: tiene unidad del add-in en todos los modelos con valores, o todos los
 * valores no vacíos son números puros (un solo texto basta para no sumar). El botón Σ fuerza o quita.
 * Devuelve { suma, candidata } (candidata = tiene algún número, se muestra el botón Σ).
 */
function estadoSuma(c, filas) {
    if (esParamSiNo(c)) return { suma: false, candidata: false };
    let alguno = false, todos = true, conUnidad = true;
    for (const el of filas) {
        const x = el.obj.userData?.params?.[c];
        if (x == null || (typeof x === 'string' && !x.trim())) continue;
        const n = numParam(el.modelo, c, x);
        if (n != null) alguno = true; else todos = false;
        if (!unidadParam(el.modelo, c)) conUnidad = false;
        if (!todos && !conUnidad && alguno) break;
    }
    const auto = alguno && (todos || conUnidad);
    const f = d.aud.sumas[c];
    return { suma: alguno && (typeof f === 'boolean' ? f : auto), candidata: alguno, auto };
}

/**
 * Agrupa las filas (ya ordenadas) en hasta 5 niveles: [{ clave, etiqueta, ruta, filas, hijos, tot }].
 * Los grupos se ordenan por nombre (vacío al final) o por cantidad / metrado de mayor a menor.
 */
function agruparFilas(filas, niveles) {
    const a = d.aud;
    const armar = (lista, nivel, rutaPadre) => {
        const k = niveles[nivel];
        const mapa = new Map();
        lista.forEach(el => {
            const val = valorGrupo(el, k);
            if (!mapa.has(val)) mapa.set(val, []);
            mapa.get(val).push(el);
        });
        const grupos = [...mapa.entries()].map(([val, fs]) => {
            const ruta = rutaPadre ? `${rutaPadre}\u0001${val}` : val;
            const tot = totVacio();
            fs.forEach(el => sumar(tot, el));
            return { clave: val, etiqueta: val, ruta, nivel, filas: fs, tot, hijos: nivel + 1 < niveles.length ? armar(fs, nivel + 1, ruta) : null };
        });
        const og = a.ordenGrupos;
        grupos.sort((x, y) => {
            if (og !== 'nombre') { const r = (y.tot[og] || 0) - (x.tot[og] || 0); if (r) return r; }
            if (k === '_color') return (a.orden.get(x.filas[0].audGrupo.clave) ?? 0) - (a.orden.get(y.filas[0].audGrupo.clave) ?? 0);
            return comparar(x.clave === AUD_VACIO ? '' : x.clave, y.clave === AUD_VACIO ? '' : y.clave, 1);
        });
        return grupos;
    };
    return armar(filas, 0, '');
}

function nivelesGrupo() { return d.aud.grupos.filter(Boolean); }

function resumenAud(filas) {
    const grupos = new Map();
    const tot = totVacio();
    filas.forEach(el => {
        const g = el.audGrupo;
        if (!grupos.has(g.clave)) grupos.set(g.clave, { etiqueta: g.etiqueta, hex: g.hex, ...totVacio() });
        sumar(grupos.get(g.clave), el);
        sumar(tot, el);
    });
    const orden = (x) => d.aud.orden.get([...grupos.entries()].find(([, r]) => r === x)?.[0]) ?? 0;
    return { grupos: [...grupos.values()].sort((x, y) => orden(x) - orden(y)), tot };
}

function leerDecimales() {
    try { const n = Number(localStorage.getItem('visor_decimales')); return Number.isInteger(n) && n >= 0 && n <= 6 && localStorage.getItem('visor_decimales') !== null ? n : 2; } catch (e) { return 2; }
}
const fmtMet = (n) => n == null ? '—' : n.toLocaleString('es-PE', { minimumFractionDigits: d.aud.decimales, maximumFractionDigits: d.aud.decimales });
/** Valor completo (sin redondear) para el texto de ayuda. */
const numCompleto = (n) => n == null ? '' : String(parseFloat(n.toPrecision(12)));

function htmlAgrupar(claves) {
    const a = d.aud;
    const opciones = (sel, excluir) => `<option value="">— Sin agrupar —</option>
        <optgroup label="Datos del elemento">${['_modelo', '_color', '_cat', '_fam', '_tipo', '_nivel'].filter(k => !excluir.includes(k)).map(k => `<option value="${k}" ${sel === k ? 'selected' : ''}>${escapeHtml(nombreGrupo(k))}</option>`).join('')}</optgroup>
        <optgroup label="Parámetros">${claves.filter(k => !excluir.includes(k)).map(k => `<option value="${escapeHtml(k)}" ${sel === k ? 'selected' : ''}>${escapeHtml(k)}</option>`).join('')}</optgroup>`;
    // Cascada: se ve el nivel i solo si los anteriores están definidos
    let selects = '';
    for (let i = 0; i < AUD_MAX_GRUPOS; i++) {
        if (i > 0 && !a.grupos[i - 1]) break;
        selects += `${i ? `<span class="text-slate-500">${i + 1}.º</span>` : ''}<select class="vz-aud-g inp text-xs" data-i="${i}" style="width: 10rem;">${opciones(a.grupos[i], a.grupos.slice(0, i))}</select>`;
    }
    const og = (k, t) => `<option value="${k}" ${a.ordenGrupos === k ? 'selected' : ''}>${t}</option>`;
    return `<div class="flex flex-wrap items-center gap-1.5 mb-2">
        <span class="text-slate-500" title="Decimales que se muestran. Sumas y CSV usan el valor completo.">Decimales</span>
        <select id="vz-aud-dec" class="inp text-xs" style="width: auto;">${[0, 1, 2, 3, 4, 5, 6].map(n => `<option value="${n}" ${a.decimales === n ? 'selected' : ''}>${n}</option>`).join('')}</select>
        <span class="w-px h-4 bg-slate-200 mx-1"></span>
        <span class="text-slate-500"><i class="fa-solid fa-layer-group"></i> Agrupar por</span>
        ${selects}
        ${a.grupos[0] ? `<span class="text-slate-500 ml-1">Grupos por</span><select id="vz-aud-og" class="inp text-xs" style="width: auto;">${og('nombre', 'Nombre')}${og('n', 'Cantidad (mayor primero)')}${og('area', 'Área (mayor primero)')}${og('longitud', 'Longitud (mayor primero)')}${og('volumen', 'Volumen (mayor primero)')}</select>` : ''}
        ${a.ordenCols.length ? `<span class="text-slate-500 ml-1">Orden: ${a.ordenCols.map(c => `${escapeHtml(nombreCol(c.k))} ${c.dir > 0 ? '↑' : '↓'}`).join(', ')}</span> <button type="button" data-acc="aud-orden-quitar" class="text-sky-700 hover:underline">quitar orden</button>` : '<span class="text-slate-400 ml-1">Clic en un encabezado para ordenar; Shift+clic agrega otro criterio.</span>'}
    </div>`;
}

function htmlTablaAud() {
    const a = d.aud;
    colsSuma = [];
    if (!audActiva()) return '<p class="text-slate-400 p-2">Elige qué colorear o agrega un filtro para ver la tabla.</p>';
    const filas = filasAud();
    const { grupos: valores, tot } = resumenAud(filas);
    const niveles = nivelesGrupo();
    const sw = (hex) => `<span class="inline-block w-3 h-3 rounded-sm align-middle" style="background:${hex}"></span>`;
    const cab = `<div class="flex flex-wrap items-center gap-2 mb-2">
        <span class="text-slate-500 flex-1">${tot.n.toLocaleString('es-PE')} elemento(s) coloreado(s) y visible(s) · ${valores.length} ${a.modo === 'rangos' ? 'rango(s)' : 'valor(es)'}</span>
        ${niveles.length ? `<button type="button" data-acc="aud-desplegar-todo" class="px-2 py-1 border border-slate-300 rounded hover:bg-slate-50" title="Desplegar todos los grupos"><i class="fa-solid fa-angles-down"></i></button><button type="button" data-acc="aud-plegar-todo" class="px-2 py-1 border border-slate-300 rounded hover:bg-slate-50" title="Plegar todos los grupos"><i class="fa-solid fa-angles-up"></i></button>` : ''}
        <button type="button" data-acc="aud-csv" data-k="detalle" class="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50" ${tot.n ? '' : 'disabled'}><i class="fa-solid fa-file-csv"></i> CSV detalle</button>
        <button type="button" data-acc="aud-csv" data-k="resumen" class="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50" ${tot.n ? '' : 'disabled'}><i class="fa-solid fa-file-csv"></i> CSV resumen</button>
    </div>${filtrosListos().length ? `<div class="mb-2 px-2 py-1 rounded flex flex-wrap items-center gap-2" style="background: var(--accent-ring, #fef3c7);"><i class="fa-solid fa-filter"></i> <span class="flex-1">${filtrosListos().map(f => escapeHtml(textoFiltro(f))).join(a.logica === 'o' ? ' <b>O</b> ' : ' · ')}</span><button type="button" data-acc="aud-f-limpiar" class="text-sky-700 hover:underline">Quitar filtros</button></div>` : ''}${htmlAgrupar(clavesParametros(modelosAud()))}`;
    if (!tot.n) return cab + '<p class="text-slate-400 p-2">No hay elementos coloreados visibles.</p>';
    const thFijo = (t, der) => `<th class="py-1 px-1.5 font-semibold whitespace-nowrap ${der ? 'text-right' : 'text-left'}">${escapeHtml(t)}</th>`;
    const sinMet = !filas.some(el => { const m = metradosDe(el); return m.area != null || m.longitud != null || m.volumen != null; });
    const respaldo = filas.filter(el => Object.values(metradosDe(el).origen).some(o => !o.endsWith('del add-in'))).length;
    const avisoMet = sinMet ? '<p class="text-[11px] text-slate-400 mt-1">Estos modelos no traen metrados (metrados, area_m2 / longitud_m / volumen_m3 ni parámetros Área/Longitud/Volumen).</p>'
        : respaldo ? `<p class="text-[11px] mt-1" style="color: var(--warn, #c2410c);"><i class="fa-solid fa-triangle-exclamation"></i> ${respaldo.toLocaleString('es-PE')} elemento(s) usan el parámetro Área/Longitud/Volumen de Revit porque no traen metrados del add-in (metrados ni area_m2 / longitud_m / volumen_m3): ese valor puede venir redondeado. Pasa el mouse por la celda para ver el origen.</p>` : '';
    const celdasMet = (t) => ['area', 'longitud', 'volumen'].map(k => {
        const val = t[k];
        const ayuda = val == null ? '' : `${numCompleto(val)}${t.origen ? ` · ${t.origen[k]}` : ''}`;
        return `<td class="px-1.5 text-right tabular-nums" ${ayuda ? `title="${escapeHtml(ayuda)}"` : ''}>${fmtMet(val)}</td>`;
    }).join('');
    // Columnas de parámetros sumadas (solo Detalle): la etiqueta del grupo ocupa hasta la primera de ellas
    let clavesDet = [], primeraSuma = -1;
    const celdasSuma = (t) => primeraSuma < 0 ? '' : clavesDet.slice(primeraSuma).map(k => {
        const c = k.startsWith('p:') ? k.slice(2) : null;
        if (!c || !colsSuma.includes(c)) return '<td></td>';
        const val = t.p?.[c];
        return `<td class="px-1.5 text-right tabular-nums" ${val != null ? `title="${escapeHtml(numCompleto(val))}"` : ''}>${val != null ? fmtMet(val) : ''}</td>`;
    }).join('');
    const filaGrupo = (g, ancho, extraTd = '') => {
        const plegado = !a.desplegados.has(g.ruta);
        return `<tr class="cursor-pointer font-semibold" style="background: var(--bg-soft, #f6f3ec);" data-acc="aud-plegar" data-g="${escapeHtml(g.ruta)}" title="Clic para ${plegado ? 'desplegar' : 'plegar'}">
            <td colspan="${primeraSuma < 0 ? ancho : primeraSuma}" class="px-1.5 py-1" style="padding-left:${0.4 + g.nivel * 1.1}rem"><i class="fa-solid ${plegado ? 'fa-caret-right' : 'fa-caret-down'} w-3 text-slate-400"></i> <span class="text-slate-500 font-normal">${escapeHtml(nombreGrupo(niveles[g.nivel]))}:</span> ${escapeHtml(g.etiqueta)} <span class="text-slate-400 font-normal">(${g.tot.n.toLocaleString('es-PE')})</span></td>
            ${celdasSuma(g.tot)}${extraTd}${celdasMet(g.tot)}</tr>`;
    };
    const filaTotal = (ancho, tot) => `<tr class="font-semibold border-t border-slate-300"><td colspan="${primeraSuma < 0 ? ancho : primeraSuma}" class="px-1.5 py-1">Total</td>${celdasSuma(tot)}${celdasMet(tot)}</tr>`;

    if (a.tabla === 'resumen') {
        const filasValor = (lista, sangria) => {
            const r = resumenAud(lista).grupos;
            return r.map(g => `<tr class="border-b border-slate-100"><td class="px-1.5 py-1" style="padding-left:${0.4 + sangria * 1.1}rem">${sw(g.hex)} ${escapeHtml(g.etiqueta)}</td><td class="px-1.5 text-right tabular-nums">${g.n.toLocaleString('es-PE')}</td>${celdasMet(g)}</tr>`).join('');
        };
        let cuerpo = '';
        if (niveles.length) {
            const pintarGrupos = (gs) => gs.forEach(g => {
                cuerpo += filaGrupo(g, 1, `<td class="px-1.5 text-right tabular-nums">${g.tot.n.toLocaleString('es-PE')}</td>`);
                if (!a.desplegados.has(g.ruta)) return;
                if (g.hijos) pintarGrupos(g.hijos); else cuerpo += filasValor(g.filas, g.nivel + 1);
            });
            pintarGrupos(agruparFilas(filas, niveles));
        } else cuerpo = filasValor(filas, 0);
        return cab + `<div class="overflow-auto vz-scroll"><table class="w-full">
            <thead class="sticky top-0" style="background: var(--bg-card, #fff);"><tr class="border-b border-slate-200">${thFijo(!a.parametro ? 'Filtro' : a.modo === 'rangos' ? 'Rango' : etiquetaParam(a.parametro))}${thFijo('Elementos', 1)}${thFijo('Área (m²)', 1)}${thFijo('Longitud (m)', 1)}${thFijo('Volumen (m³)', 1)}</tr></thead>
            <tbody>${cuerpo}<tr class="font-semibold border-t border-slate-300"><td class="px-1.5 py-1">Total</td><td class="px-1.5 text-right tabular-nums">${tot.n.toLocaleString('es-PE')}</td>${celdasMet(tot)}</tr></tbody></table></div>${avisoMet}`;
    }

    // Detalle
    const selSet = new Set(d.sel);
    const cols = a.columnas.filter(c => c !== a.parametro);
    const varios = d.modelos.length > 1;
    const conParam = !!a.parametro && !AUD_ESPECIALES[a.parametro];
    const claves = ['_color', ...(varios ? ['_modelo'] : []), '_id', '_cat', '_fam', '_tipo', '_nivel', ...(conParam ? [`p:${a.parametro}`] : []), ...cols.map(c => `p:${c}`)];
    const ancho = claves.length;
    // Sumas de parámetros numéricos
    const sumaDe = new Map();
    claves.forEach(k => { if (k.startsWith('p:')) sumaDe.set(k.slice(2), estadoSuma(k.slice(2), filas)); });
    colsSuma = [...sumaDe].filter(([, e]) => e.suma).map(([c]) => c);
    clavesDet = claves;
    primeraSuma = claves.findIndex(k => k.startsWith('p:') && colsSuma.includes(k.slice(2)));
    const totD = totVacio();
    if (colsSuma.length) filas.forEach(el => sumar(totD, el));
    const th = (k) => {
        const i = a.ordenCols.findIndex(c => c.k === k);
        const c = a.ordenCols[i];
        const flecha = c ? `<i class="fa-solid ${c.dir > 0 ? 'fa-arrow-up' : 'fa-arrow-down'} text-[10px]" style="color: var(--accent);"></i>${a.ordenCols.length > 1 ? `<sup>${i + 1}</sup>` : ''}` : '';
        const es = k.startsWith('p:') ? sumaDe.get(k.slice(2)) : null;
        const der = k === 'area' || k === 'longitud' || k === 'volumen' || !!es?.suma;
        const texto = k === '_color' ? '' : nombreCol(k);
        const sigma = es?.candidata ? `<button type="button" data-acc="aud-suma" data-k="${escapeHtml(k.slice(2))}" class="ml-1 px-1 rounded font-bold" style="${es.suma ? 'color: var(--accent);' : 'color: #94a3b8; text-decoration: line-through;'}" title="${es.suma ? 'Se suma en subtotales y total' : 'No se suma'} (${typeof a.sumas[k.slice(2)] === 'boolean' ? 'elegido a mano' : 'automático'}). Clic para ${es.suma ? 'no sumar' : 'sumar'}.">Σ</button>` : '';
        return `<th class="py-1 px-1.5 font-semibold whitespace-nowrap cursor-pointer select-none hover:underline ${der ? 'text-right' : 'text-left'}" data-acc="aud-orden" data-k="${escapeHtml(k)}" title="Clic: ordenar · Shift+clic: agregar criterio">${escapeHtml(texto)}${k === '_color' ? '<i class="fa-solid fa-palette text-slate-300"></i>' : ''} ${flecha}${sigma}</th>`;
    };
    const td = (x, cls = '') => `<td class="px-1.5 py-0.5 ${cls}">${escapeHtml(x)}</td>`;
    const filaEl = (el) => {
        const u = el.obj.userData || {}, mt = metradosDe(el);
        return `<tr class="border-b border-slate-100 cursor-pointer ${selSet.has(el) ? 'vz-sel' : 'hover:bg-slate-50'}" data-el="${escapeHtml(el.key)}" title="Clic: seleccionar · Doble clic: encuadrar">
            <td class="px-1.5" style="padding-left:${0.4 + niveles.length * 1.1}rem">${sw(el.audGrupo.hex)}</td>
            ${varios ? td(el.modelo.archivo, 'whitespace-nowrap') : ''}${td(u.id ?? '')}${td(u.cat ?? el.cat)}${td(u.fam ?? '')}${td(u.tipo ?? '')}${td(el.nivel, 'whitespace-nowrap')}
            ${conParam ? td(valorDe(el, a.parametro), colsSuma.includes(a.parametro) ? 'text-right tabular-nums' : '') : ''}
            ${cols.map(c => td(textoParam(c, u.params?.[c]), colsSuma.includes(c) ? 'text-right tabular-nums' : '')).join('')}
            ${celdasMet(mt)}
        </tr>`;
    };
    let cuerpo = '', mostradas = 0, quedan = 0;
    if (niveles.length) {
        const pintarGrupos = (gs) => gs.forEach(g => {
            if (mostradas >= a.filas) { if (a.desplegados.has(g.ruta)) quedan += g.tot.n; return; }
            cuerpo += filaGrupo(g, ancho);
            if (!a.desplegados.has(g.ruta)) return;
            if (g.hijos) return pintarGrupos(g.hijos);
            const lote = g.filas.slice(0, a.filas - mostradas);
            lote.forEach(el => { cuerpo += filaEl(el); });
            mostradas += lote.length;
            quedan += g.filas.length - lote.length;
        });
        pintarGrupos(agruparFilas(filas, niveles));
    } else {
        filas.slice(0, a.filas).forEach(el => { cuerpo += filaEl(el); });
        mostradas = Math.min(filas.length, a.filas);
        quedan = filas.length - mostradas;
    }
    const html = cab + `<div class="overflow-auto vz-scroll"><table class="w-full">
        <thead class="sticky top-0" style="background: var(--bg-card, #fff);"><tr class="border-b border-slate-200">${claves.map(th).join('')}${th('area')}${th('longitud')}${th('volumen')}</tr></thead>
        <tbody>${cuerpo}${quedan ? '' : filaTotal(ancho, colsSuma.length ? totD : tot)}</tbody></table>
        ${quedan ? `<button type="button" data-acc="aud-mas" class="text-sky-700 hover:underline p-1">Ver ${Math.min(AUD_MAX_FILAS, quedan)} más (de ${quedan} restantes; el CSV lleva todo)</button>
            <p class="px-1.5 py-1 font-semibold">Total: ${tot.n.toLocaleString('es-PE')} elementos · Área ${fmtMet(tot.area)} m² · Longitud ${fmtMet(tot.longitud)} m · Volumen ${fmtMet(tot.volumen)} m³${colsSuma.map(c => ` · ${escapeHtml(c)} ${fmtMet(totD.p[c] ?? 0)}`).join('')}</p>` : ''}
    </div>${avisoMet}`;
    colsSuma = [];
    return html;
}

function dibujarAudValoresBase() {
    const c = raiz?.querySelector('#vz-aud-valores');
    if (c) c.innerHTML = htmlValoresAud();
}
function dibujarAudTablaBase() {
    const c = raiz?.querySelector('#vz-aud-tabla');
    if (!c) return;
    if (!d.aud.abierta) { c.innerHTML = '<p class="text-slate-400 p-2">Activa la <b>Auditoría</b> (panel derecho) para ver aquí el detalle y el resumen con metrados.</p>'; return; }
    const caja = c.querySelector('.overflow-auto');
    const sc = caja ? caja.scrollTop : 0;
    c.innerHTML = htmlTablaAud();
    const nueva = c.querySelector('.overflow-auto');
    if (nueva) nueva.scrollTop = sc;
    c.querySelectorAll('button[disabled]').forEach(b => b.disabled = true);
}

/** Resalta en la tabla las filas seleccionadas sin redibujarla. */
function marcarFilasAud() {
    const c = raiz?.querySelector('#vz-aud-tabla');
    if (!c || !d.aud.abierta) return;
    const set = new Set(d.sel.map(el => el.key));
    let primera = null;
    c.querySelectorAll('tr[data-el]').forEach(tr => {
        const si = set.has(tr.dataset.el);
        tr.classList.toggle('vz-sel', si);
        tr.classList.toggle('hover:bg-slate-50', !si);
        if (si && !primera) primera = tr;
    });
    if (primera && !ui.plegado && (ui.abajo === 'detalle' || ui.abajo === 'resumen')) primera.scrollIntoView({ block: 'nearest' });
}

// ---------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------
function celdaCsv(x) {
    if (x == null) return '';
    if (typeof x === 'number') {
        // número completo (sin redondear); toPrecision(12) solo quita el ruido de coma flotante de las sumas
        if (!isFinite(x)) return '';
        const t = parseFloat(x.toPrecision(12));
        const s = String(t);
        return /e/i.test(s) ? t.toFixed(20).replace(/\.?0+$/, '') : s;
    }
    const s = String(x);
    return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function descargarCsv(tipo) {
    const a = d.aud;
    const filas = filasAud();
    if (!filas.length) return;
    const niveles = nivelesGrupo();
    const nomParam = !a.parametro ? 'Filtro' : a.modo === 'rangos' ? `${etiquetaParam(a.parametro)} (rango)` : etiquetaParam(a.parametro);
    const colsGrupo = niveles.map((k, i) => `Grupo ${i + 1}: ${nombreGrupo(k)}`);
    // En el orden de la tabla: grupos (si hay) y dentro, el orden elegido
    const ordenadas = [];
    if (niveles.length) {
        const recorrer = (gs, ruta) => gs.forEach(g => g.hijos ? recorrer(g.hijos, [...ruta, g.etiqueta]) : g.filas.forEach(el => ordenadas.push({ el, ruta: [...ruta, g.etiqueta] })));
        recorrer(agruparFilas(filas, niveles), []);
    } else filas.forEach(el => ordenadas.push({ el, ruta: [] }));
    const sinVacio = (s) => s === AUD_VACIO ? '' : s;
    let tabla;
    if (tipo === 'resumen') {
        tabla = [[...colsGrupo, nomParam, 'Elementos', 'Área (m²)', 'Longitud (m)', 'Volumen (m³)']];
        if (niveles.length) {
            const recorrer = (gs, ruta) => gs.forEach(g => {
                if (g.hijos) return recorrer(g.hijos, [...ruta, g.etiqueta]);
                resumenAud(g.filas).grupos.forEach(r => tabla.push([...[...ruta, g.etiqueta].map(sinVacio), r.etiqueta, r.n, r.area, r.longitud, r.volumen]));
            });
            recorrer(agruparFilas(filas, niveles), []);
        } else resumenAud(filas).grupos.forEach(r => tabla.push([r.etiqueta, r.n, r.area, r.longitud, r.volumen]));
        const { tot } = resumenAud(filas);
        tabla.push([...niveles.map(() => ''), 'Total', tot.n, tot.area, tot.longitud, tot.volumen]);
    } else {
        const cols = a.columnas.filter(c => c !== a.parametro);
        const conParam = !!a.parametro && !AUD_ESPECIALES[a.parametro];
        tabla = [[...colsGrupo, 'Modelo', 'Archivo Revit', 'ID', 'UID', 'Categoría', 'Familia', 'Tipo', 'Nivel', ...(conParam ? [a.parametro] : []), ...(a.parametro && a.modo === 'rangos' ? ['Rango'] : []), ...cols, 'Área (m²)', 'Longitud (m)', 'Volumen (m³)']];
        ordenadas.forEach(({ el, ruta }) => {
            const u = el.obj.userData || {}, mt = metradosDe(el);
            tabla.push([...ruta.map(sinVacio), el.modelo.archivo, el.modelo.extras?.archivo ?? '', u.id ?? '', u.uid ?? '', u.cat ?? el.cat, u.fam ?? '', u.tipo ?? '', el.nivel,
                ...(conParam ? [sinVacio(valorDe(el, a.parametro))] : []),
                ...(a.parametro && a.modo === 'rangos' ? [el.audGrupo.etiqueta] : []),
                ...cols.map(c => textoParam(c, u.params?.[c])), mt.area, mt.longitud, mt.volumen]);
        });
    }
    const texto = '﻿' + tabla.map(f => f.map(celdaCsv).join(',')).join('\r\n');
    const blob = new Blob([texto], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const enlace = document.createElement('a');
    const hoy = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Lima' });
    const base = (a.parametro ? etiquetaParam(a.parametro) : 'filtros').replace(/[^\w\-áéíóúñÁÉÍÓÚÑ]+/g, '_').slice(0, 40);
    enlace.href = url;
    enlace.download = `auditoria_${tipo}_${base}_${hoy}.csv`;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------------------------------------------------------------------
// Plantillas (Supabase: visor_plantillas)
// ---------------------------------------------------------------------
function faltaTabla(error) {
    const m = `${error?.code || ''} ${error?.message || ''}`;
    return /42P01|PGRST205/.test(m) || (/visor_plantillas/.test(m) && /does not exist|schema cache|no existe/i.test(m));
}

async function cargarPlantillas() {
    const a = d.aud;
    const { data, error } = await supabaseClient.from('visor_plantillas').select('*').order('nombre');
    if (!v) return;
    if (error) {
        a.plantillas = [];
        a.errorPlantillas = faltaTabla(error) ? 'Falta ejecutar sql/027_visor_plantillas.sql en Supabase.' : `No se pudieron leer las plantillas: ${error.message}`;
    } else {
        a.plantillas = data || [];
        a.errorPlantillas = '';
        if (a.plantillaSel && !a.plantillas.some(p => String(p.id) === a.plantillaSel)) a.plantillaSel = '';
    }
    const c = raiz?.querySelector('#vz-aud-plantillas');
    if (c) conservarScroll(() => { c.innerHTML = htmlPlantillas(); });
}

function htmlPlantillas() {
    const a = d.aud;
    if (a.plantillas === null) return '<span class="text-xs text-slate-400"><i class="fa-solid fa-spinner fa-spin"></i> Plantillas…</span>';
    if (a.errorPlantillas) return `<span class="text-xs text-red-600">${escapeHtml(a.errorPlantillas)}</span>`;
    if (a.guardandoComo) {
        return `<input id="vz-aud-nombre" type="text" maxlength="120" class="inp text-xs" style="width: 14rem;" placeholder="Nombre de la plantilla">
            <button type="button" data-acc="aud-guardar-nueva" class="text-xs px-2 py-1 bg-sky-600 text-white rounded hover:bg-sky-700">Guardar</button>
            <button type="button" data-acc="aud-guardar-cancelar" class="text-xs px-2 py-1 border border-slate-300 rounded hover:bg-slate-50">Cancelar</button>`;
    }
    const p = a.plantillas.find(x => String(x.id) === a.plantillaSel);
    const editable = puedeEditarPlantilla(p);
    const autor = (x) => {
        if (x.creado_por && x.creado_por === state.currentUser?.id) return ' (tuya)';
        const per = state.perfilesTodosCache.find(y => y.id === x.creado_por);
        return per ? ` (${nombreFormateado(per)})` : '';
    };
    const b = (acc, icono, txt, titulo, ok = true) => `<button type="button" data-acc="${acc}" title="${titulo}" class="text-xs px-2 py-1 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40" ${ok ? '' : 'disabled'}><i class="fa-solid ${icono}"></i> ${txt}</button>`;
    return `<select id="vz-aud-plantilla" class="inp text-xs" style="width: 14rem;">
            <option value="">— Plantillas (${a.plantillas.length}) —</option>
            ${a.plantillas.map(x => `<option value="${x.id}" ${String(x.id) === a.plantillaSel ? 'selected' : ''}>${escapeHtml(x.nombre + autor(x))}</option>`).join('')}
        </select>
        ${b('aud-aplicar', 'fa-check', 'Aplicar', 'Usar la configuración de la plantilla', !!p)}
        ${state.isVisitante ? '' : b('aud-actualizar', 'fa-floppy-disk', 'Actualizar', editable ? 'Sobrescribir la plantilla con la configuración actual' : 'Solo su autor o un admin puede cambiarla', editable && hayConfigPlantilla())}
        ${state.isVisitante ? '' : b('aud-eliminar', 'fa-trash', 'Eliminar', editable ? 'Eliminar la plantilla' : 'Solo su autor o un admin puede eliminarla', editable)}
        ${state.isVisitante ? '' : b('aud-guardar-como', 'fa-plus', 'Guardar como…', 'Guardar la configuración actual como plantilla nueva', hayConfigPlantilla())}`;
}

const hayConfigPlantilla = () => audActiva() || d.clash.abierta || d.aud.cons.cod || d.aud.cons.prot || d.aud.cons.pcomp || d.aud.cons.wbs;

function configActual() {
    const a = d.aud;
    const valores = {};
    if (a.modo === 'seleccion') a.marcados.forEach(val => { valores[val] = a.colores.get(val); });
    else if (a.modo === 'auto') valoresAud().forEach(({ valor }) => { valores[valor] = a.colores.get(valor); });
    return {
        modelos: [...a.modelos].map(id => d.modelos.find(m => m.id === id)).filter(Boolean)
            .map(m => ({ modelo_id: m.extras?.modelo_id ?? null, archivo: m.extras?.archivo ?? m.archivo })),
        parametro: a.parametro,
        modo: a.modo,
        valores,
        excluidos: a.modo === 'auto' ? [...a.excluidos] : [],
        rangos: a.modo === 'rangos' ? a.rangos.map(r => ({ desde: r.desde, hasta: r.hasta, color: r.color })) : [],
        resto: a.resto,
        columnas: [...a.columnas],
        grupos: a.grupos.filter(Boolean),
        orden_grupos: a.ordenGrupos,
        orden: a.ordenCols.map(c => ({ k: c.k, dir: c.dir })),
        sumas: { ...a.sumas },
        decimales: a.decimales,
        filtros: a.filtros.filter(f => f.p).map(f => ({ p: f.p, op: f.op, valores: [...f.valores], texto: f.texto, desde: f.desde, hasta: f.hasta })),
        logica: a.logica,
        color_unico: a.colorUnico,
        consistencia: { cod: a.cons.cod, prot: a.cons.prot, pcomp: a.cons.pcomp, sufmax: a.consSufMax, wbs: a.cons.wbs, alcance: a.consAlcance },
        ...(d.clash.abierta ? { choques: configChoques() } : {})
    };
}

function aplicarPlantilla(p) {
    const a = d.aud, c = p.config || {};
    const guardados = Array.isArray(c.modelos) ? c.modelos : [];
    const ids = new Set();
    guardados.forEach(g => d.modelos.forEach(m => {
        const x = m.extras || {};
        const porId = g.modelo_id && x.modelo_id && String(g.modelo_id) === String(x.modelo_id);
        const porNombre = !g.modelo_id || !x.modelo_id ? (g.archivo && (g.archivo === x.archivo || g.archivo === m.archivo)) : false;
        if (porId || porNombre) ids.add(m.id);
    }));
    if (guardados.length && !ids.size) toast(`Los modelos de la plantilla (${guardados.map(g => g.archivo).join(', ')}) no están abiertos: se aplica a todos.`);
    a.modelos = ids;
    a.parametro = c.parametro || '';
    a.modo = ['auto', 'seleccion', 'rangos'].includes(c.modo) ? c.modo : 'auto';
    const valores = c.valores && typeof c.valores === 'object' ? c.valores : {};
    Object.entries(valores).forEach(([val, hex]) => { if (/^#[0-9a-f]{6}$/i.test(hex)) a.colores.set(val, hex); });
    a.marcados = new Set(a.modo === 'seleccion' ? Object.keys(valores) : []);
    a.excluidos = new Set(Array.isArray(c.excluidos) ? c.excluidos : []);
    a.rangos = Array.isArray(c.rangos) ? c.rangos.map(r => ({ desde: r.desde ?? '', hasta: r.hasta ?? '', color: r.color || hexAleatorio(0) })) : [];
    a.resto = ['normal', 'transparente', 'oculto'].includes(c.resto) ? c.resto : 'transparente';
    a.columnas = Array.isArray(c.columnas) ? c.columnas.filter(x => typeof x === 'string') : [];
    const gr = Array.isArray(c.grupos) ? c.grupos.filter(x => typeof x === 'string' && x) : [];
    a.grupos = Array.from({ length: AUD_MAX_GRUPOS }, (_, i) => gr[i] || '');
    a.ordenGrupos = ['nombre', 'n', 'area', 'longitud', 'volumen'].includes(c.orden_grupos) ? c.orden_grupos : 'nombre';
    a.ordenCols = Array.isArray(c.orden) ? c.orden.filter(x => x && typeof x.k === 'string').map(x => ({ k: x.k, dir: x.dir < 0 ? -1 : 1 })) : [];
    a.sumas = {};
    if (c.sumas && typeof c.sumas === 'object') Object.entries(c.sumas).forEach(([k, val]) => { if (typeof val === 'boolean') a.sumas[k] = val; });
    a.desplegados = new Set();
    if (Number.isInteger(c.decimales) && c.decimales >= 0 && c.decimales <= 6) a.decimales = c.decimales;
    a.filtros = (Array.isArray(c.filtros) ? c.filtros : []).filter(f => f && typeof f.p === 'string').slice(0, AUD_MAX_FILTROS)
        .map(f => ({ ...nuevoFiltro(), p: f.p, op: AUD_OPS[f.op] ? f.op : 'en', valores: new Set(Array.isArray(f.valores) ? f.valores.map(String) : []), texto: f.texto ?? '', desde: f.desde ?? '', hasta: f.hasta ?? '' }));
    a.logica = c.logica === 'o' ? 'o' : 'y';
    if (/^#[0-9a-f]{6}$/i.test(c.color_unico || '')) a.colorUnico = c.color_unico;
    if (c.choques) { aplicarConfigChoques(c.choques); dibujarClash(); dibujarBarra(); }
    if (c.consistencia && typeof c.consistencia === 'object') {
        a.cons = { cod: !!c.consistencia.cod, prot: !!c.consistencia.prot, pcomp: !!c.consistencia.pcomp, wbs: !!c.consistencia.wbs };
        a.consSufMax = Math.max(0, Math.min(7, parseInt(c.consistencia.sufmax, 10) || 0));
        a.consAlcance = c.consistencia.alcance === 'conjunta' ? 'conjunta' : 'modelo';
        a.consRes = null;
    }
    a.filas = AUD_MAX_FILAS;
    a.filtroValores = '';
    aplicarAuditoria();
    dibujarAuditoria();
    toast(`Plantilla "${p.nombre}" aplicada`);
}

async function guardarPlantillaNueva(nombre) {
    nombre = (nombre || '').trim();
    if (!nombre) return toast('Escribe un nombre');
    const { data, error } = await supabaseClient.from('visor_plantillas').insert({ nombre, config: configActual() }).select().single();
    if (error) return toast(error.code === '23505' ? 'Ya existe una plantilla con ese nombre' : faltaTabla(error) ? 'Falta ejecutar sql/027_visor_plantillas.sql en Supabase' : `No se pudo guardar: ${error.message}`);
    d.aud.guardandoComo = false;
    d.aud.plantillaSel = String(data.id);
    toast('Plantilla guardada');
    await cargarPlantillas();
}

async function actualizarPlantilla() {
    const a = d.aud;
    const p = a.plantillas?.find(x => String(x.id) === a.plantillaSel);
    if (!puedeEditarPlantilla(p)) return;
    if (!confirm(`¿Sobrescribir la plantilla "${p.nombre}" con la configuración actual?`)) return;
    const { data, error } = await supabaseClient.from('visor_plantillas').update({ config: configActual() }).eq('id', p.id).select();
    if (error) return toast(`No se pudo actualizar: ${error.message}`);
    if (!data?.length) return toast('No tienes permiso para cambiar esta plantilla');
    toast('Plantilla actualizada');
    await cargarPlantillas();
}

async function eliminarPlantilla() {
    const a = d.aud;
    const p = a.plantillas?.find(x => String(x.id) === a.plantillaSel);
    if (!puedeEditarPlantilla(p)) return;
    if (!confirm(`¿Eliminar la plantilla "${p.nombre}"?`)) return;
    const { data, error } = await supabaseClient.from('visor_plantillas').delete().eq('id', p.id).select();
    if (error) return toast(`No se pudo eliminar: ${error.message}`);
    if (!data?.length) return toast('No tienes permiso para eliminar esta plantilla');
    a.plantillaSel = '';
    toast('Plantilla eliminada');
    await cargarPlantillas();
}

// ---------------------------------------------------------------------
// Eventos del panel de auditoría (los llama conectarEventos)
// ---------------------------------------------------------------------
function abrirAuditoria(si = !d.aud.abierta) {
    d.aud.abierta = si;
    if (si) {
        if (d.aud.plantillas === null) cargarPlantillas();
        mostrarPestana('der', 'aud', { fijar: true });
        mostrarAbajo(d.aud.tabla === 'resumen' ? 'resumen' : 'detalle');
    } else if (ui.der === 'aud') mostrarPestana('der', 'prop');
    dibujarAuditoria();
    dibujarBarra();
}

/** Conjunto al que pertenece un control de filtro (data-cj): auditoría o conjunto A/B de choques. */
function cjDe(t) {
    const k = t?.dataset?.cj || 'aud';
    return { k, cj: k === 'A' ? d.clash.A : k === 'B' ? d.clash.B : d.aud };
}

function clicAuditoria(acc, b, ev) {
    const a = d.aud;
    if (acc.startsWith('aud-f-')) {
        const { k, cj } = cjDe(b);
        if (acc === 'aud-f-mas') { if (cj.filtros.length < AUD_MAX_FILTROS) cj.filtros.push(nuevoFiltro()); return filtrosCambiados({ soloLista: true }, k); }
        if (acc === 'aud-f-quitar') { cj.filtros.splice(Number(b.dataset.i), 1); return filtrosCambiados({}, k); }
        if (acc === 'aud-f-limpiar') { cj.filtros = []; return filtrosCambiados({}, k); }
        if (acc === 'aud-f-todos' || acc === 'aud-f-ninguno') {
            const i = Number(b.dataset.i), f = cj.filtros[i];
            const q = f.buscar.trim().toLowerCase();
            valoresFiltro(i, cj).filter(x => !q || x.valor.toLowerCase().includes(q))
                .forEach(x => acc === 'aud-f-todos' ? f.valores.add(x.valor) : f.valores.delete(x.valor));
            return filtrosCambiados({}, k);
        }
    }
    if (acc === 'aud-plegar-todo') { a.desplegados = new Set(); return dibujarAudTabla(); }
    if (acc === 'aud-desplegar-todo') {
        const todas = new Set();
        const rec = (gs) => gs.forEach(g => { todas.add(g.ruta); if (g.hijos) rec(g.hijos); });
        rec(agruparFilas(filasAud(), nivelesGrupo()));
        a.desplegados = todas;
        return dibujarAudTabla();
    }
    if (acc === 'aud-plegar') { const g = b.dataset.g; a.desplegados.has(g) ? a.desplegados.delete(g) : a.desplegados.add(g); return dibujarAudTabla(); }
    if (acc === 'aud-suma') {
        // Σ del encabezado: alterna sumar / no sumar; si coincide con lo automático, vuelve a automático
        const c = b.dataset.k;
        const e = estadoSuma(c, filasAud());
        const nuevo = !e.suma;
        if (nuevo === e.auto) delete a.sumas[c]; else a.sumas[c] = nuevo;
        return dibujarAudTabla();
    }
    if (acc === 'aud-orden-quitar') { a.ordenCols = []; return dibujarAudTabla(); }
    if (acc === 'aud-orden') {
        // clic: asc -> desc -> sin orden; Shift+clic: agrega o cambia un criterio más
        const k = b.dataset.k;
        const i = a.ordenCols.findIndex(c => c.k === k);
        const ciclo = (c) => c.dir > 0 ? { k, dir: -1 } : null;
        if (ev?.shiftKey) {
            if (i < 0) a.ordenCols.push({ k, dir: 1 });
            else { const n = ciclo(a.ordenCols[i]); n ? (a.ordenCols[i] = n) : a.ordenCols.splice(i, 1); }
        } else {
            const n = i < 0 || a.ordenCols.length > 1 ? { k, dir: 1 } : ciclo(a.ordenCols[i]);
            a.ordenCols = n ? [n] : [];
        }
        return dibujarAudTabla();
    }
    if (acc === 'auditoria') return abrirAuditoria();
    if (acc === 'aud-cerrar') return abrirAuditoria(false);
    if (acc === 'aud-limpiar') { a.parametro = ''; aplicarAuditoria(); return dibujarAuditoria(); }
    if (acc === 'aud-todos' || acc === 'aud-ninguno') {
        const vals = valoresAud().map(x => x.valor);
        const q = a.filtroValores.trim().toLowerCase();
        const afectados = q ? vals.filter(x => x.toLowerCase().includes(q)) : vals;
        const marcar = acc === 'aud-todos';
        afectados.forEach(val => {
            if (a.modo === 'auto') marcar ? a.excluidos.delete(val) : a.excluidos.add(val);
            else marcar ? a.marcados.add(val) : a.marcados.delete(val);
        });
        aplicarAuditoria(); return dibujarAudValores();
    }
    if (acc === 'aud-rango-mas') { a.rangos.push({ desde: '', hasta: '', color: hexAleatorio(a.rangos.length) }); aplicarAuditoria(); return dibujarAudValores(); }
    if (acc === 'aud-rango-quitar') { a.rangos.splice(Number(b.dataset.i), 1); aplicarAuditoria(); return dibujarAudValores(); }
    if (acc === 'aud-rango-auto') {
        let min = Infinity, max = -Infinity;
        valoresAud().forEach(x => { const n = aNumero(x.valor === AUD_VACIO ? null : x.valor); if (n != null) { min = Math.min(min, n); max = Math.max(max, n); } });
        if (!isFinite(min)) return;
        const paso = (max - min) / 5 || 1;
        const red = (n) => Math.round(n * 1000) / 1000;
        const escala = ['#2563eb', '#0891b2', '#16a34a', '#f59e0b', '#dc2626'];
        a.rangos = escala.map((color, i) => ({ desde: String(red(min + paso * i)), hasta: i === 4 ? String(red(max)) : String(red(min + paso * (i + 1))), color }));
        aplicarAuditoria(); return dibujarAudValores();
    }
    if (acc === 'aud-col-quitar') { a.columnas.splice(Number(b.dataset.i), 1); return dibujarAuditoria(); }
        if (acc === 'aud-mas') { a.filas += AUD_MAX_FILAS; return dibujarAudTabla(); }
    if (acc === 'aud-csv') return descargarCsv(b.dataset.k);
    if (acc === 'aud-aplicar') { const p = a.plantillas?.find(x => String(x.id) === a.plantillaSel); if (p) aplicarPlantilla(p); return; }
    if (acc === 'aud-actualizar') return actualizarPlantilla();
    if (acc === 'aud-eliminar') return eliminarPlantilla();
    if (acc === 'aud-guardar-como') {
        a.guardandoComo = true;
        const c = raiz.querySelector('#vz-aud-plantillas');
        c.innerHTML = htmlPlantillas();
        c.querySelector('#vz-aud-nombre')?.focus();
        return;
    }
    if (acc === 'aud-guardar-cancelar') { a.guardandoComo = false; conservarScroll(() => { raiz.querySelector('#vz-aud-plantillas').innerHTML = htmlPlantillas(); }); return; }
    if (acc === 'aud-guardar-nueva') return guardarPlantillaNueva(raiz.querySelector('#vz-aud-nombre')?.value);
}

/** change en el panel de auditoría. Devuelve true si lo atendió. */
function cambioAuditoria(t) {
    const a = d.aud;
    if (t.id === 'vz-cons-cod' || t.id === 'vz-cons-prot' || t.id === 'vz-cons-pcomp' || t.id === 'vz-cons-sufmax' || t.id === 'vz-cons-wbs' || t.id === 'vz-cons-alcance') {
        if (t.id === 'vz-cons-alcance') a.consAlcance = t.value === 'conjunta' ? 'conjunta' : 'modelo';
        else if (t.id === 'vz-cons-sufmax') a.consSufMax = parseInt(t.value, 10) || 0;
        else a.cons[t.id.slice('vz-cons-'.length)] = t.checked;
        a.consRes = null;
        if (d.clashVista?.origen === 'cons') limpiarVistaChoque();
        if (t.checked !== false || t.id === 'vz-cons-alcance' || t.id === 'vz-cons-sufmax') mostrarAbajo('cons'); else dibujarConsistencia();
        dibujarAuditoria();
        return true;
    }
    if (t.classList.contains('vz-aud-modelo')) {
        const id = Number(t.value);
        t.checked ? a.modelos.add(id) : a.modelos.delete(id);
        a.filas = AUD_MAX_FILAS;
        aplicarAuditoria(); dibujarAuditoria(); return true;
    }
    if (t.id === 'vz-aud-param') {
        a.parametro = t.value;
        a.marcados = new Set(); a.excluidos = new Set(); a.filtroValores = ''; a.filas = AUD_MAX_FILAS;
        if (a.modo === 'rangos') a.rangos = [];
        aplicarAuditoria(); dibujarAuditoria();
        if (a.modo === 'rangos' && a.parametro) clicAuditoria('aud-rango-auto');
        return true;
    }
    if (t.name === 'vz-aud-modo') {
        a.modo = t.value; a.filas = AUD_MAX_FILAS;
        if (a.modo === 'rangos' && !a.rangos.length && a.parametro) { clicAuditoria('aud-rango-auto'); }
        else aplicarAuditoria();
        dibujarAuditoria(); return true;
    }
    if (t.id === 'vz-aud-resto') { a.resto = t.value; aplicarAuditoria(); return true; }
    if (t.id === 'vz-aud-col') { if (t.value) a.columnas.push(t.value); dibujarAuditoria(); return true; }
    if (t.classList.contains('vz-aud-val')) {
        const val = t.dataset.v;
        if (a.modo === 'auto') t.checked ? a.excluidos.delete(val) : a.excluidos.add(val);
        else t.checked ? a.marcados.add(val) : a.marcados.delete(val);
        aplicarAuditoria(); dibujarAudValores(); return true;
    }
    if (t.classList.contains('vz-aud-color')) {
        a.colores.set(t.dataset.v, t.value);
        if (a.modo === 'seleccion') a.marcados.add(t.dataset.v);
        if (a.modo === 'auto') a.excluidos.delete(t.dataset.v);
        aplicarAuditoria(); dibujarAudValores(); return true;
    }
    if (t.classList.contains('vz-aud-rango')) {
        const r = a.rangos[Number(t.dataset.i)];
        if (r) r[t.dataset.k] = t.value;
        aplicarAuditoria(); dibujarAudValores(); return true;
    }
    if (t.classList.contains('vz-aud-g')) {
        const i = Number(t.dataset.i);
        a.grupos[i] = t.value;
        // vaciar un nivel quita los de abajo; un parámetro no se repite en niveles posteriores
        for (let j = i + 1; j < AUD_MAX_GRUPOS; j++) if (!a.grupos[j - 1] || a.grupos.slice(0, j).includes(a.grupos[j])) a.grupos[j] = '';
        a.desplegados = new Set(); a.filas = AUD_MAX_FILAS;
        dibujarAudTabla(); return true;
    }
    if ([...t.classList].some(c => c.startsWith('vz-aud-f-')) && !t.classList.contains('vz-aud-f-buscar')) {
        const { k, cj } = cjDe(t);
        const f = cj.filtros[Number(t.dataset.i)];
        if (t.classList.contains('vz-aud-f-param')) { f.p = t.value; f.valores = new Set(); f.buscar = ''; }
        else if (t.classList.contains('vz-aud-f-op')) f.op = t.value;
        else if (t.classList.contains('vz-aud-f-val')) t.checked ? f.valores.add(t.dataset.v) : f.valores.delete(t.dataset.v);
        else if (t.classList.contains('vz-aud-f-dato')) f[t.dataset.k] = t.value;
        else if (t.classList.contains('vz-aud-f-logica')) cj.logica = t.value;
        filtrosCambiados({}, k); return true;
    }
    if (t.id === 'vz-aud-color-unico') { a.colorUnico = t.value; aplicarAuditoria(); return true; }
    if (t.id === 'vz-aud-dec') {
        a.decimales = Number(t.value);
        try { localStorage.setItem('visor_decimales', String(a.decimales)); } catch (e) { /* sin almacenamiento */ }
        dibujarAudTabla(); dibujarPanel(); return true;
    }
    if (t.id === 'vz-aud-og') { a.ordenGrupos = t.value; dibujarAudTabla(); return true; }
    if (t.id === 'vz-aud-plantilla') { a.plantillaSel = t.value; conservarScroll(() => { raiz.querySelector('#vz-aud-plantillas').innerHTML = htmlPlantillas(); }); return true; }
    return false;
}

let tAudColor = null;
/** input (mientras se escribe o se mueve el selector de color). Devuelve true si lo atendió. */
function entradaAuditoria(t) {
    const a = d.aud;
    if (t.id === 'vz-aud-filtro-val') {
        a.filtroValores = t.value;
        const pos = t.selectionStart;
        dibujarAudValores();
        const nuevo = raiz.querySelector('#vz-aud-filtro-val');
        nuevo?.focus(); nuevo?.setSelectionRange(pos, pos);
        return true;
    }
    if (t.classList.contains('vz-aud-color') || (t.classList.contains('vz-aud-rango') && t.dataset.k === 'color')) {
        // vista previa en vivo sin redibujar el panel (no se cierra el selector)
        if (t.classList.contains('vz-aud-color')) a.colores.set(t.dataset.v, t.value);
        else { const r = a.rangos[Number(t.dataset.i)]; if (r) r.color = t.value; }
        clearTimeout(tAudColor);
        tAudColor = setTimeout(() => aplicarAuditoria(), 60);
        return true;
    }
    if (t.classList.contains('vz-aud-f-buscar')) { const { k, cj } = cjDe(t); cj.filtros[Number(t.dataset.i)].buscar = t.value; filtrosCambiados({ soloLista: true }, k); return true; }
    if (t.id === 'vz-aud-color-unico') { a.colorUnico = t.value; clearTimeout(tAudColor); tAudColor = setTimeout(() => aplicarAuditoria(), 60); return true; }
    if (t.id === 'vz-aud-nombre') return true;
    return false;
}


// ---------------------------------------------------------------------
// Estado de datos (vive mientras el motor exista)
// ---------------------------------------------------------------------

// =====================================================================
// CHOQUES (2026-12-10): detección de interferencias por geometría pura.
//  - Conjunto A y B = modelos + filtros (los mismos de Auditoría). B puede ser "igual que A".
//  - Descarte por cajas (barrido en X) y prueba exacta con three-mesh-bvh sobre la malla de
//    cada elemento en coordenadas del visor:
//      choque     = los triángulos se cruzan o un elemento está dentro del otro;
//                   tolerancia (mm, 0 por defecto): se ignora si la penetración aproximada
//                   (menor solape de las cajas) es menor;
//      separación = no se tocan pero están a menos de X (distancia real entre mallas).
//  - Corre por partes (no congela la página), con progreso y Cancelar.
//  - No se guarda nada: es para revisar y exportar a CSV. La plantilla guarda la configuración.
// =====================================================================
const CL_MAX_FILAS = 300;
const CL_COLOR_A = '#dc2626';
const CL_COLOR_B = '#2563eb';

function cjVacio() { return { modelos: new Set(), filtros: [], logica: 'y' }; }
function clashVacio() {
    return {
        abierta: false,
        A: cjVacio(), B: cjVacio(), bIgualA: true,
        choque: true, tol: 0,              // mm
        separacion: true, dist: 50,        // mm
        exclCat: false, exclModelo: false,
        columnas: [],
        resultados: [], resumen: null,     // { pares, ms, cancelado }
        corriendo: false, cancelar: false, progreso: null,
        sel: -1, filas: CL_MAX_FILAS, agrupar: ''
    };
}

function elementosDeCj(cj) {
    const res = [];
    modelosAud(cj).forEach(m => m.elementos.forEach(el => {
        if (el.caja && !el.caja.isEmpty() && pasaFiltrosAud(el, Infinity, cj)) res.push(el);
    }));
    return res;
}

/** Malla del elemento en coordenadas del visor, con su BVH (se crea al probar y se libera al terminar). */
function geoElemento(el, usadas) {
    if (el.cgeo !== undefined) return el.cgeo;
    const pos = [], idx = [];
    let base = 0;
    const p3 = new T.Vector3();
    // Se lee del lote (la geometría original se suelta al abrir el modelo)
    const m4 = new T.Matrix4(), rango = {};
    el.inst.forEach(({ b, id }) => {
        const p = b.geometry.attributes.position, ix = b.geometry.index;
        b.getGeometryRangeAt(b.getGeometryIdAt(id), rango);
        b.getMatrixAt(id, m4).premultiply(b.matrixWorld);
        const { vertexStart: v0, vertexCount: nv, indexStart: i0, indexCount: ni } = rango;
        for (let i = 0; i < nv; i++) { p3.fromBufferAttribute(p, v0 + i).applyMatrix4(m4); pos.push(p3.x, p3.y, p3.z); }
        for (let i = 0; i < ni; i++) idx.push(base + ix.getX(i0 + i) - v0);   // el índice del lote es absoluto
        base += nv;
    });
    if (idx.length < 3) { el.cgeo = null; usadas.push(el); return null; }
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(pos), 3));
    geo.setIndex(new T.BufferAttribute(new Uint32Array(idx), 1));
    geo.computeBoundingBox();
    geo.boundsTree = new libs.bvh.MeshBVH(geo);
    el.cgeo = geo;
    usadas.push(el);
    return geo;
}

function liberarGeos(usadas) {
    usadas.forEach(el => { if (el.cgeo) { el.cgeo.boundsTree = null; el.cgeo.dispose(); } delete el.cgeo; });
    usadas.length = 0;
}

/** ¿Un vértice de 'dentro' queda dentro de la malla 'fuera'? (rayo y paridad de cortes) */
function estaDentro(geoDentro, geoFuera) {
    if (!geoFuera.boundingBox.containsBox(geoDentro.boundingBox)) return false;
    const p = new T.Vector3().fromBufferAttribute(geoDentro.attributes.position, 0);
    const rayo = new T.Ray(p, new T.Vector3(1, 0.0137, 0.0071).normalize());
    const hits = geoFuera.boundsTree.raycast(rayo, T.DoubleSide);
    const dist = [...new Set(hits.map(h => Math.round(h.distance * 1e6)))];
    return dist.length % 2 === 1;
}

/** Pares candidatos por barrido de cajas en X (expandidas por la separación). */
function paresCandidatos(listaA, listaB, igual, exp) {
    const c = d.clash;
    const items = [];
    listaA.forEach(el => items.push({ el, lado: 0 }));
    if (!igual) listaB.forEach(el => items.push({ el, lado: 1 }));
    items.sort((x, y) => x.el.caja.min.x - y.el.caja.min.x);
    const activos = [[], []];
    const pares = [];
    const vistos = new Set();
    const solapa = (a, b) => a.caja.min.y <= b.caja.max.y + exp && b.caja.min.y <= a.caja.max.y + exp
        && a.caja.min.z <= b.caja.max.z + exp && b.caja.min.z <= a.caja.max.z + exp;
    for (const it of items) {
        const x0 = it.el.caja.min.x;
        for (const lista of activos) {
            let w = 0;
            for (let r = 0; r < lista.length; r++) if (lista[r].caja.max.x + exp >= x0) lista[w++] = lista[r];
            lista.length = w;
        }
        // en "igual" todos están en activos[0]; si no, se prueba contra el otro lado
        const contra = igual ? activos[0] : activos[1 - it.lado];
        for (const otro of contra) {
            // a siempre del conjunto A, b del conjunto B
            const a = igual ? otro : it.lado === 0 ? it.el : otro, b = igual ? it.el : it.lado === 0 ? otro : it.el;
            if (a === b || !solapa(a, b)) continue;
            if (c.exclModelo && a.modelo === b.modelo) continue;
            if (c.exclCat && a.cat === b.cat) continue;
            if (!igual) {
                // un elemento que está en A y en B aparece dos veces: cada par se prueba una sola vez
                const k = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
                if (vistos.has(k)) continue;
                vistos.add(k);
            }
            pares.push([a, b]);
        }
        (igual ? activos[0] : activos[it.lado]).push(it.el);
    }
    return pares;
}

async function buscarChoques() {
    const c = d.clash;
    if (c.corriendo || !v) return;
    limpiarVistaChoque();
    const listaA = elementosDeCj(c.A);
    const listaB = c.bIgualA ? listaA : elementosDeCj(c.B);
    if (!listaA.length || !listaB.length) return toast('El conjunto A o B no tiene elementos');
    if (!c.choque && !c.separacion) return toast('Marca al menos una prueba: choque o separación');
    const exp = c.separacion ? c.dist / 1000 : 0;
    const tol = c.choque ? c.tol / 1000 : 0;
    const t0 = performance.now();
    c.corriendo = true; c.cancelar = false; c.resultados = []; c.sel = -1; c.filas = CL_MAX_FILAS;
    c.progreso = { hechos: 0, total: 0, fase: 'Buscando pares cercanos…' };
    dibujarClash();
    await new Promise(r => setTimeout(r, 20));
    const pares = paresCandidatos(listaA, listaB, c.bIgualA, exp);
    c.progreso = { hechos: 0, total: pares.length, fase: 'Probando geometría…' };
    const usadas = [];
    const I = new T.Matrix4();
    const t1 = {}, t2 = {};
    const caja = new T.Box3();
    try {
        let i = 0;
        while (i < pares.length) {
            if (c.cancelar || !v) break;
            const fin = performance.now() + 30;
            for (; i < pares.length && performance.now() < fin; i++) {
                const [a, b] = pares[i];
                const ga = geoElemento(a, usadas), gb = geoElemento(b, usadas);
                if (!ga || !gb) continue;
                let hecho = false;
                if (c.choque) {
                    let tipo = null;
                    if (ga.boundsTree.intersectsGeometry(gb, I)) tipo = 'Choque';
                    else if (estaDentro(ga, gb) || estaDentro(gb, ga)) tipo = 'Contenido';
                    if (tipo) {
                        caja.copy(a.caja).intersect(b.caja);
                        const s = caja.isEmpty() ? new T.Vector3() : caja.getSize(new T.Vector3());
                        const prof = Math.min(s.x, s.y, s.z);
                        hecho = true;   // se tocan: no es caso de separación
                        if (prof >= tol) c.resultados.push({ tipo, valor: prof, a, b, punto: caja.isEmpty() ? a.caja.getCenter(new T.Vector3()) : caja.getCenter(new T.Vector3()) });
                    }
                }
                if (!hecho && c.separacion) {
                    const r = ga.boundsTree.closestPointToGeometry(gb, I, t1, t2, 0, exp);
                    if (r && t1.distance <= exp && (t1.distance > 0 || !c.choque)) {
                        c.resultados.push({ tipo: 'Separación', valor: t1.distance, a, b, punto: t1.point.clone().add(t2.point).multiplyScalar(0.5) });
                    }
                }
            }
            c.progreso.hechos = i;
            actualizarProgresoClash();
            await new Promise(r => setTimeout(r, 0));
        }
    } catch (e) {
        console.error(e);
        toast(`Error al buscar choques: ${e?.message || e}`);
    } finally {
        liberarGeos(usadas);
        if (!v) return;
        c.resultados.forEach((r, n) => { r.n = n + 1; });
        c.resumen = { pares: pares.length, revisados: c.progreso.hechos, ms: performance.now() - t0, cancelado: c.cancelar, nA: listaA.length, nB: listaB.length };
        c.corriendo = false; c.progreso = null;
        dibujarClash();
        if (!c.cancelar) mostrarAbajo('choques');
    }
}

function actualizarProgresoClash() {
    const p = d.clash.progreso, el = raiz?.querySelector('#vz-cl-progreso');
    if (!p || !el) return;
    const pct = p.total ? Math.round(p.hechos * 100 / p.total) : 0;
    el.querySelector('.vz-cl-barra').style.width = `${pct}%`;
    el.querySelector('.vz-cl-texto').textContent = `${p.fase} ${p.hechos.toLocaleString('es-PE')} de ${p.total.toLocaleString('es-PE')} pares (${pct}%) · ${d.clash.resultados.length.toLocaleString('es-PE')} hallazgos`;
}

// ---------------------------------------------------------------------
// Ver un choque: A en rojo, B en azul, el resto transparente (u oculto al aislar)
// ---------------------------------------------------------------------
function verChoque(i, aislado = false) {
    const c = d.clash, r = c.resultados[i];
    if (!r) return;
    limpiarVistaChoque();
    c.sel = i;
    r.a.clashHex = CL_COLOR_A; r.b.clashHex = CL_COLOR_B;
    d.clashVista = { modo: aislado ? 'oculto' : 'transparente', els: [r.a, r.b] };
    const sel = new Set(d.sel);
    [r.a, r.b].forEach(el => pintar(el, sel.has(el)));
    aplicarVisibilidad();
    if (!v.marcaChoque) {
        v.marcaChoque = new T.Mesh(new T.SphereGeometry(1, 16, 12), new T.MeshBasicMaterial({ color: 0xffd400, depthTest: false, transparent: true, opacity: 0.95 }));
        v.marcaChoque.renderOrder = 1000;
        v.scene.add(v.marcaChoque);
    }
    v.marcaChoque.position.copy(r.punto);
    v.marcaChoque.visible = true;
    encajar([r.a, r.b]);
    dibujarClashResultados();
    dibujarBarra();
}

function limpiarVistaChoque(redibujar = false) {
    if (!d.clashVista) return;
    const els = d.clashVista.els;
    d.clashVista = null;
    const sel = new Set(d.sel);
    els.forEach(el => { el.clashHex = null; pintar(el, sel.has(el)); });
    if (v?.marcaChoque) v.marcaChoque.visible = false;
    aplicarVisibilidad();
    if (redibujar) { d.clash.sel = -1; dibujarClashResultados(); dibujarBarra(); }
}

// =====================================================================
// CONSISTENCIA (2026-12-10): mismas reglas que Auditoría de modelos
// (js/auditoria-reglas.js, solo alerta):
//  - Código ↔ nombre de partida, por sufijo: un código (normalizado 1.2 =
//    01.02) con más de un nombre (sin tildes ni mayúsculas) es inconsistente.
//  - Protocolo ↔ link de calidad, por sufijo: un protocolo con más de un link,
//    protocolo sin link, link sin protocolo (sin valor = vacío, n/a o N/C) y
//    cualquier "No aplica" son inconsistentes (comparación exacta).
//  - Partida completa, por sufijo (hasta el N elegido): misma regla que
//    clasificarPartida() de auditoria-reglas.js (3 grupos: con protocolo, sin
//    protocolo, código n/a/N/C/vacío/No aplica). Parámetro ausente en el
//    elemento (no definido en la categoría) = N/C.
//  - Columnas con o sin prefijo CSII_ (CSII_COD_PARTIDA_1 o COD_PARTIDA_1).
//  - Se revisan los modelos y filtros de Auditoría (pasos 1 y 2). Alcance: por
//    modelo (defecto, como Auditoría de modelos) o conjunta (todos los modelos).
//  - 3D: verde = concordante · naranja = inconsistente con el nombre/link de
//    la mayoría · rojo = inconsistente con otro nombre/link · resto transparente.
// =====================================================================
const CONS_TIPOS = {
    cod: { a: 'COD_PARTIDA', b: 'NOMBRE_PARTIDA', clave: normCodigo, valor: normNombre, titulo: 'Código ↔ nombre de partida', ta: 'Código', tb: 'Nombre' },
    prot: { a: 'PROTOCOLO', b: 'LINK_CALIDAD', clave: (s) => s, valor: (s) => s, titulo: 'Protocolo ↔ link de calidad', ta: 'Protocolo', tb: 'Link' },
    pcomp: { a: 'COD_PARTIDA', b: '', titulo: 'Partida completa', ta: 'Código', tb: 'Estado' },
    wbs: { a: 'CODIGO_WBS', b: 'ACTIVIDAD', clave: (s) => s.trim().replace(/\s+/g, ' ').toUpperCase(), valor: normNombre, titulo: 'Código WBS → actividad', ta: 'Código WBS', tb: 'Actividad' }
};
const CONS_COLOR = { ok: '#16a34a', mayoria: '#f59e0b', otro: '#dc2626' };

/** Columnas por sufijo de una base (con o sin CSII_). */
function columnasCons(claves, base) {
    const re = new RegExp(`^(?:CSII_)?${base}(?:[_ ](\\d{1,2}))?$`, 'i');
    const m = new Map();
    claves.forEach(k => { const x = k.match(re); if (x) { const s = x[1] ? parseInt(x[1], 10) : 0; if (!m.has(s)) m.set(s, k); } });
    return m;
}

/** Partida completa en el visor: un "par" por sufijo, alertas por grupo + código; valores = completo / cada combinación de faltas. */
function partidaCompletaVisor(g, marcar) {
    const claves = clavesParametros(g.modelos);
    const colsCod = columnasCons(claves, 'COD_PARTIDA');
    const bases = [...PARTIDA_COMPLETA.siempre, ...PARTIDA_COMPLETA.protocolo];
    const cols = Object.fromEntries(bases.map(b => [b, columnasCons(claves, b.replace(/^CSII_/, '').replace(/\./g, '\\.'))]));
    const els = g.modelos.flatMap(m => m.elementos).filter(el => pasaFiltrosAud(el));
    const sinPar = [];
    const pares = [...colsCod.keys()].sort((x, y) => x - y).filter(s => s <= d.aud.consSufMax).map(s => {
        const ka = colsCod.get(s);
        bases.forEach(b => { if (!cols[b].has(s)) sinPar.push(`${b.replace(/^CSII_/, '')}${s ? ` ${s}` : ''}`); });
        const r = { sufijo: s, colA: ka, colB: '', total: 0, concordantes: 0, inconsistentes: 0, alertas: [] };
        const mapa = new Map();   // grupo|código -> { clave, n, valores: Map(texto -> {...}) }
        els.forEach(el => {
            const p = el.obj.userData?.params || {};
            const leer = (k) => (k in p ? textoValor(p[k]) : 'N/C');
            const k = clasificarPartida(leer(ka), (b) => cols[b].has(s) ? leer(cols[b].get(s)) : null, (b) => b === 'CSII_COD_PARTIDA' ? ka : (cols[b].get(s) || b));
            const ok = !k.faltas.length;
            r.total++; r[ok ? 'concordantes' : 'inconsistentes']++;
            marcar(el, ok ? 'ok' : 'otro');
            const codigo = k.caso || normCodigo(leer(ka).trim());
            const clave = `${PARTIDA_GRUPOS[k.grupo]} · ${codigo}`;
            if (!mapa.has(clave)) mapa.set(clave, { clave, n: 0, malos: 0, valores: new Map() });
            const al = mapa.get(clave);
            al.n++; if (!ok) al.malos++;
            const texto = ok ? '(completo)' : k.faltas.join(' · ');
            if (!al.valores.has(texto)) al.valores.set(texto, { n: 0, texto, els: [], modelos: new Set(), ok, mayoria: false });
            const x = al.valores.get(texto); x.n++; x.els.push(el); x.modelos.add(el.modelo.archivo);
        });
        mapa.forEach(al => {
            if (!al.malos) return;
            r.alertas.push({ clave: al.clave, n: al.n, valores: [...al.valores.values()].sort((x, y) => (x.ok - y.ok) || y.n - x.n) });
        });
        r.alertas.sort((x, y) => y.n - x.n);
        return r;
    });
    return { nombre: g.nombre, pares, sinPar: [...new Set(sinPar)] };
}

function calcularConsistencia() {
    const a = d.aud;
    const lista = modelosAud();
    const grupos = a.consAlcance === 'conjunta' ? [{ nombre: 'Todos los modelos', modelos: lista }] : lista.map(m => ({ nombre: m.archivo, modelos: [m] }));
    const res = {};
    const estado = new Map();   // el -> 'ok' | 'mayoria' | 'otro'
    const peor = { ok: 0, mayoria: 1, otro: 2 };
    const marcar = (el, e) => { const p = estado.get(el); if (!p || peor[e] > peor[p]) estado.set(el, e); };
    Object.entries(CONS_TIPOS).forEach(([tipo, T0]) => {
        if (!a.cons[tipo]) return;
        if (tipo === 'pcomp') { res[tipo] = grupos.map(g => partidaCompletaVisor(g, marcar)); return; }
        res[tipo] = grupos.map(g => {
            const claves = clavesParametros(g.modelos);
            const colsA = columnasCons(claves, T0.a), colsB = columnasCons(claves, T0.b), colsC = T0.c ? columnasCons(claves, T0.c) : null;
            const els = g.modelos.flatMap(m => m.elementos).filter(el => pasaFiltrosAud(el));
            const pares = [...colsA.keys()].sort((x, y) => x - y).filter(s => colsB.has(s) && (!colsC || colsC.has(s))).map(s => {
                const ka = colsA.get(s), kb = colsB.get(s), kn = colsC ? colsC.get(s) : null;
                const mapa = new Map();   // clave -> Map(valor -> { n, texto, els, modelos })
                // Protocolo ↔ link (PR #101): sin valor = vacío, n/a o N/C; "No aplica" = valor incorrecto.
                const esProt = tipo === 'prot';
                const clase = (v) => { const t = tipoEspecial(v); return !v ? 'vacio' : (t === 'noaplica' ? 'noaplica' : (t ? 'vacio' : 'valor')); };
                els.forEach(el => {
                    const p = el.obj.userData?.params || {};
                    const va = textoValor(p[ka]).trim(), vb = textoValor(p[kb]).trim();
                    let kc, kv, texto = vb, malo = false;
                    if (esProt) {
                        const ca = clase(va), cb = clase(vb);
                        if (ca === 'vacio' && cb === 'vacio') return;
                        kc = ca === 'valor' ? va : (ca === 'noaplica' ? '(No aplica)' : '(sin protocolo)');
                        texto = cb === 'valor' ? vb : (cb === 'noaplica' ? '(No aplica)' : '(sin link)');
                        malo = ca !== 'valor' || cb !== 'valor';
                        kv = (malo ? '\u0000' : '') + texto;
                    } else {
                        if (!va || !vb || tipoEspecial(va) || tipoEspecial(vb)) return;
                        kc = T0.clave(va); kv = T0.valor(vb);
                    }
                    if (!mapa.has(kc)) mapa.set(kc, new Map());
                    const gv = mapa.get(kc);
                    if (!gv.has(kv)) gv.set(kv, { n: 0, texto, els: [], modelos: new Set(), malo });
                    const x = gv.get(kv); x.n++; x.els.push(el); x.modelos.add(el.modelo.archivo);
                });
                const r = { sufijo: s, colA: ka, colN: kn, colB: kb, total: 0, concordantes: 0, inconsistentes: 0, alertas: [] };
                mapa.forEach((gv, kc) => {
                    const todos = [...gv.values()];
                    const buenos = todos.filter(x => !x.malo).sort((x, y) => y.n - x.n), malos = todos.filter(x => x.malo).sort((x, y) => y.n - x.n);
                    const vals = [...buenos, ...malos];
                    const n = vals.reduce((t, x) => t + x.n, 0);
                    r.total += n;
                    if (!malos.length && buenos.length < 2) { r.concordantes += n; buenos[0].els.forEach(el => marcar(el, 'ok')); return; }
                    if (buenos.length === 1) { r.concordantes += buenos[0].n; buenos[0].mayoria = true; buenos[0].els.forEach(el => marcar(el, 'ok')); }
                    else buenos.forEach((x, i) => { r.inconsistentes += x.n; x.mayoria = i === 0; x.els.forEach(el => marcar(el, i === 0 ? 'mayoria' : 'otro')); });
                    malos.forEach(x => { r.inconsistentes += x.n; x.mayoria = false; x.els.forEach(el => marcar(el, 'otro')); });
                    r.alertas.push({ clave: kc, n, valores: vals });
                });
                r.alertas.sort((x, y) => y.n - x.n || String(x.clave).localeCompare(String(y.clave), 'es', { numeric: true }));
                return r;
            });
            return { nombre: g.nombre, pares, sinPar: [...colsA.keys()].filter(s => !colsB.has(s)).map(s => colsA.get(s)) };
        });
    });
    a.consRes = res;
    a.consEstado = estado;
}

function htmlConsistencia() {
    const a = d.aud;
    if (!a.abierta) return '<p class="text-slate-400 p-2">Activa la <b>Auditoría</b> (panel derecho) y marca en "7 · Consistencia" qué revisar.</p>';
    if (!a.cons.cod && !a.cons.prot && !a.cons.pcomp && !a.cons.wbs) return '<p class="text-slate-400 p-2">Marca en Auditoría › "7 · Consistencia" qué revisar: código ↔ nombre de partida, protocolo ↔ link de calidad, partida completa o código WBS → actividad.</p>';
    if (!a.consRes) calcularConsistencia();
    const pct = (x, t) => t ? `${(x * 100 / t).toLocaleString('es-PE', { maximumFractionDigits: 1 })} %` : '—';
    const viendo = d.clashVista?.origen === 'cons';
    const cab = `<div class="flex flex-wrap items-center gap-2 mb-2">
        <span class="text-slate-500 flex-1">Alcance: <b>${a.consAlcance === 'conjunta' ? 'conjunta (todos los modelos juntos)' : 'por modelo'}</b> · modelos y filtros de Auditoría · solo alerta</span>
        <button type="button" data-acc="cons-ver" class="px-2.5 py-1 rounded ${viendo && d.clashVista.todo ? 'text-white' : 'border border-slate-300 hover:bg-slate-50'}" ${viendo && d.clashVista.todo ? 'style="background: var(--struct);"' : ''} title="Verde = concordante · naranja = inconsistente con la mayoría · rojo = inconsistente con otro valor"><i class="fa-solid fa-cube"></i> Ver en 3D</button>
        ${viendo ? '<button type="button" data-acc="cons-salir" class="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-eye"></i> Quitar vista</button>' : ''}
        <button type="button" data-acc="cons-csv" class="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-file-csv"></i> CSV</button>
        <span class="flex items-center gap-2 text-slate-500">${Object.entries({ ok: 'Concordante', mayoria: 'Mayoría', otro: 'Otro valor' }).map(([k, t]) => `<span><span class="inline-block w-2.5 h-2.5 rounded-sm align-middle" style="background:${CONS_COLOR[k]}"></span> ${t}</span>`).join('')}</span>
    </div>`;
    const bloques = Object.entries(CONS_TIPOS).filter(([t]) => a.cons[t]).map(([tipo, T0]) => {
        const gs = a.consRes[tipo] || [];
        return `<div class="mb-3"><div class="font-semibold text-sm mb-1">${T0.titulo}</div>${gs.map((g, gi) => {
            const tot = g.pares.reduce((s, r) => ({ t: s.t + r.total, c: s.c + r.concordantes, i: s.i + r.inconsistentes }), { t: 0, c: 0, i: 0 });
            const ok = !tot.i;
            const filas = g.pares.flatMap((r, pi) => r.alertas.map((al, ai) => {
                const k = `${tipo}|${gi}|${pi}|${ai}`;
                return `<tr class="border-b border-slate-100 align-top hover:bg-slate-50 cursor-pointer" data-acc="cons-clave" data-k="${k}" title="Clic: ver solo estos elementos en 3D">
                    <td class="px-1.5 py-1 whitespace-nowrap">${escapeHtml(r.colA)}${r.colN ? `<br>${escapeHtml(r.colN)}` : ''}</td>
                    <td class="px-1.5 py-1 break-all"><b>${escapeHtml(al.clave)}</b>${al.nombre ? `<br><span>${escapeHtml(al.nombre)}</span>${al.otrosNombres ? ` <span class="text-slate-400">(+${al.otrosNombres} nombre${al.otrosNombres > 1 ? 's' : ''} más)</span>` : ''}` : ''}</td>
                    <td class="px-1.5 py-1">${al.valores.map((x, vi) => `<div class="flex gap-2 items-start"><span class="inline-block w-2.5 h-2.5 rounded-sm mt-0.5 shrink-0" style="background:${x.ok ? CONS_COLOR.ok : x.mayoria ? CONS_COLOR.mayoria : CONS_COLOR.otro}"></span>
                        <button type="button" data-acc="cons-valor" data-k="${k}|${vi}" class="text-left hover:underline break-all" title="Seleccionar estos elementos">${escapeHtml(x.texto)}</button>
                        <span class="text-slate-400 whitespace-nowrap">${x.n.toLocaleString('es-PE')} elem.${x.mayoria ? ' · mayoría' : ''}${a.consAlcance === 'conjunta' ? ` · ${escapeHtml([...x.modelos].join(', '))}` : ''}</span></div>`).join('')}</td>
                    <td class="px-1.5 py-1 text-right">${al.n.toLocaleString('es-PE')}</td></tr>`;
            })).join('');
            return `<div class="border rounded p-2 mb-2" style="border-color:${ok ? '#86efac' : '#fdba74'}">
                <div class="flex flex-wrap items-center gap-2 mb-1"><b>${escapeHtml(g.nombre)}</b>
                    <span class="${ok ? 'text-green-700' : 'text-orange-700'}">${!tot.t ? 'Sin datos para comparar' : ok ? `${pct(tot.c, tot.t)} concordante` : `${pct(tot.i, tot.t)} inconsistente (${tot.i.toLocaleString('es-PE')} de ${tot.t.toLocaleString('es-PE')} elementos)`}</span></div>
                ${tot.t ? `<div class="h-2 rounded overflow-hidden flex mb-1" style="background:#e2e8f0"><div style="width:${tot.c * 100 / tot.t}%; background:${CONS_COLOR.ok}"></div><div style="width:${tot.i * 100 / tot.t}%; background:${CONS_COLOR.mayoria}"></div></div>` : ''}
                <div class="text-slate-500 mb-1">${g.pares.length ? g.pares.map(r => `${escapeHtml(r.colA)}${r.colB ? ` ↔ ${escapeHtml(r.colB)}` : ''}: ${r.inconsistentes ? `<span class="text-orange-700">${r.alertas.length} ${T0.ta.toLowerCase()}(s) ${tipo === 'prot' || tipo === 'pcomp' ? 'con problema' : 'con varios valores'}</span>` : r.total ? 'concordante' : 'sin datos'}`).join(' · ') : (T0.b ? `No hay columnas ${T0.a} y ${T0.b} con el mismo sufijo.` : `No hay columnas ${T0.a}.`)}${g.sinPar.length ? ` · sin pareja: ${g.sinPar.map(escapeHtml).join(', ')}` : ''}</div>
                ${filas ? `<div class="overflow-auto vz-scroll"><table class="w-full"><thead class="sticky top-0" style="background: var(--bg-card, #fff);"><tr class="text-left text-slate-500 border-b border-slate-200">
                    <th class="px-1.5 py-1">Columna</th><th class="px-1.5 py-1">${T0.ta}</th><th class="px-1.5 py-1">${T0.tb}s distintos</th><th class="px-1.5 py-1 text-right">Elem.</th></tr></thead><tbody>${filas}</tbody></table></div>` : ''}
            </div>`;
        }).join('') || '<p class="text-slate-400">No hay modelos.</p>'}</div>`;
    }).join('');
    return cab + bloques;
}

function dibujarConsistenciaBase() {
    const c = raiz?.querySelector('#vz-cons');
    if (!c) return;
    const caja = c.querySelector('.vz-scroll');
    const sc = caja ? caja.scrollTop : 0;
    c.innerHTML = htmlConsistencia();
    const nueva = c.querySelector('.vz-scroll');
    if (nueva) nueva.scrollTop = sc;
}
/** Se llama cuando cambian modelos o filtros: recalcula si está a la vista. */
function invalidarConsistencia() {
    d.aud.consRes = null;
    if (d.clashVista?.origen === 'cons') limpiarVistaChoque();
    if (raiz && ui.abajo === 'cons' && !ui.plegado) dibujarConsistencia();
}

function alertaCons(k) {
    const [tipo, gi, pi, ai] = k.split('|');
    return d.aud.consRes?.[tipo]?.[+gi]?.pares?.[+pi]?.alertas?.[+ai] || null;
}

/** Vista 3D de consistencia (usa la misma vista que los choques: resto transparente). */
function verConsistencia(lista, todo = false) {
    limpiarVistaChoque();
    const els = [];
    lista.forEach(([el, hex]) => { el.clashHex = hex; els.push(el); });
    if (!els.length) { toast('No hay elementos para mostrar'); dibujarConsistencia(); return; }
    d.clashVista = { modo: 'transparente', els, origen: 'cons', todo };
    const sel = new Set(d.sel);
    els.forEach(el => pintar(el, sel.has(el)));
    aplicarVisibilidad();
    encajar(els);
    dibujarConsistencia();
    dibujarBarra();
}

function clicConsistencia(acc, b) {
    const a = d.aud;
    if (acc === 'cons-ver') {
        if (!a.consRes) calcularConsistencia();
        if (d.clashVista?.origen === 'cons' && d.clashVista.todo) { limpiarVistaChoque(); return dibujarConsistencia(); }
        return verConsistencia([...a.consEstado].map(([el, e]) => [el, CONS_COLOR[e]]), true);
    }
    if (acc === 'cons-salir') { limpiarVistaChoque(); return dibujarConsistencia(); }
    if (acc === 'cons-clave') {
        const al = alertaCons(b.dataset.k);
        if (al) verConsistencia(al.valores.flatMap(x => x.els.map(el => [el, x.ok ? CONS_COLOR.ok : x.mayoria ? CONS_COLOR.mayoria : CONS_COLOR.otro])));
        return;
    }
    if (acc === 'cons-valor') {
        const ks = b.dataset.k.split('|');
        const al = alertaCons(ks.slice(0, 4).join('|'));
        const x = al?.valores[+ks[4]];
        if (!x) return;
        fijarSeleccion(x.els);
        dibujarPanel(); dibujarArbol(); dibujarBarra(); marcarFilasAud();
        toast(`${x.els.length} elemento(s) seleccionado(s)`);
        return;
    }
    if (acc === 'cons-csv') return csvConsistencia();
}

function csvConsistencia() {
    const a = d.aud;
    if (!a.consRes) calcularConsistencia();
    const tabla = [['Revisión', 'Modelo', 'Columna', 'Columna par', 'Código / protocolo', 'Nombre / link', 'Elementos', 'Mayoría', 'Modelos', 'IDs']];
    Object.entries(CONS_TIPOS).forEach(([tipo, T0]) => (a.consRes[tipo] || []).forEach(g => g.pares.forEach(r => r.alertas.forEach(al => al.valores.forEach(x => {
        tabla.push([T0.titulo, g.nombre, r.colN ? `${r.colA} + ${r.colN}` : r.colA, r.colB, al.nombre ? `${al.clave} · ${al.nombre}` : al.clave, x.texto, x.n, x.mayoria ? 'Sí' : 'No', [...x.modelos].join(' | '), x.els.slice(0, 500).map(el => el.obj.userData?.id ?? '').join(' ')]);
    })))));
    if (tabla.length === 1) return toast('No hay inconsistencias que exportar');
    const texto = '﻿' + tabla.map(f => f.map(celdaCsv).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([texto], { type: 'text/csv;charset=utf-8' }));
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = `consistencia_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(enlace); enlace.click(); enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------------
// Panel de choques
// ---------------------------------------------------------------------
function htmlConjunto(cj, k) {
    const claves = clavesParametros(modelosAud(cj));
    const n = elementosDeCj(cj).length;
    return `<div class="font-semibold mb-1">Conjunto ${k} <span class="font-normal text-slate-400">(${n.toLocaleString('es-PE')} elementos)</span> <span class="inline-block w-3 h-3 rounded-sm align-middle" style="background:${k === 'A' ? CL_COLOR_A : CL_COLOR_B}"></span></div>
        <div class="mb-1">${d.modelos.map(m => `<label class="flex items-center gap-1 py-0.5"><input type="checkbox" class="vz-cl-modelo" data-cj="${k}" value="${m.id}" ${cj.modelos.has(m.id) ? 'checked' : ''}> <span class="truncate" title="${escapeHtml(m.archivo)}">${escapeHtml(m.archivo)}</span></label>`).join('')}
            <span class="text-slate-400">Ningún modelo marcado = todos</span></div>
        ${htmlFiltros(claves, cj, k, `Filtros ${k}`)}`;
}

function dibujarClashBase() {
    const cont = raiz?.querySelector('#vz-clash');
    if (!cont) return;
    const c = d.clash;
    if (!d.modelos.length) { cont.innerHTML = '<p class="text-xs text-slate-400">Abre un modelo para buscar choques.</p>'; dibujarClashResultados(); return; }
    if (!c.abierta) { cont.innerHTML = '<div class="text-xs text-slate-500"><p class="mb-2">Interferencias por geometría entre dos conjuntos de elementos.</p><button type="button" data-acc="choques" class="text-xs px-3 py-1.5 rounded text-white" style="background: var(--struct);"><i class="fa-solid fa-burst"></i> Activar choques</button></div>'; dibujarClashResultados(); return; }
    const act = document.activeElement;
    const foco = act && act.classList?.contains('vz-aud-f-buscar') && cont.contains(act) ? { i: act.dataset.i, cj: act.dataset.cj, pos: act.selectionStart } : null;
    const dis = c.corriendo ? 'disabled' : '';
    cont.innerHTML = `<div>
        <div class="flex items-center gap-2 mb-2">
            <h3 class="text-sm font-semibold flex-1"><i class="fa-solid fa-burst"></i> Choques</h3>
            <button type="button" data-acc="cl-cerrar" class="text-slate-400 hover:text-slate-700 px-1" title="Desactivar choques"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div>
            <div class="text-xs space-y-3">
                <div class="border border-slate-200 rounded p-2">${htmlConjunto(c.A, 'A')}</div>
                <div class="border border-slate-200 rounded p-2">
                    <label class="flex items-center gap-1 mb-1"><input type="checkbox" id="vz-cl-igual" ${c.bIgualA ? 'checked' : ''}> <b>B igual que A</b> <span class="text-slate-400">(revisar A contra sí mismo)</span></label>
                    ${c.bIgualA ? '' : htmlConjunto(c.B, 'B')}
                </div>
                <div>
                    <div class="font-semibold mb-1">Pruebas</div>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cl-choque" ${c.choque ? 'checked' : ''}> Choque (se cruzan o uno dentro del otro) · tolerancia
                        <input type="number" id="vz-cl-tol" min="0" step="1" class="inp text-xs" style="width: 4.5rem;" value="${c.tol}"> mm</label>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cl-sep" ${c.separacion ? 'checked' : ''}> Separación mínima: avisar si están a menos de
                        <input type="number" id="vz-cl-dist" min="1" step="1" class="inp text-xs" style="width: 4.5rem;" value="${c.dist}"> mm</label>
                    <p class="text-slate-400">Con tolerancia 0, las caras que solo se tocan (muro apoyado en losa) pueden salir como choque.</p>
                </div>
                <div>
                    <div class="font-semibold mb-1">Excluir pares</div>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cl-excat" ${c.exclCat ? 'checked' : ''}> de la misma categoría</label>
                    <label class="flex items-center gap-1 py-0.5"><input type="checkbox" id="vz-cl-exmod" ${c.exclModelo ? 'checked' : ''}> del mismo modelo</label>
                </div>
                ${c.corriendo ? `<div id="vz-cl-progreso">
                        <div class="h-2 rounded bg-slate-200 overflow-hidden mb-1"><div class="vz-cl-barra h-2" style="width:0%; background: var(--accent);"></div></div>
                        <div class="vz-cl-texto text-slate-500">${escapeHtml(c.progreso?.fase || '')}</div>
                        <button type="button" data-acc="cl-cancelar" class="mt-1 text-xs px-2.5 py-1.5 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-stop"></i> Cancelar</button>
                    </div>`
                    : `<button type="button" data-acc="cl-buscar" class="text-xs px-3 py-1.5 rounded text-white" style="background: var(--struct);"><i class="fa-solid fa-magnifying-glass"></i> Buscar choques</button>`}
            </div>
        </div>
    </div>`;
    if (dis) cont.querySelectorAll('input, select').forEach(x => { x.disabled = true; });
    dibujarClashResultados();
    if (c.corriendo) actualizarProgresoClash();
    if (foco) {
        const n = cont.querySelector(`.vz-aud-f-buscar[data-i="${foco.i}"][data-cj="${foco.cj}"]`);
        n?.focus(); n?.setSelectionRange(foco.pos, foco.pos);
    }
}

function etiquetaCorta(el) {
    const u = el.obj.userData || {};
    return `${u.cat ?? el.cat} · ${el.etiqueta}`;
}

function grupoChoque(r) {
    const g = d.clash.agrupar;
    if (g === 'nivel') return r.a.nivel;
    if (g === 'cats') return [r.a.cat, r.b.cat].sort((x, y) => x.localeCompare(y, 'es')).join(' × ');
    if (g === 'tipo') return r.tipo;
    if (g === 'modelos') return [r.a.modelo.archivo, r.b.modelo.archivo].sort().join(' × ');
    return '';
}

function htmlClashResultados() {
    const c = d.clash;
    if (!c.resumen && !c.resultados.length) return '<p class="text-slate-400 p-2">Define A y B y pulsa <b>Buscar choques</b>.</p>';
    const res = c.resultados;
    const nCh = res.filter(r => r.tipo !== 'Separación').length, nSep = res.length - nCh;
    const s = c.resumen;
    const og = (k, t) => `<option value="${k}" ${c.agrupar === k ? 'selected' : ''}>${t}</option>`;
    const claves = clavesParametros(d.modelos);
    const cab = `<div class="flex flex-wrap items-center gap-2 mb-2">
        <span class="font-semibold">${res.length.toLocaleString('es-PE')} hallazgo(s)</span>
        <span class="text-slate-500 flex-1">${nCh.toLocaleString('es-PE')} choque(s) · ${nSep.toLocaleString('es-PE')} separación(es)${s ? ` · A ${s.nA.toLocaleString('es-PE')} × B ${s.nB.toLocaleString('es-PE')} elementos · ${s.revisados.toLocaleString('es-PE')} pares probados en ${(s.ms / 1000).toFixed(1)} s${s.cancelado ? ' · <b>cancelado</b>' : ''}` : ''}</span>
        ${d.clashVista ? '<button type="button" data-acc="cl-salir" class="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-eye"></i> Salir de la vista del choque</button>' : ''}
        <button type="button" data-acc="cl-csv" class="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50" ${res.length ? '' : 'disabled'}><i class="fa-solid fa-file-csv"></i> CSV</button>
    </div>
    <div class="flex flex-wrap items-center gap-1.5 mb-2">
        <span class="text-slate-500"><i class="fa-solid fa-layer-group"></i> Agrupar por</span>
        <select id="vz-cl-agrupar" class="inp text-xs" style="width: auto;">${og('', '— Sin agrupar —')}${og('nivel', 'Nivel de A')}${og('cats', 'Par de categorías')}${og('modelos', 'Par de modelos')}${og('tipo', 'Tipo de hallazgo')}</select>
        <span class="text-slate-500 ml-2">Columnas extra</span>
        ${c.columnas.map((k, i) => `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100">${escapeHtml(k)} <button type="button" data-acc="cl-col-quitar" data-i="${i}" class="text-slate-400 hover:text-red-600"><i class="fa-solid fa-xmark"></i></button></span>`).join('')}
        <select id="vz-cl-col" class="inp text-xs" style="width: 10rem;"><option value="">+ parámetro…</option>${claves.filter(k => !c.columnas.includes(k)).map(k => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('')}</select>
        <span class="text-slate-400 ml-2">Clic: ver · Doble clic: aislar</span>
    </div>`;
    if (!res.length) return cab + '<p class="text-slate-400 p-2">Sin choques ni separaciones con esta configuración.</p>';
    const fmt = (n) => n.toLocaleString('es-PE', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    const fila = (r, i) => `<tr class="border-b border-slate-100 cursor-pointer ${c.sel === i ? 'vz-sel' : 'hover:bg-slate-50'}" data-cl="${i}">
        <td class="px-1.5 py-0.5 tabular-nums">${r.n}</td>
        <td class="px-1.5 whitespace-nowrap">${r.tipo === 'Separación' ? '<i class="fa-solid fa-ruler-horizontal text-amber-500"></i>' : '<i class="fa-solid fa-burst text-red-600"></i>'} ${r.tipo}</td>
        <td class="px-1.5 text-right tabular-nums" title="${r.tipo === 'Separación' ? 'Distancia entre las mallas' : 'Penetración aproximada (menor solape de las cajas)'}">${fmt(r.valor)}</td>
        <td class="px-1.5"><span class="inline-block w-2 h-2 rounded-sm" style="background:${CL_COLOR_A}"></span> ${escapeHtml(etiquetaCorta(r.a))}${d.modelos.length > 1 ? `<div class="text-slate-400">${escapeHtml(r.a.modelo.archivo)}</div>` : ''}</td>
        <td class="px-1.5"><span class="inline-block w-2 h-2 rounded-sm" style="background:${CL_COLOR_B}"></span> ${escapeHtml(etiquetaCorta(r.b))}${d.modelos.length > 1 ? `<div class="text-slate-400">${escapeHtml(r.b.modelo.archivo)}</div>` : ''}</td>
        <td class="px-1.5 whitespace-nowrap">${escapeHtml(r.a.nivel)}</td>
        ${c.columnas.map(k => `<td class="px-1.5">${escapeHtml(textoParam(k, r.a.obj.userData?.params?.[k]))} / ${escapeHtml(textoParam(k, r.b.obj.userData?.params?.[k]))}</td>`).join('')}
    </tr>`;
    let cuerpo = '', mostradas = 0;
    const ancho = 6 + c.columnas.length;
    if (c.agrupar) {
        const grupos = new Map();
        res.forEach((r, i) => { const g = grupoChoque(r); if (!grupos.has(g)) grupos.set(g, []); grupos.get(g).push(i); });
        [...grupos.entries()].sort((x, y) => y[1].length - x[1].length || x[0].localeCompare(y[0], 'es', { numeric: true })).forEach(([g, ids]) => {
            if (mostradas >= c.filas) return;
            cuerpo += `<tr class="font-semibold" style="background: var(--bg-soft, #f6f3ec);"><td colspan="${ancho}" class="px-1.5 py-1">${escapeHtml(g)} <span class="text-slate-400 font-normal">(${ids.length})</span></td></tr>`;
            ids.slice(0, c.filas - mostradas).forEach(i => { cuerpo += fila(res[i], i); mostradas++; });
        });
    } else {
        res.slice(0, c.filas).forEach((r, i) => { cuerpo += fila(r, i); });
        mostradas = Math.min(res.length, c.filas);
    }
    const th = (t, der) => `<th class="py-1 px-1.5 font-semibold whitespace-nowrap ${der ? 'text-right' : 'text-left'}">${escapeHtml(t)}</th>`;
    return cab + `<div class="overflow-auto vz-scroll"><table class="w-full">
        <thead class="sticky top-0" style="background: var(--bg-card, #fff);"><tr class="border-b border-slate-200">${th('N.º')}${th('Tipo')}${th('Prof./dist. (m)', 1)}${th('Elemento A')}${th('Elemento B')}${th('Nivel A')}${c.columnas.map(k => th(`${k} (A / B)`)).join('')}</tr></thead>
        <tbody>${cuerpo}</tbody></table>
        ${res.length > mostradas ? `<button type="button" data-acc="cl-mas" class="text-sky-700 hover:underline p-1">Ver ${Math.min(CL_MAX_FILAS, res.length - mostradas)} más (de ${res.length - mostradas} restantes; el CSV lleva todo)</button>` : ''}
    </div>`;
}

function dibujarClashResultadosBase() {
    const c = raiz?.querySelector('#vz-cl-resultados');
    if (!c) return;
    if (!d.clash.abierta) { c.innerHTML = '<p class="text-slate-400 p-2">Activa <b>Choques</b> (panel derecho) y pulsa Buscar: los resultados aparecen aquí.</p>'; return; }
    const caja = c.querySelector('.overflow-auto');
    const sc = caja ? caja.scrollTop : 0;
    c.innerHTML = htmlClashResultados();
    const nueva = c.querySelector('.overflow-auto');
    if (nueva) nueva.scrollTop = sc;
    c.querySelectorAll('button[disabled]').forEach(b => b.disabled = true);
}

function csvChoques() {
    const c = d.clash;
    if (!c.resultados.length) return;
    const lado = (L) => [`Modelo ${L}`, `ID ${L}`, `UID ${L}`, `Categoría ${L}`, `Familia ${L}`, `Tipo ${L}`, `Nivel ${L}`, ...c.columnas.map(k => `${k} ${L}`)];
    const datos = (el) => { const u = el.obj.userData || {}; return [el.modelo.archivo, u.id ?? '', u.uid ?? '', u.cat ?? el.cat, u.fam ?? '', u.tipo ?? '', el.nivel, ...c.columnas.map(k => textoParam(k, u.params?.[k]))]; };
    const tabla = [['N.º', 'Tipo', 'Profundidad o distancia (m)', ...lado('A'), ...lado('B'), 'Este (m)', 'Norte (m)', 'Cota (m)']];
    c.resultados.forEach(r => {
        const p = r.punto.clone().add(d.offset);
        tabla.push([r.n, r.tipo, r.valor, ...datos(r.a), ...datos(r.b), p.x, -p.z, p.y]);
    });
    const texto = '﻿' + tabla.map(f => f.map(celdaCsv).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([texto], { type: 'text/csv;charset=utf-8' }));
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = `choques_${new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Lima' })}.csv`;
    document.body.appendChild(enlace); enlace.click(); enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function abrirChoques(si = !d.clash.abierta) {
    d.clash.abierta = si;
    if (!si) { d.clash.cancelar = true; limpiarVistaChoque(); if (ui.der === 'clash') mostrarPestana('der', 'prop'); }
    else { mostrarPestana('der', 'clash', { fijar: true }); if (d.clash.resultados.length) mostrarAbajo('choques'); }
    dibujarClash();
    dibujarBarra();
}

function clicChoques(acc, b) {
    const c = d.clash;
    if (acc === 'choques') return abrirChoques();
    if (acc === 'cl-cerrar') return abrirChoques(false);
    if (acc === 'cl-buscar') return buscarChoques();
    if (acc === 'cl-cancelar') { c.cancelar = true; return; }
    if (acc === 'cl-salir') return limpiarVistaChoque(true);
    if (acc === 'cl-csv') return csvChoques();
    if (acc === 'cl-mas') { c.filas += CL_MAX_FILAS; return dibujarClashResultados(); }
    if (acc === 'cl-col-quitar') { c.columnas.splice(Number(b.dataset.i), 1); return dibujarClashResultados(); }
}

/** change en el panel de choques. Devuelve true si lo atendió. */
function cambioChoques(t) {
    const c = d.clash;
    if (t.classList.contains('vz-cl-modelo')) {
        const cj = t.dataset.cj === 'B' ? c.B : c.A, id = Number(t.value);
        t.checked ? cj.modelos.add(id) : cj.modelos.delete(id);
        dibujarClash(); return true;
    }
    const num = (x, def) => { const n = Number(x); return isFinite(n) && n >= 0 ? n : def; };
    if (t.id === 'vz-cl-igual') { c.bIgualA = t.checked; dibujarClash(); return true; }
    if (t.id === 'vz-cl-choque') { c.choque = t.checked; return true; }
    if (t.id === 'vz-cl-sep') { c.separacion = t.checked; return true; }
    if (t.id === 'vz-cl-tol') { c.tol = num(t.value, 0); return true; }
    if (t.id === 'vz-cl-dist') { c.dist = Math.max(num(t.value, 50), 1); return true; }
    if (t.id === 'vz-cl-excat') { c.exclCat = t.checked; return true; }
    if (t.id === 'vz-cl-exmod') { c.exclModelo = t.checked; return true; }
    if (t.id === 'vz-cl-agrupar') { c.agrupar = t.value; dibujarClashResultados(); return true; }
    if (t.id === 'vz-cl-col') { if (t.value) c.columnas.push(t.value); dibujarClashResultados(); return true; }
    return false;
}

// Plantillas: los modelos se recuerdan por modelo_id o nombre de archivo
function modelosAGuardar(ids) {
    return [...ids].map(id => d.modelos.find(m => m.id === id)).filter(Boolean)
        .map(m => ({ modelo_id: m.extras?.modelo_id ?? null, archivo: m.extras?.archivo ?? m.archivo }));
}
function modelosDesdeGuardados(guardados) {
    const ids = new Set();
    (Array.isArray(guardados) ? guardados : []).forEach(g => d.modelos.forEach(m => {
        const x = m.extras || {};
        const porId = g.modelo_id && x.modelo_id && String(g.modelo_id) === String(x.modelo_id);
        const porNombre = !g.modelo_id || !x.modelo_id ? (g.archivo && (g.archivo === x.archivo || g.archivo === m.archivo)) : false;
        if (porId || porNombre) ids.add(m.id);
    }));
    return ids;
}
const filtrosAGuardar = (cj) => cj.filtros.filter(f => f.p).map(f => ({ p: f.p, op: f.op, valores: [...f.valores], texto: f.texto, desde: f.desde, hasta: f.hasta }));
const filtrosDesdeGuardados = (lista) => (Array.isArray(lista) ? lista : []).filter(f => f && typeof f.p === 'string').slice(0, AUD_MAX_FILTROS)
    .map(f => ({ ...nuevoFiltro(), p: f.p, op: AUD_OPS[f.op] ? f.op : 'en', valores: new Set(Array.isArray(f.valores) ? f.valores.map(String) : []), texto: f.texto ?? '', desde: f.desde ?? '', hasta: f.hasta ?? '' }));

function configChoques() {
    const c = d.clash;
    const cj = (x) => ({ modelos: modelosAGuardar(x.modelos), filtros: filtrosAGuardar(x), logica: x.logica });
    return { A: cj(c.A), B: cj(c.B), b_igual_a: c.bIgualA, choque: c.choque, tol_mm: c.tol, separacion: c.separacion, dist_mm: c.dist, excl_cat: c.exclCat, excl_modelo: c.exclModelo, columnas: [...c.columnas] };
}
function aplicarConfigChoques(x) {
    if (!x || typeof x !== 'object') return;
    const c = d.clash;
    const cj = (g) => ({ modelos: modelosDesdeGuardados(g?.modelos), filtros: filtrosDesdeGuardados(g?.filtros), logica: g?.logica === 'o' ? 'o' : 'y' });
    c.A = cj(x.A); c.B = cj(x.B);
    c.bIgualA = x.b_igual_a !== false;
    c.choque = x.choque !== false; c.tol = Number(x.tol_mm) >= 0 ? Number(x.tol_mm) : 0;
    c.separacion = x.separacion !== false; c.dist = Number(x.dist_mm) > 0 ? Number(x.dist_mm) : 50;
    c.exclCat = !!x.excl_cat; c.exclModelo = !!x.excl_modelo;
    c.columnas = Array.isArray(x.columnas) ? x.columnas.filter(k => typeof k === 'string') : [];
    c.abierta = true;
}

// =====================================================================
// MODELOS DEL PROYECTO (V2, 2026-12-10): .glb guardados en Cloudflare R2
//  - Lista = tabla visor_modelos (sql/028_visor_modelos.sql), SOLO la última
//    versión de cada modelo. Todos ven y abren (visitante incluido).
//  - Subir / reemplazar = admin, coordinador y supervisores BIM; eliminar = admin.
//    La Edge Function "visor-modelos" revisa el rol y entrega enlaces temporales
//    (1 h) para subir o bajar directo entre el navegador y R2.
//  - Nombre y clave del modelo = nombre del archivo .glb (2026-12-11). Subir
//    otro .glb con el MISMO nombre REEMPLAZA al anterior. El archivo Revit
//    (rutaArchivo) es solo informativo: al exportar vínculos desde un federado
//    trae la ruta del federado y no sirve para distinguir modelos.
//  - Caché del navegador (Cache Storage): el .glb se descarga una vez; se vuelve
//    a bajar solo si alguien sube una versión nueva (cambia su ruta en R2).
// =====================================================================
const NUBE_CACHE = 'visor-modelos-v1';
const urlCache = (objeto) => `${location.origin}/__visor-modelos__/${objeto}`;
const prefijoObjeto = (objeto) => String(objeto || '').split('/').slice(0, 2).join('/') + '/';

function nubeVacia() {
    return { abierta: true, lista: null, error: '', cargando: false, enCache: new Set(), sel: new Set(), tareas: new Map(), subidas: [], buscar: '' };
}
const puedeSubirNube = () => !state.isVisitante && !!(state.isAdmin || state.isCoordinador || state.isSupervisor);
const puedeEliminarNube = () => !!state.isAdmin;

async function llamarNube(body) {
    const { data, error } = await supabaseClient.functions.invoke('visor-modelos', { body });
    if (error) {
        let msg = error.message;
        try { const j = await error.context?.json?.(); if (j?.error) msg = j.error; } catch { /* sin cuerpo */ }
        if (/Failed to send|NetworkError|Failed to fetch/i.test(msg)) msg = 'No se encontró la función "visor-modelos" en Supabase. Revisa que esté desplegada (supabase/functions/visor-modelos/LEEME.md).';
        throw new Error(msg);
    }
    if (data?.error) throw new Error(data.error);
    return data;
}

async function cargarNube() {
    const n = d.nube;
    n.cargando = true; dibujarNube();
    const { data, error } = await supabaseClient.from('visor_modelos').select('*').order('nombre');
    if (d.nube !== n) return;     // se salió de la pestaña
    n.cargando = false;
    if (error) {
        n.error = faltaTabla(error) || /visor_modelos/.test(error.message || '') ? 'Falta ejecutar sql/028_visor_modelos.sql en Supabase.' : `No se pudo leer la lista de modelos: ${error.message}`;
        n.lista = [];
    } else {
        n.error = '';
        n.lista = data || [];
        const vivos = new Set(n.lista.map(m => m.id));
        n.sel = new Set([...n.sel].filter(id => vivos.has(id)));
    }
    await revisarCache(!error);
    if (d.nube !== n) return;
    dibujarNube();
}

/** Qué modelos ya están en este equipo; borra del caché las versiones que ya no existen. */
async function revisarCache(limpiar) {
    const n = d.nube;
    n.enCache = new Set();
    if (!('caches' in window)) return;
    try {
        const c = await caches.open(NUBE_CACHE);
        const vivos = new Set((n.lista || []).map(m => urlCache(m.objeto)));
        for (const k of await c.keys()) {
            if (vivos.has(k.url)) n.enCache.add(k.url);
            else if (limpiar) await c.delete(k);
        }
    } catch (e) { console.warn('Caché de modelos no disponible', e); }
}
async function leerCache(objeto) {
    if (!('caches' in window)) return null;
    try {
        const r = await (await caches.open(NUBE_CACHE)).match(urlCache(objeto));
        return r ? await r.arrayBuffer() : null;
    } catch (e) { return null; }
}
async function guardarCache(objeto, cuerpo) {
    if (!('caches' in window)) return;
    try {
        const c = await caches.open(NUBE_CACHE);
        const pre = urlCache(prefijoObjeto(objeto));
        for (const k of await c.keys()) if (k.url.startsWith(pre) && k.url !== urlCache(objeto)) await c.delete(k);
        await c.put(urlCache(objeto), new Response(cuerpo, { headers: { 'Content-Type': 'model/gltf-binary' } }));
        d.nube.enCache.add(urlCache(objeto));
    } catch (e) { console.warn('No se pudo guardar el modelo en el caché del navegador', e); }
}

async function descargarConProgreso(url, total, alAvanzar) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`R2 respondió ${r.status} al descargar.`);
    const largo = Number(r.headers.get('content-length')) || total || 0;
    if (!r.body || !largo) return await r.arrayBuffer();
    const salida = new Uint8Array(largo);
    const lector = r.body.getReader();
    let pos = 0, extra = [];
    for (;;) {
        const { done, value } = await lector.read();
        if (done) break;
        if (pos + value.length <= largo) salida.set(value, pos); else extra.push(value);
        pos += value.length;
        alAvanzar(Math.min(pos / largo, 1));
    }
    if (!extra.length && pos === largo) return salida.buffer;
    const todo = new Uint8Array(pos);           // el servidor mandó otro tamaño
    todo.set(salida.subarray(0, Math.min(pos, largo)));
    let p = largo; extra.forEach(x => { todo.set(x, p); p += x.length; });
    return todo.buffer;
}

function subirConProgreso(url, file, alAvanzar) {
    return new Promise((ok, mal) => {
        const x = new XMLHttpRequest();
        x.open('PUT', url);
        x.upload.onprogress = e => { if (e.lengthComputable) alAvanzar(e.loaded / e.total); };
        x.onload = () => (x.status >= 200 && x.status < 300 ? ok() : mal(new Error(`R2 respondió ${x.status} al subir. ${x.status === 403 ? 'Revisa la clave de acceso de R2.' : ''}`)));
        x.onerror = () => mal(new Error('No se pudo conectar con R2. Revisa la configuración CORS del bucket (LEEME de visor-modelos).'));
        x.send(file);
    });
}

function tareaNube(id, texto, pct) {
    d.nube.tareas.set(id, { texto, pct });
    const el = raiz?.querySelector(`[data-nube-tarea="${id}"]`);
    if (el) el.textContent = pct == null ? texto : `${texto} ${Math.round(pct * 100)} %`;
    else dibujarNube();
}

async function abrirDeNube(ids) {
    const n = d.nube;
    let abiertos = 0;
    for (const id of ids) {
        if (!v || d.nube !== n) return;
        const m = (n.lista || []).find(x => x.id === id);
        if (!m || n.tareas.has(id)) continue;
        if (d.modelos.some(x => x.nubeId === id)) { toast(`${nombreNube(m)} ya está abierto`); continue; }
        try {
            let buf = await leerCache(m.objeto);
            if (!buf) {
                tareaNube(id, 'Descargando', 0);
                const { enlaces } = await llamarNube({ accion: 'descargar', ids: [id] });
                const e = (enlaces || []).find(x => x.id === id);
                if (!e) throw new Error('El modelo ya no existe. Actualiza la lista.');
                buf = await descargarConProgreso(e.url, m.peso, p => tareaNube(id, 'Descargando', p));
                tareaNube(id, 'Guardando en este equipo', null);
                await guardarCache(m.objeto, buf);
            }
            tareaNube(id, 'Abriendo', null);
            if (await cargarBuffer(buf, m.archivo_glb, buf.byteLength, { nubeId: id })) abiertos++;
        } catch (e) {
            console.error(e);
            toast(`No se pudo abrir ${nombreNube(m)}: ${e?.message || e}`);
        } finally {
            n.tareas.delete(id);
            n.sel.delete(id);
            dibujarNube();
        }
    }
    if (abiertos && d.nube === n) {
        const dock = raiz?.querySelector('.vz-izq');
        mostrarPestana('izq', 'arbol');
        if (dock && !dock.classList.contains('fijo')) dock.classList.remove('abierto');
    }
}

// Límite práctico del bloque JSON: Chrome no crea textos de más de ~512 M caracteres
const LIMITE_JSON = 500 * 1048576;
const AVISO_PESO = 200 * 1048576;
function mensajeJsonGrande(nombre, json) {
    return `${nombre ? `${nombre}: ` : ''}la parte de datos (JSON) pesa ${mb(json)} y el navegador solo puede leer hasta ~${mb(LIMITE_JSON)}. ` +
        'Expórtalo con el formato compacto de WebModelExport (parámetros sin repetir, JSON sin espacios) o divídelo por niveles.';
}
/** Tamaños de la cabecera de un .glb (null si no es .glb). */
function tamanosGlb(dv) {
    if (dv.byteLength < 20 || dv.getUint32(0, true) !== 0x46546C67 || dv.getUint32(16, true) !== 0x4E4F534A) return null;
    return { total: dv.getUint32(8, true), json: dv.getUint32(12, true) };
}

/** Lee solo el bloque JSON del .glb (sin cargar la geometría). */
async function leerCabeceraGlb(file) {
    const cab = new DataView(await file.slice(0, 20).arrayBuffer());
    if (cab.byteLength < 20 || cab.getUint32(0, true) !== 0x46546C67) throw new Error('no es un archivo .glb válido');
    const largo = cab.getUint32(12, true);
    if (largo > LIMITE_JSON) throw new Error(mensajeJsonGrande('', largo));
    if (cab.getUint32(16, true) !== 0x4E4F534A) throw new Error('el .glb no empieza con su bloque JSON');
    const json = JSON.parse(await file.slice(20, 20 + largo).text());
    const extras = json.scenes?.[json.scene ?? 0]?.extras || {};
    const elementos = (json.nodes || []).filter(x => x.extras && x.extras.uid != null && x.extras.uid !== '').length;
    return { extras, elementos };
}
const nombreBase = (s) => String(s || '').split(/[\\/]/).pop().trim();
const origenRevit = (m) => nombreBase(m?.extras?.rutaArchivo ?? m?.extras?.archivo ?? '');

const nombreModelo = (glb) => String(glb || '').replace(/\.glb$/i, '');
/** Nombre a mostrar de un modelo del proyecto: el del .glb (filas antiguas guardaban el del Revit). */
const nombreNube = (m) => nombreModelo(m?.archivo_glb) || m?.nombre || '';

function datosSubida(file, extras, elementos, lista = []) {
    const glb = file.name.toLowerCase();
    // mismo .glb ya subido (aunque se haya guardado con la clave antigua rvt:/id:) -> se reemplaza
    const previo = lista.find(m => String(m.archivo_glb || '').toLowerCase() === glb);
    const clave = previo ? previo.clave : `glb:${glb}`;
    const chicos = {};
    Object.entries(extras).forEach(([k, val]) => { try { if (JSON.stringify(val).length <= 2000) chicos[k] = val; } catch { /* no serializable */ } });
    return {
        file, clave,
        nombre: nombreModelo(file.name),
        archivo_glb: file.name,
        fecha_export: extras.fecha_export ?? extras.fechaExportacion ?? null,
        version_addin: extras.version_addin ?? extras.versionAddin ?? null,
        elementos, extras: chicos
    };
}

async function subirANube(files) {
    const n = d.nube;
    if (!puedeSubirNube()) return toast('Solo admin, coordinador o supervisores BIM pueden subir modelos');
    const lista = [...files].filter(f => /\.glb$/i.test(f.name));
    if (lista.length < files.length) toast('Solo se suben archivos .glb');
    const items = [];
    for (const f of lista) {
        try { const { extras, elementos } = await leerCabeceraGlb(f); items.push(datosSubida(f, extras, elementos, n.lista || [])); }
        catch (e) { toast(`${f.name}: ${e.message}`); }
    }
    if (!items.length) return;
    const repetidas = items.filter((it, i) => items.findIndex(x => x.clave === it.clave) !== i);
    if (repetidas.length) return toast(`Elegiste dos archivos del mismo modelo (${repetidas.map(x => x.nombre).join(', ')}). Sube solo uno.`);
    const det = items.map(it => {
        const p = (n.lista || []).find(m => m.clave === it.clave);
        return `• ${it.archivo_glb} (${mb(it.file.size)}${it.file.size > AVISO_PESO ? ' ⚠ PESADO' : ''}) → ${p ? `REEMPLAZA a "${nombreNube(p)}" (subido el ${fechaLegible(p.subido_en)}${p.subido_por_nombre ? ` por ${p.subido_por_nombre}` : ''})` : 'modelo nuevo'}`;
    }).join('\n');
    const pesados = items.some(it => it.file.size > AVISO_PESO)
        ? `\n\n⚠ Hay modelos de más de ${mb(AVISO_PESO)}: tardarán en abrir y pueden agotar la memoria del navegador al federar varios. Se recomienda exportar con el formato compacto y compresión meshopt.`
        : '';
    if (!confirm(`¿Subir ${items.length} modelo(s) al proyecto? Todos podrán verlos.\n\n${det}${pesados}`)) return;

    n.subidas = items.map(it => ({ nombre: it.archivo_glb, pct: 0, estado: 'En cola' }));
    dibujarNube();
    let ok = 0;
    for (let i = 0; i < items.length; i++) {
        const it = items[i], s = n.subidas[i];
        const marcar = (estado, pct = s.pct) => {
            s.estado = estado; s.pct = pct;
            const el = raiz?.querySelector(`[data-nube-subida="${i}"]`);
            if (el) { el.querySelector('.vz-ns-t').textContent = estado; el.querySelector('.vz-ns-b').style.width = `${Math.round(pct * 100)}%`; }
        };
        try {
            marcar('Preparando', 0);
            const { objeto, url } = await llamarNube({ accion: 'subir', clave: it.clave, archivo_glb: it.archivo_glb });
            await subirConProgreso(url, it.file, p => marcar(`Subiendo ${Math.round(p * 100)} %`, p));
            marcar('Registrando', 1);
            const { modelo, reemplazado } = await llamarNube({
                accion: 'confirmar', clave: it.clave, objeto, nombre: it.nombre, archivo_glb: it.archivo_glb,
                fecha_export: it.fecha_export, version_addin: it.version_addin, elementos: it.elementos, extras: it.extras
            });
            await guardarCache(modelo.objeto, it.file);
            marcar(reemplazado ? 'Listo (reemplazado)' : 'Listo', 1);
            ok++;
        } catch (e) {
            console.error(e);
            marcar(`Error: ${e?.message || e}`, 0);
            s.error = true;
        }
    }
    if (d.nube !== n) return;
    if (ok) toast(`${ok} modelo(s) subidos al proyecto`);
    n.subidas = n.subidas.filter(s => s.error);
    await cargarNube();
}

async function eliminarDeNube(id) {
    const m = (d.nube.lista || []).find(x => x.id === id);
    if (!m || !puedeEliminarNube()) return;
    if (!confirm(`¿Eliminar "${nombreNube(m)}" del proyecto?\n\nSe borra el archivo para todos. No se puede deshacer.`)) return;
    try {
        await llamarNube({ accion: 'eliminar', id });
        toast('Modelo eliminado del proyecto');
    } catch (e) { toast(`No se pudo eliminar: ${e.message}`); }
    await cargarNube();
}

function abrirNube() {
    if (d.nube.lista == null && !d.nube.cargando) cargarNube();
    mostrarPestana('izq', 'nube', { abrir: true });
}

function dibujarNubeBase() {
    const cont = raiz?.querySelector('#vz-nube');
    if (!cont) return;
    const n = d.nube;
    const lista = n.lista || [];
    const q = n.buscar.trim().toLowerCase();
    const vis = q ? lista.filter(m => `${nombreNube(m)} ${m.archivo_glb} ${origenRevit(m)}`.toLowerCase().includes(q)) : lista;
    const total = lista.reduce((a, m) => a + Number(m.peso || 0), 0);
    const abierto = (id) => d.modelos.some(x => x.nubeId === id);
    const marcables = vis.filter(m => !abierto(m.id) && !n.tareas.has(m.id));
    const todos = marcables.length && marcables.every(m => n.sel.has(m.id));
    const nSel = [...n.sel].filter(id => !abierto(id)).length;
    const bot = (acc, icono, texto, titulo, extra = '', clase = 'border border-slate-300 hover:bg-slate-50') =>
        `<button type="button" data-acc="${acc}" ${extra} title="${titulo}" class="text-xs px-2 py-1 rounded ${clase} disabled:opacity-40 disabled:cursor-not-allowed"><i class="fa-solid ${icono}"></i> ${texto}</button>`;
    const estado = (m) => {
        const t = n.tareas.get(m.id);
        if (t) return `<span class="text-sky-700" data-nube-tarea="${m.id}">${escapeHtml(t.pct == null ? t.texto : `${t.texto} ${Math.round(t.pct * 100)} %`)}</span>`;
        if (abierto(m.id)) return '<span class="text-green-700"><i class="fa-solid fa-eye"></i> Abierto</span>';
        if (n.enCache.has(urlCache(m.objeto))) return '<span class="text-slate-500" title="Ya está descargado en este equipo: abre sin descargar"><i class="fa-solid fa-hard-drive"></i> En este equipo</span>';
        return '<span class="text-slate-400" title="Se descargará al abrirlo"><i class="fa-solid fa-cloud"></i> En la nube</span>';
    };
    const filas = vis.map(m => `<div class="py-1.5 border-b border-slate-100 flex gap-2 items-start">
        <input type="checkbox" class="vz-nube-chk mt-0.5" value="${m.id}" ${n.sel.has(m.id) && !abierto(m.id) ? 'checked' : ''} ${abierto(m.id) || n.tareas.has(m.id) ? 'disabled' : ''}>
        <div class="flex-1 min-w-0">
            <div class="font-semibold break-all" title="${escapeHtml(origenRevit(m) ? `Exportado desde ${origenRevit(m)}` : m.archivo_glb)}">${escapeHtml(nombreNube(m))}</div>
            <div class="text-slate-500">${mb(Number(m.peso || 0))}${m.elementos != null ? ` · ${Number(m.elementos).toLocaleString('es-PE')} elem.` : ''}${m.version_addin ? ` · add-in ${escapeHtml(m.version_addin)}` : ''}</div>
            <div class="text-slate-400" title="${escapeHtml(m.archivo_glb)}">Exportado ${escapeHtml(fechaLegible(m.fecha_export) || '—')} · subido ${escapeHtml(fechaLegible(m.subido_en))}${m.subido_por_nombre ? ` por ${escapeHtml(m.subido_por_nombre)}` : ''}</div>
            <div class="mt-0.5">${estado(m)}</div>
        </div>
        <div class="flex flex-col gap-1 items-end">
            ${abierto(m.id) ? '' : bot('nube-abrir-uno', 'fa-folder-open', 'Abrir', 'Abrir en el visor', `data-id="${m.id}" ${n.tareas.has(m.id) ? 'disabled' : ''}`)}
            ${puedeEliminarNube() ? bot('nube-eliminar', 'fa-trash', '', 'Eliminar del proyecto (para todos)', `data-id="${m.id}"`, 'text-red-600 hover:bg-red-50') : ''}
        </div>
    </div>`).join('');
    const subidas = n.subidas.map((s, i) => `<div class="mb-1" data-nube-subida="${i}">
        <div class="flex justify-between text-[11px]"><span class="truncate">${escapeHtml(s.nombre)}</span><span class="vz-ns-t ${s.error ? 'text-red-600' : 'text-slate-500'}">${escapeHtml(s.estado)}</span></div>
        <div class="h-1.5 rounded bg-slate-200 overflow-hidden"><div class="vz-ns-b h-full" style="width:${Math.round(s.pct * 100)}%; background: var(--accent);"></div></div>
    </div>`).join('');
    cont.innerHTML = `<div class="text-xs">
        <div class="flex flex-wrap items-center gap-1 mb-2">
            <span class="text-slate-500 flex-1">${n.lista ? `${lista.length} modelo(s) · ${mb(total)}` : ''}</span>
            ${bot('nube-recargar', 'fa-rotate', '', 'Actualizar la lista')}
        </div>
        <div class="flex flex-wrap gap-1 mb-2">
            ${bot('nube-abrir', 'fa-folder-open', `Abrir marcados${nSel ? ` (${nSel})` : ''}`, 'Abrir en el visor los modelos marcados', nSel ? '' : 'disabled', 'bg-sky-600 text-white hover:bg-sky-700')}
            ${puedeSubirNube() ? bot('nube-subir', 'fa-cloud-arrow-up', 'Subir .glb', 'Subir o reemplazar modelos del proyecto (el que tenga el mismo archivo Revit se reemplaza)', n.subidas.some(s => !s.error && !/^Listo/.test(s.estado)) ? 'disabled' : '') : ''}
        </div>
        ${n.error ? `<p class="text-red-600 mb-2"><i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(n.error)}</p>` : ''}
        ${subidas ? `<div class="mb-2">${subidas}</div>` : ''}
        ${n.cargando && !n.lista ? '<p class="text-slate-400"><i class="fa-solid fa-spinner fa-spin"></i> Cargando la lista…</p>'
        : !lista.length ? (n.error ? '' : `<p class="text-slate-500">Todavía no hay modelos en el proyecto. ${puedeSubirNube() ? 'Usa <b>Subir .glb</b> para agregarlos.' : 'Un supervisor o el coordinador BIM puede subirlos.'}</p>`)
        : `${lista.length > 6 ? `<input id="vz-nube-buscar" type="search" class="inp text-xs mb-1" placeholder="Buscar modelo…" value="${escapeHtml(n.buscar)}">` : ''}
        <label class="flex items-center gap-1 py-1 text-slate-500 border-b border-slate-200"><input type="checkbox" class="vz-nube-todos" ${todos ? 'checked' : ''} ${marcables.length ? '' : 'disabled'}> Marcar todos</label>
        <div>${filas || '<p class="py-2 text-slate-400">Ningún modelo coincide con la búsqueda.</p>'}</div>
        <p class="text-[11px] text-slate-400 mt-2">Solo se guarda la última versión de cada modelo. Lo descargado queda en este equipo y abre sin volver a descargar.</p>`}
    </div>`;
}

function clicNube(acc, b) {
    const n = d.nube;
    if (acc === 'nube') return abrirNube();
    if (acc === 'nube-recargar') return cargarNube();
    if (acc === 'nube-subir') return raiz.querySelector('#vz-subir').click();
    if (acc === 'nube-abrir') return abrirDeNube([...n.sel].filter(id => !d.modelos.some(x => x.nubeId === id)));
    if (acc === 'nube-abrir-uno') return abrirDeNube([Number(b.dataset.id)]);
    if (acc === 'nube-eliminar') return eliminarDeNube(Number(b.dataset.id));
}
function cambioNube(t) {
    const n = d.nube;
    if (t.classList.contains('vz-nube-chk')) { t.checked ? n.sel.add(Number(t.value)) : n.sel.delete(Number(t.value)); dibujarNube(); return true; }
    if (t.classList.contains('vz-nube-todos')) {
        raiz.querySelectorAll('.vz-nube-chk:not(:disabled)').forEach(c => { t.checked ? n.sel.add(Number(c.value)) : n.sel.delete(Number(c.value)); });
        dibujarNube(); return true;
    }
    return false;
}

function estadoVacio() {
    return {
        modelos: [],            // [{ id, archivo, bytes, ms, extras, group, niveles: Map, elementos: [], stats }]
        porObjeto: new Map(),   // Object3D (nodo del elemento) -> elemento
        offset: null,           // Vector3 restado a todos los modelos
        sel: [],                // elementos seleccionados (Ctrl+clic suma)
        vistaInicio: null,      // { pos, target } para Ctrl+Inicio
        panelesOcultos: false,  // Tab
        filtroNivel: '',        // '' = todos
        abiertos: new Set(),    // claves del árbol expandidas
        verMas: new Map(),      // clave de categoría -> nº de elementos a mostrar
        busqueda: '',
        propBusqueda: '',
        ocultarVacios: false,
        metaAbierta: true,
        aud: audVacia(),        // panel de auditoría (colorear y tabla)
        clash: clashVacio(),    // panel de choques
        clashVista: null,       // { modo, els } choque que se está viendo
        nube: nubeVacia(),      // modelos del proyecto (Cloudflare R2)
        corte: corteVacio(),    // cortes de sección (planos o caja)
        sigId: 1
    };
}
let d = estadoVacio();

// ---------------------------------------------------------------------
// Entrada desde app.js
// ---------------------------------------------------------------------
export async function renderVisor(container) {
    if (raiz && v) {               // misma sesión del visor: se re-engancha el DOM
        container.appendChild(raiz);
        ajustarAlto();
        ajustarTamano();
        aplicarFondo();
        pedirRender();
        return;
    }
    container.innerHTML = '<p class="text-xs text-slate-400 p-6 text-center"><i class="fa-solid fa-spinner fa-spin"></i> Cargando el visor 3D…</p>';
    try {
        await cargarLibrerias();
    } catch (e) {
        console.error(e);
        container.innerHTML = '<div class="card p-6 text-sm text-red-600">No se pudo descargar three.js. Revisa tu conexión a internet y vuelve a abrir la pestaña.</div>';
        return;
    }
    if (state.currentTab !== 'visor') return;
    container.innerHTML = '';
    raiz = document.createElement('div');
    raiz.className = 'vz-raiz';
    raiz.innerHTML = plantilla();
    container.appendChild(raiz);
    iniciarMotor();
    conectarEventos();
    conectarDocks();
    conectarTamanos();
    aplicarPestanas();
    dibujarArbol();
    dibujarPanel();
    dibujarMeta();
    dibujarAuditoria();
    dibujarClash();
    dibujarBarra();
    ajustarAlto();
    cargarNube();
    if (!d.modelos.length) mostrarPestana('izq', 'nube', { abrir: true });
}

/** Libera memoria de GPU y del navegador. Se llama al salir de la pestaña. */
export function liberarVisor() {
    if (!v) { raiz = null; return; }
    cancelAnimationFrame(v.raf);
    window.removeEventListener('keydown', v.onKeyDown);
    window.removeEventListener('keyup', v.onKeyUp);
    window.removeEventListener('blur', v.onBlur);
    window.removeEventListener('resize', v.onResize);
    document.removeEventListener('fullscreenchange', v.onPantalla);
    if (document.fullscreenElement === raiz) document.exitFullscreen?.();
    d.modelos.forEach(m => liberarObjeto(m.group));
    d.clash.cancelar = true;
    v.selMat?.dispose();
    v.matFantasma?.dispose();
    v.marcaChoque?.geometry.dispose(); v.marcaChoque?.material.dispose();
    v.marcador?.geometry.dispose(); v.marcador?.material.dispose();
    liberarCorte();
    v.controls.dispose();
    v.ro?.disconnect();
    v.mo?.disconnect();
    v.renderer.dispose();
    v.renderer.forceContextLoss?.();
    v = null;
    raiz = null;
    d = estadoVacio();
    ui = uiInicial();
}

async function cargarLibrerias() {
    if (T && libs) return;
    const [three, cc, gl, dr, mo, bvh] = await Promise.all([
        import('three'),
        import('camera-controls'),
        import('three/addons/loaders/GLTFLoader.js'),
        import('three/addons/loaders/DRACOLoader.js'),
        import('three/addons/libs/meshopt_decoder.module.js'),
        import('three-mesh-bvh')
    ]);
    T = three;
    cc.default.install({ THREE: three });
    // Clic y punto de giro rápidos: índice espacial por geometría del lote
    T.BatchedMesh.prototype.computeBoundsTree = bvh.computeBatchedBoundsTree;
    T.BatchedMesh.prototype.disposeBoundsTree = bvh.disposeBatchedBoundsTree;
    T.BatchedMesh.prototype.raycast = bvh.acceleratedRaycast;
    T.Mesh.prototype.raycast = bvh.acceleratedRaycast;   // la usa internamente el raycast de lotes
    // Descompresión meshopt en hilos aparte (no congela la pantalla con modelos grandes)
    try { mo.MeshoptDecoder.useWorkers?.(Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))); } catch { /* sin workers: sigue en el hilo principal */ }
    libs = { bvh, CameraControls: cc.default, GLTFLoader: gl.GLTFLoader, DRACOLoader: dr.DRACOLoader, MeshoptDecoder: mo.MeshoptDecoder };
}

// ---------------------------------------------------------------------
// Maquetación
// ---------------------------------------------------------------------
function plantilla() {
    const pin = (lado) => `<button type="button" data-acc="fijar" data-lado="${lado}" class="vz-pin text-slate-400 hover:text-sky-700 px-1" title="Fijar panel (no se oculta)"><i class="fa-solid fa-thumbtack"></i></button>`;
    const pest = (lado, k, icono, t) => `<button type="button" data-acc="pestana" data-lado="${lado}" data-k="${k}" class="vz-pest"><i class="fa-solid ${icono}"></i> ${t}</button>`;
    const bpest = (k, icono, t) => `<button type="button" data-acc="pestana-abajo" data-k="${k}" class="vz-pest"><i class="fa-solid ${icono}"></i> ${t}</button>`;
    return `
    <div class="card p-2 mb-2 vz-lateral" id="vz-barra-card">
        <div class="flex flex-wrap items-center gap-2" id="vz-barra"></div>
    </div>
    <div id="vz-cuerpo">
        <div id="vz-zona" class="relative flex gap-2 overflow-hidden" style="height: calc(100vh - 170px); min-height: 420px;">
            <div class="vz-dock vz-izq vz-lateral" data-lado="izq">
                <div class="vz-dock-card card p-2 flex flex-col relative">
                    <div class="flex items-center gap-1 mb-2 vz-pests">
                        ${pest('izq', 'arbol', 'fa-sitemap', 'Árbol')}${pest('izq', 'nube', 'fa-cloud', 'Modelos del proyecto')}
                        <span class="flex-1"></span>${pin('izq')}
                    </div>
                    <div class="vz-tab flex-1 min-h-0 flex flex-col" data-lado="izq" data-k="arbol">
                        <div class="flex gap-1 mb-2">
                            <input id="vz-buscar" type="search" class="inp text-xs flex-1" placeholder="Buscar elemento (id, familia, tipo)…">
                            <button type="button" data-acc="abrir" class="text-xs px-2 py-1 border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap" title="Abrir un .glb de tu equipo solo en este navegador (no se sube ni se comparte)"><i class="fa-solid fa-file-import"></i> Archivo local</button>
                        </div>
                        <div id="vz-arbol" class="text-xs overflow-auto flex-1 min-h-0 select-none"></div>
                    </div>
                    <div class="vz-tab flex-1 min-h-0 overflow-auto" data-lado="izq" data-k="nube"><div id="vz-nube"></div></div>
                    <div class="vz-ancho" data-lado="izq" title="Arrastra para cambiar el ancho"></div>
                </div>
                <div class="vz-asa" data-acc="asa" data-lado="izq" title="Árbol y modelos (pasa el mouse para abrir)"><span><i class="fa-solid fa-sitemap"></i></span></div>
            </div>
            <div id="vz-centro" class="flex flex-col flex-1 min-w-0 h-full">
                <div id="vz-lienzo" class="card relative overflow-hidden flex-1 min-h-0" style="padding: 0;">
                    <div id="vz-vacio" class="absolute inset-0 flex flex-col items-center justify-center text-center p-6 pointer-events-none">
                        <i class="fa-solid fa-cube text-4xl text-slate-300 mb-3"></i>
                        <p class="text-sm font-semibold">Abre los modelos del proyecto</p>
                        <button type="button" data-acc="nube" class="pointer-events-auto mt-2 text-xs px-3 py-1.5 rounded text-white" style="background: var(--struct);"><i class="fa-solid fa-cloud"></i> Modelos del proyecto</button>
                        <p class="text-xs text-slate-500 mt-3">o arrastra aquí archivos .glb de tu equipo: esos se abren solo en tu navegador, no se suben.</p>
                    </div>
                    <div id="vz-soltar" class="absolute inset-0 hidden items-center justify-center text-sm font-semibold pointer-events-none" style="background: var(--accent-ring); border: 2px dashed var(--accent);">Suelta los archivos .glb</div>
 <div id="vz-corte" class="vz-lateral absolute left-1/2 -translate-x-1/2 flex flex-col items-center gap-1" style="bottom: 1.6rem; z-index: 5; max-width: calc(100% - 1rem);"></div>
                    <div id="vz-perdido" class="absolute inset-0 hidden flex-col items-center justify-center text-center gap-2 p-6" style="z-index: 6; background: var(--struct); color: var(--on-struct);">
                        <i class="fa-solid fa-triangle-exclamation text-2xl"></i>
                        <p class="text-sm max-w-md" data-k="msg"></p>
                        <button type="button" data-k="recargar" onclick="location.reload()" class="hidden text-xs px-3 py-1.5 rounded border" style="border-color: var(--on-struct);"><i class="fa-solid fa-rotate-right"></i> Recargar página</button>
                    </div>
                    <div id="vz-cargando" class="absolute top-2 left-1/2 -translate-x-1/2 hidden text-xs px-3 py-1.5 rounded shadow" style="background: var(--struct); color: var(--on-struct);"></div>
                    <div class="absolute bottom-2 left-8 right-8 text-[10px] text-slate-400 pointer-events-none" id="vz-ayuda">Izq.: girar en el punto · Der./rueda presionada: desplazar · Rueda: acercar · Doble clic: encuadrar · Alt+clic: ir al punto · W A S D Q E (+Shift): moverse · Ctrl+F encajar · 0-9 vistas · Ctrl+H ocultar · X corte · Tab paneles</div>
                </div>
                <div id="vz-divisor" class="vz-lateral" title="Arrastra para cambiar el alto de la tabla"></div>
                <div id="vz-abajo" class="card flex flex-col vz-lateral" style="padding: 0;">
                    <div class="flex items-center gap-1 px-2 pt-1 vz-pests">
                        ${bpest('detalle', 'fa-table-list', 'Detalle')}${bpest('resumen', 'fa-table', 'Resumen')}${bpest('cons', 'fa-link', 'Consistencia')}${bpest('choques', 'fa-burst', 'Choques')}${bpest('datos', 'fa-circle-info', 'Datos de los modelos')}
                        <span class="flex-1"></span>
                        <button type="button" data-acc="plegar-abajo" class="text-slate-400 hover:text-slate-700 px-1" id="vz-plegar-abajo"></button>
                    </div>
                    <div id="vz-abajo-cuerpo" class="flex-1 min-h-0 overflow-auto p-2 text-xs">
                        <div class="vz-btab" data-k="aud"><div id="vz-aud-tabla"></div></div>
                        <div class="vz-btab" data-k="cons"><div id="vz-cons"></div></div>
                        <div class="vz-btab" data-k="choques"><div id="vz-cl-resultados"></div></div>
                        <div class="vz-btab" data-k="datos"><div id="vz-meta"></div></div>
                    </div>
                </div>
            </div>
            <div class="vz-dock vz-der vz-lateral" data-lado="der">
                <div class="vz-asa" data-acc="asa" data-lado="der" title="Propiedades, auditoría y choques (pasa el mouse para abrir)"><span><i class="fa-solid fa-list-ul"></i></span></div>
                <div class="vz-dock-card card p-2 flex flex-col relative">
                    <div class="flex items-center gap-1 mb-2 vz-pests">
                        ${pest('der', 'prop', 'fa-list-ul', 'Propiedades')}${pest('der', 'aud', 'fa-palette', 'Auditoría')}${pest('der', 'clash', 'fa-burst', 'Choques')}
                        <span class="flex-1"></span>${pin('der')}
                    </div>
                    <div class="vz-tab flex-1 min-h-0 flex flex-col" data-lado="der" data-k="prop"><div id="vz-panel" class="overflow-auto flex-1 min-h-0"></div></div>
                    <div class="vz-tab flex-1 min-h-0 overflow-auto" data-lado="der" data-k="aud"><div id="vz-aud"></div></div>
                    <div class="vz-tab flex-1 min-h-0 overflow-auto" data-lado="der" data-k="clash"><div id="vz-clash"></div></div>
                    <div class="vz-ancho" data-lado="der" title="Arrastra para cambiar el ancho"></div>
                </div>
            </div>
        </div>
    </div>
    <input type="file" id="vz-archivo" accept=".glb" multiple class="hidden">
    <input type="file" id="vz-subir" accept=".glb" multiple class="hidden">`;
}

// ---------------------------------------------------------------------
// Distribución en una sola pantalla (2026-12-10): pestañas en los paneles
// laterales, panel inferior con divisor arrastrable y pantalla completa.
// Se recuerda en este navegador: pestañas, anchos y alto del panel inferior.
// El panel inferior empieza plegado en pantallas bajas (< 800 px).
// ---------------------------------------------------------------------
const UI_LS = 'visor_ui_v1';
function uiInicial() {
    let g = {};
    try { g = JSON.parse(localStorage.getItem(UI_LS) || '{}') || {}; } catch (e) { g = {}; }
    return {
        izq: g.izq === 'nube' ? 'nube' : 'arbol',
        der: 'prop',
        abajo: ['detalle', 'resumen', 'cons', 'choques', 'datos'].includes(g.abajo) ? g.abajo : 'datos',
        alto: Number(g.alto) >= 0.15 && Number(g.alto) <= 0.8 ? Number(g.alto) : 0.35,
        anchoIzq: Number(g.anchoIzq) >= 240 ? Number(g.anchoIzq) : 320,
        anchoDer: Number(g.anchoDer) >= 240 ? Number(g.anchoDer) : 360,
        plegado: window.innerHeight < 800
    };
}
let ui = uiInicial();
function guardarUi() {
    try { localStorage.setItem(UI_LS, JSON.stringify({ izq: ui.izq, abajo: ui.abajo, alto: ui.alto, anchoIzq: ui.anchoIzq, anchoDer: ui.anchoDer })); } catch (e) { /* sin almacenamiento */ }
}

function aplicarPestanas() {
    if (!raiz) return;
    raiz.querySelectorAll('.vz-tab').forEach(t => t.classList.toggle('hidden', t.dataset.k !== ui[t.dataset.lado]));
    raiz.querySelectorAll('[data-acc="pestana"]').forEach(b => b.classList.toggle('vz-pest-on', b.dataset.k === ui[b.dataset.lado]));
    raiz.querySelectorAll('[data-acc="pestana-abajo"]').forEach(b => b.classList.toggle('vz-pest-on', !ui.plegado && b.dataset.k === ui.abajo));
    const bt = ui.abajo === 'detalle' || ui.abajo === 'resumen' ? 'aud' : ui.abajo;
    raiz.querySelectorAll('.vz-btab').forEach(t => t.classList.toggle('hidden', t.dataset.k !== bt));
    raiz.querySelector('.vz-izq .vz-dock-card').style.width = `${ui.anchoIzq}px`;
    raiz.querySelector('.vz-der .vz-dock-card').style.width = `${ui.anchoDer}px`;
    const abajo = raiz.querySelector('#vz-abajo');
    abajo.style.height = ui.plegado ? 'auto' : `${Math.round(ui.alto * 100)}%`;
    raiz.querySelector('#vz-abajo-cuerpo').classList.toggle('hidden', ui.plegado);
    raiz.querySelector('#vz-divisor').classList.toggle('vz-oculto', ui.plegado);
    const bp = raiz.querySelector('#vz-plegar-abajo');
    bp.innerHTML = `<i class="fa-solid ${ui.plegado ? 'fa-chevron-up' : 'fa-chevron-down'}"></i>`;
    bp.title = ui.plegado ? 'Mostrar la tabla' : 'Plegar la tabla';
    medirAbajo();
}
/** Alto útil del panel inferior (para que la tabla tenga su propio scroll con encabezado fijo). */
function medirAbajo() {
    const c = raiz?.querySelector('#vz-abajo-cuerpo');
    if (c && !ui.plegado) c.style.setProperty('--vz-alto', `${c.clientHeight}px`);
}

function mostrarPestana(lado, k, { fijar = false, abrir = false } = {}) {
    if (!raiz) return;
    ui[lado] = k;
    if (lado === 'izq') guardarUi();
    if (lado === 'der' && k === 'aud' && !d.aud.abierta) { d.aud.abierta = true; if (d.aud.plantillas === null) cargarPlantillas(); dibujarAuditoria(); dibujarBarra(); }
    if (lado === 'der' && k === 'clash' && !d.clash.abierta) { d.clash.abierta = true; dibujarClash(); dibujarBarra(); }
    if (lado === 'izq' && k === 'nube' && d.nube.lista == null && !d.nube.cargando) cargarNube();
    const dock = raiz.querySelector(`.vz-${lado}`);
    if (fijar && dock && !dock.classList.contains('fijo')) {
        try { localStorage.setItem(`visor_fijar_${lado}`, '1'); } catch (e) { /* sin almacenamiento */ }
        aplicarDocks();
    } else if (abrir && dock && !dock.classList.contains('fijo')) dock.classList.add('abierto');
    aplicarPestanas();
}
function mostrarAbajo(k) {
    if (!raiz) return;
    ui.abajo = k; ui.plegado = false;
    if (k === 'detalle' || k === 'resumen') { d.aud.tabla = k; dibujarAudTabla(); }
    if (k === 'cons') dibujarConsistencia();
    guardarUi();
    aplicarPestanas();
}

/** Alto del visor = lo que queda de la ventana (una sola pantalla, sin scroll de página). */
function ajustarAlto() {
    const zona = raiz?.querySelector('#vz-zona');
    if (!zona) return;
    const r = zona.getBoundingClientRect();
    const top = document.fullscreenElement === raiz ? r.top : r.top + window.scrollY;
    const h = Math.max(420, Math.floor(window.innerHeight - top - (document.fullscreenElement === raiz ? 10 : 20)));
    if (zona.style.height !== `${h}px`) zona.style.height = `${h}px`;
    medirAbajo();
}

function alternarPantallaCompleta() {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else raiz?.requestFullscreen?.().catch(() => toast('El navegador no permitió la pantalla completa'));
}

/** Divisor del panel inferior y bordes de los paneles laterales: arrastrar para cambiar tamaño. */
function conectarTamanos() {
    const div = raiz.querySelector('#vz-divisor');
    div.addEventListener('pointerdown', e => {
        e.preventDefault();
        div.setPointerCapture(e.pointerId);
        const centro = raiz.querySelector('#vz-centro').getBoundingClientRect();
        const mover = (ev) => {
            ui.alto = Math.min(0.8, Math.max(0.15, (centro.bottom - ev.clientY) / centro.height));
            raiz.querySelector('#vz-abajo').style.height = `${Math.round(ui.alto * 100)}%`;
            medirAbajo();
        };
        const fin = () => { div.removeEventListener('pointermove', mover); div.removeEventListener('pointerup', fin); guardarUi(); ajustarTamano(); };
        div.addEventListener('pointermove', mover);
        div.addEventListener('pointerup', fin);
    });
    raiz.querySelectorAll('.vz-ancho').forEach(h => {
        h.addEventListener('pointerdown', e => {
            e.preventDefault(); e.stopPropagation();
            h.setPointerCapture(e.pointerId);
            const lado = h.dataset.lado;
            const card = h.closest('.vz-dock-card');
            const dock = h.closest('.vz-dock');
            dock.classList.add('vz-redim');
            const r = card.getBoundingClientRect();
            const max = Math.max(300, Math.round(window.innerWidth * 0.6));
            const mover = (ev) => {
                const w = Math.round(Math.min(max, Math.max(240, lado === 'izq' ? ev.clientX - r.left : r.right - ev.clientX)));
                card.style.width = `${w}px`;
                ui[lado === 'izq' ? 'anchoIzq' : 'anchoDer'] = w;
            };
            const fin = () => { h.removeEventListener('pointermove', mover); h.removeEventListener('pointerup', fin); dock.classList.remove('vz-redim'); guardarUi(); ajustarTamano(); };
            h.addEventListener('pointermove', mover);
            h.addEventListener('pointerup', fin);
        });
    });
}

// Paneles laterales: ocultos por defecto, se abren al pasar el mouse por su
// pestaña y se cierran al salir; la chincheta los fija (se recuerda en este navegador).
function leerFijo(lado) { try { return localStorage.getItem(`visor_fijar_${lado}`) === '1'; } catch (e) { return false; } }
function aplicarDocks() {
    raiz.querySelectorAll('.vz-dock').forEach(dock => {
        const lado = dock.dataset.lado;
        const fijo = leerFijo(lado);
        dock.classList.toggle('fijo', fijo);
        if (fijo) dock.classList.remove('abierto');
        const b = dock.querySelector('.vz-pin');
        b.classList.toggle('vz-pin-on', fijo);
        b.title = fijo ? 'Soltar panel (se oculta solo)' : 'Fijar panel (no se oculta)';
    });
    ajustarTamano();
}
function conectarDocks() {
    raiz.querySelectorAll('.vz-dock').forEach(dock => {
        let t = null;
        const cerrar = () => {
            if (dock.classList.contains('fijo') || dock.classList.contains('vz-redim') || dock.matches(':hover')) return;
            const act = document.activeElement;
            if (act && dock.contains(act) && act.tagName === 'INPUT' && act.type !== 'checkbox') return;
            dock.classList.remove('abierto');
        };
        dock.addEventListener('mouseenter', () => { clearTimeout(t); if (!dock.classList.contains('fijo')) dock.classList.add('abierto'); });
        dock.addEventListener('mouseleave', () => { clearTimeout(t); t = setTimeout(cerrar, 350); });
        dock.addEventListener('focusout', () => { clearTimeout(t); t = setTimeout(cerrar, 350); });
    });
    aplicarDocks();
}

function dibujarBarra() {
    const el = raiz?.querySelector('#vz-barra');
    if (!el) return;
    const niveles = nivelesGlobales();
    const hay = d.modelos.length > 0;
    const dis = hay ? '' : 'disabled';
    const btn = (acc, icono, texto, titulo, extra = '') =>
        `<button type="button" data-acc="${acc}" ${dis} ${extra} title="${titulo}" class="text-xs px-2.5 py-1.5 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"><i class="fa-solid ${icono}"></i> ${texto}</button>`;
    el.innerHTML = `
        <span class="text-sm font-semibold mr-1"><i class="fa-solid fa-cube"></i> Visor 3D</span>
        <button type="button" data-acc="nube" title="Modelos guardados del proyecto: abrir, subir o reemplazar" class="text-xs px-2.5 py-1.5 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid fa-cloud"></i> Modelos del proyecto</button>
        <span class="w-px h-5 bg-slate-200 mx-1"></span>
        <label class="text-xs flex items-center gap-1">Nivel
            <select id="vz-filtro-nivel" class="inp text-xs" style="width:auto" ${dis}>
                <option value="">Todos los niveles</option>
                ${niveles.map(n => `<option value="${escapeHtml(n)}" ${n === d.filtroNivel ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}
            </select>
        </label>
        <span class="w-px h-5 bg-slate-200 mx-1"></span>
        ${btn('encajar', 'fa-expand', 'Encajar todo', 'Ver todo lo visible')}
        ${btn('encajar-sel', 'fa-crosshairs', 'Encajar selección', 'Acercar a lo seleccionado', d.sel.length ? '' : 'disabled')}
        ${btn('vista-3', 'fa-cube', '3D', 'Vista isométrica (tecla 3)')}
        ${btn('vista-5', 'fa-arrow-down', 'Planta', 'Vista desde arriba (tecla 5)')}
        ${btn('vista-2', 'fa-square', 'Frontal', 'Vista frontal (tecla 2)')}
        ${btn('vista-6', 'fa-square-caret-right', 'Lateral', 'Vista lateral derecha (tecla 6)')}
        ${btn('inicio', 'fa-house', 'Inicio', 'Volver a la vista inicial (Ctrl+Inicio)')}
        <span class="w-px h-5 bg-slate-200 mx-1"></span>
        ${btn('aislar', 'fa-eye-low-vision', 'Aislar', 'Ver solo lo seleccionado', d.sel.length ? '' : 'disabled')}
        ${btn('ocultar-sel', 'fa-eye-slash', 'Ocultar', 'Ocultar lo seleccionado (Ctrl+H)', d.sel.length ? '' : 'disabled')}
        ${btn('mostrar-todo', 'fa-eye', 'Mostrar todo', 'Mostrar todos los elementos y quitar el filtro de nivel')}
        <span class="w-px h-5 bg-slate-200 mx-1"></span>
        ${btn('auditoria', 'fa-palette', 'Auditoría', 'Colorear por parámetro, tabla con metrados y CSV', d.aud.abierta ? 'style="background: var(--struct); color: var(--on-struct);"' : '')}
        ${btn('choques', 'fa-burst', 'Choques', 'Detección de interferencias por geometría', d.clash.abierta ? 'style="background: var(--struct); color: var(--on-struct);"' : '')}
        <span class="flex-1"></span>
        <label class="text-xs flex items-center gap-1" title="Cuadros por segundo máximos al navegar. Menos cuadros = menos trabajo para la tarjeta de video (más estable con modelos pesados o mucha transparencia)">
            <i class="fa-solid fa-gauge-high"></i>
            <select id="vz-fps-max" class="inp text-xs" style="width:auto">
                ${FPS_OPCIONES.map(([val, t]) => `<option value="${val}" ${val === leerFpsMax() ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
        </label>
        <button type="button" data-acc="pantalla" title="${document.fullscreenElement ? 'Salir de pantalla completa (Esc)' : 'Pantalla completa: solo el visor'}" class="text-xs px-2.5 py-1.5 border border-slate-300 rounded hover:bg-slate-50"><i class="fa-solid ${document.fullscreenElement ? 'fa-compress' : 'fa-expand'}"></i> ${document.fullscreenElement ? 'Salir' : 'Pantalla completa'}</button>`;
    el.querySelectorAll('button[disabled]').forEach(b => b.disabled = true);
    dibujarCorte();
    requestAnimationFrame(ajustarAlto);   // la barra puede ocupar una o dos filas
}

// ---------------------------------------------------------------------
// Motor three.js
// ---------------------------------------------------------------------
function iniciarMotor() {
    const lienzo = raiz.querySelector('#vz-lienzo');
    const renderer = new T.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.localClippingEnabled = true;   // cortes de sección (planos por material)
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.touchAction = 'none';
    renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());
    // Tarjeta de video perdida (reinicio del controlador, falta de memoria de video...):
    // three detiene el dibujo y, al volver el contexto, sube de nuevo geometrías y texturas.
    renderer.domElement.addEventListener('webglcontextlost', e => { e.preventDefault(); contextoPerdido(); });
    renderer.domElement.addEventListener('webglcontextrestored', () => contextoRecuperado());
    lienzo.prepend(renderer.domElement);

    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(45, 1, 0.05, 5000);
    camera.position.set(30, 25, 30);

    scene.add(new T.HemisphereLight(0xffffff, 0x8a8f99, 1.6));
    const sol = new T.DirectionalLight(0xffffff, 1.8);
    sol.position.set(0.6, 1, 0.45);
    scene.add(sol);
    const relleno = new T.DirectionalLight(0xffffff, 0.5);
    relleno.position.set(-0.5, 0.3, -0.8);
    scene.add(relleno);

    const modelos = new T.Group();
    modelos.name = 'modelos';
    scene.add(modelos);

    // Navegación tipo Revizto
    const CC = libs.CameraControls;
    const controls = new CC(camera, renderer.domElement);
    controls.mouseButtons.left = CC.ACTION.ROTATE;
    controls.mouseButtons.right = CC.ACTION.TRUCK;
    controls.mouseButtons.middle = CC.ACTION.TRUCK;
    controls.mouseButtons.wheel = CC.ACTION.DOLLY;
    controls.touches.one = CC.ACTION.TOUCH_ROTATE;
    controls.touches.two = CC.ACTION.TOUCH_DOLLY_TRUCK;
    controls.dollyToCursor = true;
    controls.infinityDolly = true;     // la rueda atraviesa el punto en vez de frenarse
    controls.minDistance = 0.5;
    controls.smoothTime = 0.35;        // transiciones de Encajar / vistas (~0,5 s)
    controls.draggingSmoothTime = 0.05;
    controls.addEventListener('controlstart', () => {
        if (controls.currentAction === CC.ACTION.ROTATE || controls.currentAction === CC.ACTION.TOUCH_ROTATE) mostrarMarcador(true);
    });
    controls.addEventListener('controlend', () => mostrarMarcador(false));

    // Puntito azafrán del centro de giro (tamaño constante en pantalla)
    const acento = new T.Color(colorTema('--accent', '#F59E0B'));
    const marcador = new T.Mesh(new T.SphereGeometry(1, 16, 12), new T.MeshBasicMaterial({ color: acento, depthTest: false, transparent: true, opacity: 0.95 }));
    marcador.renderOrder = 999;
    marcador.visible = false;
    scene.add(marcador);

    const loader = new libs.GLTFLoader();
    const draco = new libs.DRACOLoader();
    draco.setDecoderPath(DRACO_PATH);
    loader.setDRACOLoader(draco);
    loader.setMeshoptDecoder(libs.MeshoptDecoder);

    const selMat = new T.MeshStandardMaterial({ color: acento, emissive: acento, emissiveIntensity: 0.35, roughness: 0.6, metalness: 0, side: T.DoubleSide });

    const raycaster = new T.Raycaster();
    raycaster.firstHitOnly = true;
    v = { renderer, scene, camera, controls, loader, modelos, selMat, marcador, raycaster, colorSel: acento.clone(),
          dprMax: Math.min(window.devicePixelRatio || 1, 2), dprActual: Math.min(window.devicePixelRatio || 1, 2), ultimoMov: 0, cuadros: [], fps: 0,
          ultimo: performance.now(), sucio: true, raf: 0, teclas: new Set(), radio: 10, info: { calls: 0 },
          fpsMax: leerFpsMax(), proximo: 0, navegando: false, perdido: false };

    iniciarCorte();
    v.ro = new ResizeObserver(() => ajustarTamano());
    v.ro.observe(lienzo);
    // Cambio de tema claro/oscuro
    v.mo = new MutationObserver(() => { aplicarFondo(); pedirRender(); });
    v.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    aplicarFondo();
    ajustarTamano();
    const bucle = () => {
        if (!v) return;
        v.raf = requestAnimationFrame(bucle);
        if (v.perdido) return;
        const ahora = performance.now();
        // Límite de cuadros: se salta este cuadro de pantalla (el tiempo se acumula en dt)
        if (v.fpsMax) {
            if (ahora < v.proximo - 1) return;
            v.proximo += 1000 / v.fpsMax;
            if (v.proximo < ahora) v.proximo = ahora + 1000 / v.fpsMax;
        }
        const dt = Math.min((ahora - v.ultimo) / 1000, 0.1);
        v.ultimo = ahora;
        moverConTeclado(dt);
        const movio = v.controls.update(dt);
        // Mientras se navega: resolución ×1 y sin transparentes; 200 ms después de parar vuelve todo
        if (movio) {
            v.ultimoMov = ahora;
            if (v.dprActual !== 1 && v.dprMax > 1) { v.dprActual = 1; v.renderer.setPixelRatio(1); }
            if (!v.navegando) { v.navegando = true; verFantasmas(false); }
        } else if (v.navegando && ahora - v.ultimoMov > PAUSA_NAVEGAR_MS) {
            v.navegando = false;
            verFantasmas(true);
            if (v.dprActual !== v.dprMax) { v.dprActual = v.dprMax; v.renderer.setPixelRatio(v.dprMax); }
            v.sucio = true;
        }
        if (movio || v.sucio) {
            v.sucio = false;
            if (v.marcador.visible) escalarMarcador();
            if (v.marcaChoque?.visible) escalarPunto(v.marcaChoque);
            escalarAsas();
            v.renderer.render(v.scene, v.camera);
            // cuadros por segundo (solo cuenta mientras hay movimiento)
            v.cuadros.push(ahora);
            while (v.cuadros.length && ahora - v.cuadros[0] > 1000) v.cuadros.shift();
            if (movio && v.cuadros.length > 3) v.fps = Math.round(v.cuadros.length * 1000 / Math.max(ahora - v.cuadros[0], 1));
            const calls = v.renderer.info.render.calls;
            if (calls !== v.info.calls) { v.info.calls = calls; }
            actualizarDibujos();
        }
    };
    bucle();
}

/** Muestra u oculta todos los lotes transparentes (se ocultan mientras se navega). */
function verFantasmas(on) {
    v?.modelos.traverse(o => { if (o.userData?.fantasma) o.visible = on; });
}

function contextoPerdido() {
    if (!v) return;
    v.perdido = true;
    v.perdidas = (v.perdidas || 0) + 1;
    const av = raiz?.querySelector('#vz-perdido');
    if (!av) return;
    av.querySelector('[data-k="msg"]').textContent = 'La tarjeta de video dejó de responder. Reiniciando la vista 3D…';
    av.querySelector('[data-k="recargar"]').classList.add('hidden');
    av.classList.remove('hidden');
    av.classList.add('flex');
    clearTimeout(v.tPerdido);
    v.tPerdido = setTimeout(() => {   // el navegador no devolvió el contexto: ofrecer recargar
        if (!v?.perdido) return;
        av.querySelector('[data-k="msg"]').textContent = 'El navegador no devolvió la tarjeta de video. Recarga la página para volver a abrir el visor (los modelos del proyecto se abren rápido desde el caché).';
        av.querySelector('[data-k="recargar"]').classList.remove('hidden');
    }, 10000);
}

function contextoRecuperado() {
    if (!v) return;
    clearTimeout(v.tPerdido);
    v.perdido = false;
    v.ultimo = performance.now();
    v.proximo = 0;
    const av = raiz?.querySelector('#vz-perdido');
    av?.classList.add('hidden');
    av?.classList.remove('flex');
    ajustarTamano();
    v.sucio = true;
    toast('La vista 3D se recuperó. Si vuelve a pasar, baja el límite a 30 fps o usa "Oculto" en lugar de "Transparente".');
}

function aplicarFondo() {
    if (!v) return;
    v.scene.background = new T.Color(colorTema('--bg-soft', '#F6F3EC'));
}

function ajustarTamano() {
    if (!v || !raiz) return;
    const lienzo = raiz.querySelector('#vz-lienzo');
    const w = lienzo.clientWidth, h = lienzo.clientHeight;
    if (!w || !h) return;
    v.renderer.setSize(w, h, false);
    v.renderer.domElement.style.width = w + 'px';
    v.renderer.domElement.style.height = h + 'px';
    v.camera.aspect = w / h;
    v.camera.updateProjectionMatrix();
    if (v.corte) v.corte.uPx.value = 2 * Math.tan(T.MathUtils.degToRad(v.camera.fov) / 2) / h;
    pedirRender();
}

function pedirRender() {
    if (v) v.sucio = true;
}

function mostrarMarcador(si) {
    if (!v) return;
    v.marcador.visible = si;
    if (si) { v.controls.getTarget(v.marcador.position); escalarMarcador(); }
    pedirRender();
}

function escalarMarcador() {
    v.controls.getTarget(v.marcador.position);
    const dist = v.camera.position.distanceTo(v.marcador.position);
    const r = Math.max(dist * Math.tan(T.MathUtils.degToRad(v.camera.fov) / 2) * 0.012, 0.005);
    v.marcador.scale.setScalar(r);
}

/** Tamaño constante en pantalla para un punto marcado (choque). */
function escalarPunto(obj) {
    const dist = v.camera.position.distanceTo(obj.position);
    obj.scale.setScalar(Math.max(dist * Math.tan(T.MathUtils.degToRad(v.camera.fov) / 2) * 0.016, 0.005));
}

/** W/S adelante-atrás, A/D lados, Q/E bajar-subir, Shift = más rápido (como Revizto). */
function moverConTeclado(dt) {
    if (!v.teclas.size) return;
    const t = v.teclas;
    const vel = Math.max(v.radio * 0.25, 2) * (t.has('shift') ? 4 : 1) * dt;
    const f = (t.has('w') ? 1 : 0) - (t.has('s') ? 1 : 0);
    const x = (t.has('d') ? 1 : 0) - (t.has('a') ? 1 : 0);
    const y = (t.has('e') ? 1 : 0) - (t.has('q') ? 1 : 0);
    if (f) v.controls.forward(f * vel, false);
    if (x) v.controls.truck(x * vel, 0, false);
    if (y) v.controls.elevate(y * vel, false);
}

function actualizarDibujos() {
    const el = raiz?.querySelector('#vz-calls');
    if (el) el.textContent = v.info.calls.toLocaleString('es-PE');
    const f = raiz?.querySelector('#vz-fps');
    if (f) f.textContent = v.fps ? String(v.fps) : '—';
}

function liberarObjeto(obj) {
    const geos = new Set(), mats = new Set();
    obj.traverse(o => {
        if (o.userData?.fantasma) { o.geometry = new T.BufferGeometry(); o.dispose(); return; }   // comparte geometría con su lote
        if (o.isBatchedMesh) { o.disposeBoundsTree?.(); o.dispose(); }
        if (o.geometry) geos.add(o.geometry);
        (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && mats.add(m));
    });
    geos.forEach(g => g.dispose());
    mats.forEach(m => {
        if (m === v?.selMat || m === v?.matFantasma) return;
        Object.values(m).forEach(x => { if (x && x.isTexture) x.dispose(); });
        m.dispose();
    });
    obj.removeFromParent();
}

/**
 * Agrupa las mallas de un modelo por material en BatchedMesh.
 * Mantiene la geometría compartida (una vez por lote) y apunta cada instancia a su elemento.
 * Devuelve el grupo nuevo; la escena original del glTF queda solo como árbol de datos.
 */
function agruparModelo(modelo, escena) {
    const elDeMalla = new Map();
    modelo.elementos.forEach(el => { el.inst = []; el.vis = true; el.obj.traverse(o => { if (o.isMesh) elDeMalla.set(o, el); }); });
    const porMat = new Map();
    escena.traverse(o => {
        if (!o.isMesh || !o.geometry?.attributes?.position) return;
        const mat = Array.isArray(o.material) ? o.material[0] : o.material;
        if (!porMat.has(mat)) porMat.set(mat, []);
        porMat.get(mat).push(o);
    });
    const grupo = new T.Group();
    grupo.name = `modelo-${modelo.id}`;
    porMat.forEach((mallas, mat) => {
        const conUv = !!mat.map;
        if (mat.vertexColors) { mat.vertexColors = false; mat.needsUpdate = true; }
        const convertidas = new Map();   // geometría original -> convertida
        let vtx = 0, idx = 0;
        mallas.forEach(m => {
            if (convertidas.has(m.geometry)) return;
            const g = convertirGeometria(m.geometry, conUv);
            convertidas.set(m.geometry, g);
            vtx += g.attributes.position.count;
            idx += g.index.count;
        });
        const b = new T.BatchedMesh(mallas.length, vtx, idx, mat);
        b.sortObjects = !!mat.transparent;
        b.userData.elems = [];
        const ids = new Map();
        convertidas.forEach((g, orig) => ids.set(orig, b.addGeometry(g)));
        mallas.forEach(m => {
            const id = b.addInstance(ids.get(m.geometry));
            b.setMatrixAt(id, m.matrixWorld);
            const el = elDeMalla.get(m) || null;
            b.userData.elems[id] = el;
            if (el) el.inst.push({ b, id });
        });
        // El color del material pasa a cada instancia y el material queda en blanco:
        // así auditoría, choques y selección pintan con el color exacto, aunque el
        // material tenga un canal en 0 (rojo/azul puros de MEP) o sea muy oscuro.
        const base = (mat.color || new T.Color(1, 1, 1)).clone();
        if (mat.color) { mat.color.setRGB(1, 1, 1); mat.needsUpdate = true; }
        b.userData.colorBase = base;
        b.userData.colorSel = v.colorSel.clone();
        for (let id = 0; id < mallas.length; id++) b.setColorAt(id, base);
        try { b.computeBoundsTree(-1); } catch (e) { console.warn('BVH', e); }
        b.matrixAutoUpdate = false;
        grupo.add(b);
        convertidas.forEach(g => g.dispose());
    });
    // Soltar las mallas originales (ya copiadas a los lotes): dispose() solo libera la
    // tarjeta de video; además se cambia la geometría por una vacía para que la memoria
    // del navegador también se libere. La escena queda solo como árbol de datos.
    const geosOrig = new Set();
    const vacia = new T.BufferGeometry();
    escena.traverse(o => { if (o.isMesh) { geosOrig.add(o.geometry); o.geometry = vacia; } });
    geosOrig.forEach(g => g.dispose());
    return grupo;
}

/**
 * Copia una geometría a un formato común para poder agruparla: posiciones Float32
 * (exactas, para choques y medidas), normales en 8 bits (Int8 normalizado: 4 veces
 * menos memoria, la diferencia de luz no se nota) e índice Uint32.
 */
function convertirGeometria(geo, conUv) {
    const pos = geo.attributes.position, n = pos.count;
    const g = new T.BufferGeometry();
    const P = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { P[i * 3] = pos.getX(i); P[i * 3 + 1] = pos.getY(i); P[i * 3 + 2] = pos.getZ(i); }
    g.setAttribute('position', new T.BufferAttribute(P, 3));
    if (conUv) {
        const uv = geo.attributes.uv, U = new Float32Array(n * 2);
        if (uv) for (let i = 0; i < n; i++) { U[i * 2] = uv.getX(i); U[i * 2 + 1] = uv.getY(i); }
        g.setAttribute('uv', new T.BufferAttribute(U, 2));
    }
    if (geo.index) g.setIndex(new T.BufferAttribute(new Uint32Array(geo.index.array), 1));
    else g.setIndex(new T.BufferAttribute(Uint32Array.from({ length: n }, (_, i) => i), 1));
    let nor = geo.attributes.normal;
    if (!nor) { g.computeVertexNormals(); nor = g.attributes.normal; }
    const N = new Int8Array(n * 3);
    const q = x => Math.max(-127, Math.min(127, Math.round(x * 127)));
    for (let i = 0; i < n; i++) { N[i * 3] = q(nor.getX(i)); N[i * 3 + 1] = q(nor.getY(i)); N[i * 3 + 2] = q(nor.getZ(i)); }
    g.setAttribute('normal', new T.BufferAttribute(N, 3, true));
    return g;
}

// ---------------------------------------------------------------------
// Carga de archivos
// ---------------------------------------------------------------------
async function cargarArchivos(files) {
    const lista = [...files];
    const malos = lista.filter(f => !/\.glb$/i.test(f.name));
    if (malos.length) toast(`Solo se aceptan archivos .glb (ignorado: ${malos.map(f => f.name).join(', ')})`);
    for (const f of lista.filter(f => /\.glb$/i.test(f.name))) {
        if (!v) return;
        if (d.modelos.some(m => m.archivo === f.name && m.bytes === f.size)) { toast(`${f.name} ya está abierto`); continue; }
        await cargarUno(f);
    }
}

async function cargarUno(file) {
    try {
        await cargarBuffer(await file.arrayBuffer(), file.name, file.size);
    } catch (e) {
        console.error(e);
        toast(`No se pudo leer ${file.name}: ${e?.message || e}`);
    }
}

/** Abre un .glb ya leído (archivo local o modelo del proyecto). Devuelve true si se abrió. */
async function cargarBuffer(buf, nombre, peso, extra = {}) {
    const aviso = raiz.querySelector('#vz-cargando');
    aviso.textContent = `Cargando ${nombre} (${mb(peso)})…`;
    aviso.classList.remove('hidden');
    const t0 = performance.now();
    try {
        const tam = tamanosGlb(new DataView(buf, 0, Math.min(20, buf.byteLength)));
        if (tam && tam.json > LIMITE_JSON) throw new Error(mensajeJsonGrande(nombre, tam.json));
        if (tam && tam.total > buf.byteLength) throw new Error(`${nombre} está incompleto (${mb(buf.byteLength)} de ${mb(tam.total)}): vuelve a exportarlo o descargarlo`);
        await esperarCuadro();   // que el aviso se pinte antes del trabajo pesado
        const gltf = await v.loader.parseAsync(buf, '');
        if (!v) return false;
        aviso.textContent = `Organizando ${nombre}…`;
        await esperarCuadro();
        if (!v) return false;
        const ms = performance.now() - t0;
        registrarModelo(gltf, { name: nombre, size: peso }, ms, extra);
        return true;
    } catch (e) {
        console.error(e);
        const msg = String(e?.message || e);
        toast(/JSON|Invalid string length/i.test(msg) && !/formato compacto/.test(msg)
            ? `No se pudo abrir ${nombre}: el bloque de datos (JSON) es demasiado grande o está dañado. Exporta con el formato compacto de WebModelExport.`
            : (msg.startsWith(nombre) ? msg : `No se pudo abrir ${nombre}: ${msg}`));
        return false;
    } finally {
        aviso?.classList.add('hidden');
    }
}

const esperarCuadro = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

/**
 * Formato compacto WME-C1 -> userData.params normal (ver cabecera del archivo).
 * Los textos del diccionario se comparten entre elementos (no se duplican en memoria).
 */
function expandirCompacto(group) {
    const x = group.userData || {};
    const cols = Array.isArray(x.parametros) ? x.parametros : null;
    const vals = Array.isArray(x.valores) ? x.valores : null;
    if (!/^wme-c/i.test(String(x.formato ?? '')) || !cols || !vals) return false;
    const tipos = Array.isArray(x.tipos) ? x.tipos : [];
    const valor = (i) => (Number.isInteger(i) && i >= 0 && i < vals.length ? vals[i] : null);
    const volcar = (dest, p) => {
        if (!Array.isArray(p)) return;
        for (let k = 0; k + 1 < p.length; k += 2) { const nom = cols[p[k]]; if (nom != null) dest[nom] = valor(p[k + 1]); }
    };
    const delTipo = tipos.map(t => { const o = {}; volcar(o, t?.p); return o; });
    group.traverse(o => {
        const u = o.userData;
        if (!u || u.uid == null || u.uid === '') return;
        const params = {};
        const t = Number.isInteger(u.t) ? tipos[u.t] : null;
        if (t) {
            Object.assign(params, delTipo[u.t]);
            if (u.fam == null && t.fam != null) u.fam = t.fam;
            if (u.tipo == null && t.tipo != null) u.tipo = t.tipo;
            if (u.cat == null && t.cat != null) u.cat = t.cat;
            if (u.bic == null && t.bic != null) u.bic = t.bic;
        }
        volcar(params, u.p);
        if (u.params && typeof u.params === 'object') Object.assign(params, u.params);
        u.params = params;
        delete u.p; delete u.t;
    });
    delete x.valores; delete x.tipos;   // ya volcados; libera memoria
    return true;
}

function registrarModelo(gltf, file, ms, extra = {}) {
    const group = gltf.scene;
    const id = d.sigId++;
    expandirCompacto(group);
    const extras = { ...(group.userData || {}) };

    // Desplazamiento común: centro del primer modelo (en coordenadas compartidas)
    group.updateMatrixWorld(true);
    if (!d.offset) {
        const caja = new T.Box3().setFromObject(group);
        d.offset = caja.isEmpty() ? new T.Vector3() : caja.getCenter(new T.Vector3());
        d.offset.set(Math.round(d.offset.x), Math.round(d.offset.y), Math.round(d.offset.z));
    }
    group.position.sub(d.offset);
    v.modelos.add(group);
    group.updateMatrixWorld(true);
    group.traverse(o => { o.matrixAutoUpdate = false; });

    const modelo = { id, nubeId: extra.nubeId ?? null, archivo: file.name, bytes: file.size, ms, extras, group, niveles: new Map(), elementos: [], stats: {} };

    // Elementos = nodos con userData.uid
    const geosUnicas = new Set();
    let mallas = 0, triangulos = 0;
    group.traverse(o => {
        if (o.isMesh) {
            mallas++;
            geosUnicas.add(o.geometry);
            const g = o.geometry;
            triangulos += (g.index ? g.index.count : (g.attributes.position?.count || 0)) / 3;
        }
        const u = o.userData;
        if (u && u.uid != null && u.uid !== '') {
            const nivel = String(u.nivel ?? '').trim() || nombreNodo(o.parent?.parent) || 'Sin nivel';
            const cat = String(u.cat ?? '').trim() || nombreNodo(o.parent) || 'Sin categoría';
            if (u.nivel == null || u.nivel === '') u.nivel = nivel;   // el formato compacto puede omitirlos (salen del árbol)
            if (u.cat == null || u.cat === '') u.cat = cat;
            const el = {
                key: `${id}:${u.uid}`, modelo, obj: o, nivel, cat,
                etiqueta: etiquetaElemento(u),
                buscar: [u.id, u.uid, u.fam, u.tipo, u.cat].map(x => String(x ?? '')).join(' ').toLowerCase(),
                userVis: true, caja: null
            };
            modelo.elementos.push(el);
            d.porObjeto.set(o, el);
            if (!modelo.niveles.has(nivel)) modelo.niveles.set(nivel, new Map());
            const cats = modelo.niveles.get(nivel);
            if (!cats.has(cat)) cats.set(cat, []);
            cats.get(cat).push(el);
        }
    });
    // Cajas por elemento (para encajar y coordenadas)
    modelo.elementos.forEach(el => { el.caja = new T.Box3().setFromObject(el.obj); });

    // Agrupar por material (rendimiento) y sacar la escena original del dibujo
    const lote = agruparModelo(modelo, group);
    v.modelos.remove(group);
    v.modelos.add(lote);
    modelo.group = lote;
    modelo.escena = group;

    const categorias = new Set();
    modelo.niveles.forEach(cats => cats.forEach((_, c) => categorias.add(c)));
    modelo.stats = { elementos: modelo.elementos.length, niveles: modelo.niveles.size, categorias: categorias.size, mallas, unicas: geosUnicas.size, triangulos: Math.round(triangulos) };

    if (!modelo.elementos.length) toast(`${file.name}: no se encontraron elementos con "uid". ¿Es un archivo de WebModelExport?`);

    d.modelos.push(modelo);
    d.abiertos.add(`m${id}`);
    if (d.modelos.length === 1) {            // primer modelo: se recoge el panel de modelos (si no está fijo)
        const dock = raiz.querySelector('.vz-izq');
        if (dock && !dock.classList.contains('fijo') && !dock.matches(':hover')) dock.classList.remove('abierto');
        if (ui.izq === 'nube') mostrarPestana('izq', 'arbol');
    }
    aplicarAuditoria();   // colorea también el modelo nuevo si hay auditoría activa (y aplica visibilidad)
    corteTrasCambioModelos();
    raiz.querySelector('#vz-vacio')?.classList.add('hidden');
    v.radio = Math.max(cajaVisible().getSize(new T.Vector3()).length() / 2, 1);
    if (d.modelos.length === 1) vistaPredefinida(3, { guardarInicio: true, sinTransicion: true }); else pedirRender();
    dibujarBarra();
    dibujarArbol();
    dibujarPanel();
    dibujarMeta();
    dibujarAuditoria();
    dibujarClash();
    dibujarNube();
}

const puedeAuditarModelos = () => !state.isVisitante && !!(state.isAdmin || state.isCoordinador || state.isSupervisor);

/** "Llevar a auditoría": arma la tabla elemento × parámetro con lo que ya está en memoria y abre Auditoría de modelos. */
function llevarAAuditoria(id) {
    const m = d.modelos.find(x => x.id === id);
    if (!m || !puedeAuditarModelos()) return;
    const elementos = m.elementos.map(el => {
        const u = el.obj.userData || {};
        return { id: u.id, modelo: u.modelo ?? '', cat: u.cat ?? el.cat, fam: u.fam ?? '', tipo: u.tipo ?? '', bic: u.bic ?? '', params: u.params || {} };
    });
    const parametros = Array.isArray(m.extras.parametros) ? m.extras.parametros : [...new Set(elementos.flatMap(e => Object.keys(e.params)))];
    if (!confirm(`Llevar ${m.archivo} a Auditoría de modelos?\nSe cierra el Visor 3D (los modelos quedan en este equipo si vienen de Modelos del proyecto).`)) return;
    auditarDesdeVisor({ extras: { ...m.extras }, parametros, elementos }, m.archivo);
}

function quitarModelo(id) {
    const m = d.modelos.find(x => x.id === id);
    if (!m) return;
    if (d.sel.some(el => el.modelo === m)) deseleccionar();
    if (d.clashVista?.els.some(el => el.modelo === m)) limpiarVistaChoque();
    if (d.clash.resultados.some(r => r.a.modelo === m || r.b.modelo === m)) { d.clash.resultados = []; d.clash.resumen = null; d.clash.sel = -1; }
    d.clash.A.modelos.delete(id); d.clash.B.modelos.delete(id);
    m.elementos.forEach(el => d.porObjeto.delete(el.obj));
    liberarObjeto(m.group);
    m.escena = null;
    d.modelos = d.modelos.filter(x => x !== m);
    d.aud.modelos.delete(id);
    if (!d.modelos.length) {
        d.offset = null;
        d.filtroNivel = '';
        d.vistaInicio = null;
        raiz.querySelector('#vz-vacio')?.classList.remove('hidden');
    } else if (d.filtroNivel && !nivelesGlobales().includes(d.filtroNivel)) {
        d.filtroNivel = '';
        aplicarVisibilidad();
    }
    aplicarAuditoria();
    corteTrasCambioModelos();
    dibujarBarra(); dibujarArbol(); dibujarPanel(); dibujarMeta(); dibujarAuditoria(); dibujarClash(); dibujarNube();
}

function nombreNodo(o) {
    if (!o) return '';
    return String(o.userData?.name || o.name || '').trim();
}

function etiquetaElemento(u) {
    const fam = u.fam ?? '', tipo = u.tipo ?? '';
    const base = fam && tipo ? `${fam} : ${tipo}` : (fam || tipo || u.cat || 'Elemento');
    return `${base} [${u.id ?? '?'}]`;
}

function nivelesGlobales() {
    const s = new Set();
    d.modelos.forEach(m => m.niveles.forEach((_, n) => s.add(n)));
    return [...s].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
}

// ---------------------------------------------------------------------
// Visibilidad
// ---------------------------------------------------------------------
function pasaFiltro(el) { return !d.filtroNivel || el.nivel === d.filtroNivel; }

/**
 * Visible = casilla del árbol + filtro de nivel + auditoría (el resto oculto o
 * transparente sale del lote opaco; si es transparente pasa a su lote fantasma).
 */
function aplicarVisibilidad() {
    const cv = d.clashVista;   // viendo un choque: solo A y B con color, el resto transparente u oculto
    const restoFuera = cv ? true : audActiva() && d.aud.resto !== 'normal';
    const conFantasma = cv ? cv.modo === 'transparente' : audActiva() && d.aud.resto === 'transparente';
    d.modelos.forEach(m => m.elementos.forEach(el => {
        const base = el.clashHex ? true : el.userVis && pasaFiltro(el);
        const esResto = cv ? !el.clashHex : restoFuera && el.audResto;
        const vis = base && !esResto;
        if (vis !== el.vis) {
            el.vis = vis;
            el.inst.forEach(({ b, id }) => b.setVisibleAt(id, vis));
        }
        const fv = base && esResto && conFantasma;
        if (fv !== !!el.fantVis) {
            el.fantVis = fv;
            el.inst.forEach(({ b, id }) => fantasma(b).setVisibleAt(id, fv));
        }
    }));
    if (d.sel.some(el => !el.vis)) fijarSeleccion(d.sel.filter(el => el.vis));
    if (d.aud.abierta) dibujarAudTabla();
    pedirRender();
}

/** Elementos debajo de un nodo del árbol: m<id>, m<id>|<nivel>, m<id>|<nivel>|<cat> */
function elementosDe(clave) {
    const [mPart, nivel, cat] = clave.split('|');
    const m = d.modelos.find(x => `m${x.id}` === mPart);
    if (!m) return [];
    if (nivel == null) return m.elementos;
    const cats = m.niveles.get(nivel);
    if (!cats) return [];
    if (cat == null) return [...cats.values()].flat();
    return cats.get(cat) || [];
}

function estadoCasilla(els) {
    let vis = 0;
    els.forEach(e => { if (e.userVis) vis++; });
    return vis === 0 ? 'no' : vis === els.length ? 'si' : 'parcial';
}

// ---------------------------------------------------------------------
// Árbol
// ---------------------------------------------------------------------
function dibujarArbolBase() {
    const cont = raiz?.querySelector('#vz-arbol');
    if (!cont) return;
    const sc = cont.scrollTop;
    if (!d.modelos.length) {
        cont.innerHTML = '<p class="text-slate-400 p-2">Sin modelos abiertos.</p>';
        return;
    }
    if (d.busqueda.trim()) { cont.innerHTML = htmlBusqueda(); cont.scrollTop = 0; return SCROLL_ARRIBA; }

    const fila = (nivelSangria, clave, texto, n, opc = {}) => {
        const abierto = d.abiertos.has(clave);
        const caret = opc.hoja ? '<span class="inline-block w-3"></span>'
            : `<i class="fa-solid ${abierto ? 'fa-caret-down' : 'fa-caret-right'} w-3 text-slate-400" data-acc="toggle" data-k="${escapeHtml(clave)}"></i>`;
        return `<div class="vz-fila flex items-center gap-1 py-0.5 pr-1 rounded hover:bg-slate-100 group" style="padding-left:${nivelSangria * 12}px" data-k="${escapeHtml(clave)}">
            ${caret}
            <input type="checkbox" class="vz-chk" data-k="${escapeHtml(clave)}" data-estado="${opc.estado}" ${opc.estado === 'si' ? 'checked' : ''}>
            <span class="flex-1 truncate ${opc.claseTexto || ''}" ${opc.hoja ? '' : `data-acc="toggle" data-k="${escapeHtml(clave)}"`} title="${escapeHtml(opc.titulo || texto)}">${escapeHtml(texto)}</span>
            ${n != null ? `<span class="text-slate-400 tabular-nums">${n.toLocaleString('es-PE')}</span>` : ''}
            ${opc.extra || ''}
        </div>`;
    };

    let html = '';
    d.modelos.forEach(m => {
        const km = `m${m.id}`;
        html += fila(0, km, m.archivo, m.elementos.length, {
            estado: estadoCasilla(m.elementos), claseTexto: 'font-semibold',
            extra: `<button type="button" class="text-slate-400 hover:text-sky-700 opacity-0 group-hover:opacity-100" title="Ver solo este modelo" data-acc="aislar-k" data-k="${km}"><i class="fa-solid fa-eye-low-vision"></i></button>
                    ${puedeAuditarModelos() ? `<button type="button" class="text-slate-400 hover:text-sky-700" title="Llevar a auditoría de modelos (parámetros de gestión y COBie de este .glb)" data-acc="llevar-auditoria" data-id="${m.id}"><i class="fa-solid fa-clipboard-check"></i></button>` : ''}
                    <button type="button" class="text-slate-400 hover:text-red-600" title="Quitar modelo" data-acc="quitar" data-id="${m.id}"><i class="fa-solid fa-xmark"></i></button>`
        });
        if (!d.abiertos.has(km)) return;
        [...m.niveles.keys()].sort((a, b) => a.localeCompare(b, 'es', { numeric: true })).forEach(nivel => {
            const kn = `${km}|${nivel}`;
            const cats = m.niveles.get(nivel);
            const elsN = [...cats.values()].flat();
            const fuera = d.filtroNivel && nivel !== d.filtroNivel;
            html += fila(1, kn, nivel, elsN.length, {
                estado: estadoCasilla(elsN), claseTexto: fuera ? 'text-slate-400 line-through' : '',
                titulo: fuera ? `${nivel} (oculto por el filtro de nivel)` : nivel,
                extra: `<button type="button" class="text-slate-400 hover:text-sky-700 opacity-0 group-hover:opacity-100" title="Ver solo este nivel" data-acc="aislar-k" data-k="${escapeHtml(kn)}"><i class="fa-solid fa-eye-low-vision"></i></button>`
            });
            if (!d.abiertos.has(kn)) return;
            [...cats.keys()].sort((a, b) => a.localeCompare(b, 'es')).forEach(cat => {
                const kc = `${kn}|${cat}`;
                const els = cats.get(cat);
                html += fila(2, kc, cat, els.length, {
                    estado: estadoCasilla(els),
                    extra: `<button type="button" class="text-slate-400 hover:text-sky-700 opacity-0 group-hover:opacity-100" title="Ver solo esta categoría" data-acc="aislar-k" data-k="${escapeHtml(kc)}"><i class="fa-solid fa-eye-low-vision"></i></button>`
                });
                if (!d.abiertos.has(kc)) return;
                const max = d.verMas.get(kc) || MAX_ELEMENTOS_LISTA;
                els.slice(0, max).forEach(el => { html += filaElemento(el, 3); });
                if (els.length > max) {
                    html += `<div style="padding-left:${3 * 12 + 16}px"><button type="button" class="text-sky-700 hover:underline py-0.5" data-acc="ver-mas" data-k="${escapeHtml(kc)}">Ver ${Math.min(MAX_ELEMENTOS_LISTA, els.length - max)} más (de ${els.length - max} restantes)</button></div>`;
                }
            });
        });
    });
    cont.innerHTML = html;
    cont.querySelectorAll('.vz-chk[data-estado="parcial"]').forEach(c => { c.indeterminate = true; });
    cont.scrollTop = sc;
}

function filaElemento(el, sangria) {
    const sel = d.sel.includes(el);
    return `<div class="vz-fila flex items-center gap-1 py-0.5 pr-1 rounded cursor-pointer ${sel ? 'vz-sel' : 'hover:bg-slate-100'}" style="padding-left:${sangria * 12}px" data-el="${escapeHtml(el.key)}">
        <span class="inline-block w-3"></span>
        <input type="checkbox" class="vz-chk-el" data-el="${escapeHtml(el.key)}" ${el.userVis ? 'checked' : ''}>
        <span class="flex-1 truncate ${pasaFiltro(el) ? '' : 'text-slate-400'}" title="${escapeHtml(el.etiqueta)}">${escapeHtml(el.etiqueta)}</span>
    </div>`;
}

function htmlBusqueda() {
    const q = d.busqueda.trim().toLowerCase();
    const res = [];
    for (const m of d.modelos) {
        for (const el of m.elementos) {
            if (el.buscar.includes(q)) { res.push(el); if (res.length > MAX_RESULTADOS_BUSQUEDA) break; }
        }
        if (res.length > MAX_RESULTADOS_BUSQUEDA) break;
    }
    if (!res.length) return '<p class="text-slate-400 p-2">Sin resultados.</p>';
    const extra = res.length > MAX_RESULTADOS_BUSQUEDA ? `<p class="text-slate-400 p-1">Se muestran los primeros ${MAX_RESULTADOS_BUSQUEDA}. Escribe más para afinar.</p>` : '';
    return `<p class="text-slate-500 p-1">${res.length > MAX_RESULTADOS_BUSQUEDA ? `Más de ${MAX_RESULTADOS_BUSQUEDA}` : res.length} resultado(s)</p>`
        + res.slice(0, MAX_RESULTADOS_BUSQUEDA).map(el => filaElemento(el, 0).replace('</span>\n    </div>', `</span><span class="text-slate-400 truncate max-w-[6rem]" title="${escapeHtml(el.modelo.archivo)} · ${escapeHtml(el.nivel)}">${escapeHtml(el.nivel)}</span>\n    </div>`)).join('')
        + extra;
}

function buscarElemento(key) {
    for (const m of d.modelos) {
        if (!key.startsWith(`${m.id}:`)) continue;
        return m.elementos.find(e => e.key === key) || null;
    }
    return null;
}

// ---------------------------------------------------------------------
// Selección
// ---------------------------------------------------------------------
/**
 * Selecciona un elemento. sumar = Ctrl+clic (agrega o quita de la selección).
 */
function seleccionar(el, { encajarSel = false, desdeArbol = false, sumar = false } = {}) {
    let nueva;
    if (!el) nueva = sumar ? d.sel : [];
    else if (sumar) nueva = d.sel.includes(el) ? d.sel.filter(x => x !== el) : [...d.sel, el];
    else nueva = [el];
    fijarSeleccion(nueva);
    if (el && d.sel.includes(el) && !desdeArbol) {
        // abrir su rama en el árbol
        const km = `m${el.modelo.id}`;
        d.abiertos.add(km); d.abiertos.add(`${km}|${el.nivel}`); d.abiertos.add(`${km}|${el.nivel}|${el.cat}`);
        const kc = `${km}|${el.nivel}|${el.cat}`;
        const lista = el.modelo.niveles.get(el.nivel)?.get(el.cat) || [];
        const pos = lista.indexOf(el);
        if (pos >= (d.verMas.get(kc) || MAX_ELEMENTOS_LISTA)) d.verMas.set(kc, pos + 1);
    }
    if (encajarSel && d.sel.length) encajar(d.sel);
    dibujarPanel();
    dibujarArbol();
    dibujarBarra();
    marcarFilasAud();
    if (el && !desdeArbol) {
        const fila = raiz.querySelector(`#vz-arbol [data-el="${CSS.escape(el.key)}"]`);
        fila?.scrollIntoView({ block: 'nearest' });
    }
}

/** Cambia la selección resaltada (azafrán) y devuelve a las demás su color (auditoría o material). */
function fijarSeleccion(lista) {
    const nueva = new Set(lista);
    const antes = d.sel;
    d.sel = [...nueva];
    antes.forEach(el => { if (!nueva.has(el)) pintar(el, false); });
    d.sel.forEach(el => pintar(el, true));
    pedirRender();
}

function deseleccionar(redibujar = true) {
    fijarSeleccion([]);
    if (redibujar) { dibujarPanel(); dibujarArbol(); dibujarBarra(); marcarFilasAud(); }
}



/** Primer elemento visible bajo el cursor: { el, punto } o null. */
/** Primer elemento visible bajo el cursor: { el, punto } o null. */
function golpeEnPantalla(ev) {
    const r = v.renderer.domElement.getBoundingClientRect();
    const p = new T.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    v.raycaster.setFromCamera(p, v.camera);
    // con corte: todos los impactos, para saltar lo cortado y tomar lo que está detrás
    const conCorte = corteEncendido();
    if (conCorte) v.raycaster.firstHitOnly = false;
    let hits;
    try { hits = v.raycaster.intersectObjects(v.modelos.children, true); } finally { v.raycaster.firstHitOnly = true; }
    hits.sort((a, b) => a.distance - b.distance);
    for (const h of hits) {
        const el = h.object.isBatchedMesh ? h.object.userData.elems?.[h.batchId] : null;
        if (!el || !el.vis) continue;
        if (conCorte && !puntoConservado(h.point)) continue;
        return { el, punto: h.point, normal: normalDeGolpe(h) };
    }
    return null;
}

/** Normal (mundo) de la cara tocada, mirando hacia la cámara. */
function normalDeGolpe(h) {
    if (!h.face?.normal) return null;
    const m = new T.Matrix4();
    if (h.object.isBatchedMesh && h.batchId != null) h.object.getMatrixAt(h.batchId, m);
    m.premultiply(h.object.matrixWorld);
    const n = h.face.normal.clone().applyMatrix3(new T.Matrix3().getNormalMatrix(m)).normalize();
    if (n.dot(v.camera.position.clone().sub(h.point)) < 0) n.negate();
    return n;
}

function elegirEnPantalla(ev) { return golpeEnPantalla(ev)?.el || null; }

// ---------------------------------------------------------------------
// Cámara
// ---------------------------------------------------------------------
function cajaVisible(lista, { sinCorte = false } = {}) {
    const caja = new T.Box3();
    (lista || d.modelos.flatMap(m => m.elementos).filter(el => el.vis)).forEach(el => { if (el.caja && !el.caja.isEmpty()) caja.union(el.caja); });
    if (caja.isEmpty()) d.modelos.forEach(m => caja.expandByObject(m.group));
    // con caja de corte, "Encajar todo" encuadra la caja
    if (!lista && !sinCorte && corteEncendido() && d.corte.modo === 'caja') {
        const k = d.corte.caja, cs = new T.Box3();
        const [ux, uy, uz] = ejesCaja(k);
        for (let i = 0; i < 8; i++) {
            cs.expandByPoint(k.c.clone().addScaledVector(ux, i & 1 ? k.h.x : -k.h.x).addScaledVector(uy, i & 2 ? k.h.y : -k.h.y).addScaledVector(uz, i & 4 ? k.h.z : -k.h.z));
        }
        const inter = caja.clone().intersect(cs);
        return inter.isEmpty() ? cs : inter;
    }
    return caja;
}

function encajar(lista, dir = null, { sinTransicion = false } = {}) {
    if (!v) return;
    const caja = cajaVisible(lista);
    if (caja.isEmpty()) return;
    const centro = caja.getCenter(new T.Vector3());
    const radio = Math.max(caja.getSize(new T.Vector3()).length() / 2, 0.5);
    const fov = T.MathUtils.degToRad(v.camera.fov);
    const dist = radio / Math.sin(Math.min(fov, fov * v.camera.aspect) / 2) * 1.05;
    const actual = v.camera.position.clone().sub(v.controls.getTarget(new T.Vector3()));
    const direccion = dir ? dir.clone().normalize() : actual.normalize();
    if (!isFinite(direccion.x) || direccion.lengthSq() === 0) direccion.set(1, 0.8, 1).normalize();
    const pos = centro.clone().addScaledVector(direccion, dist);
    ajustarPlanos(Math.max(dist, v.radio));
    v.controls.setFocalOffset(0, 0, 0, !sinTransicion);
    v.controls.setLookAt(pos.x, pos.y, pos.z, centro.x, centro.y, centro.z, !sinTransicion);
    pedirRender();
}

function ajustarPlanos(escala) {
    v.camera.near = Math.max(escala / 5000, 0.01);
    v.camera.far = escala * 50;
    v.camera.updateProjectionMatrix();
}

/** Teletransporte (Alt+clic): la cámara viaja hasta quedar frente al punto. */
function teletransportar(punto) {
    const pos = v.camera.position.clone();
    const dir = punto.clone().sub(pos);
    const dist = dir.length();
    if (dist < 0.01) return;
    dir.normalize();
    const nueva = punto.clone().addScaledVector(dir, -Math.min(Math.max(v.radio * 0.04, 1.5), dist * 0.8));
    v.controls.setFocalOffset(0, 0, 0, true);
    v.controls.setLookAt(nueva.x, nueva.y, nueva.z, punto.x, punto.y, punto.z, true);
}

/**
 * Vistas como Revizto (Ctrl+0..9): 0 inferior, 1 sup.-frontal-izq., 2 frontal,
 * 3 sup.-frontal-der., 4 izquierda, 5 superior, 6 derecha, 7 sup.-posterior-izq.,
 * 8 posterior, 9 sup.-posterior-der. Encuadran la selección si hay una.
 */
const DIR_VISTAS = {
    0: [0, -1, 0.0001], 1: [-1, 0.8, 1], 2: [0, 0, 1], 3: [1, 0.8, 1], 4: [-1, 0, 0],
    5: [0, 1, 0.0001], 6: [1, 0, 0], 7: [-1, 0.8, -1], 8: [0, 0, -1], 9: [1, 0.8, -1]
};
function vistaPredefinida(n, { guardarInicio = false, sinTransicion = false } = {}) {
    const dir = new T.Vector3(...DIR_VISTAS[n]);
    encajar(d.sel.length && !guardarInicio ? d.sel : null, dir, { sinTransicion });
    if (guardarInicio) {
        v.controls.update(0);
        d.vistaInicio = { pos: v.camera.position.clone(), target: v.controls.getTarget(new T.Vector3()) };
    }
}

function irAInicio() {
    if (!d.vistaInicio) return encajar(null);
    const { pos, target } = d.vistaInicio;
    v.controls.setFocalOffset(0, 0, 0, true);
    v.controls.setLookAt(pos.x, pos.y, pos.z, target.x, target.y, target.z, true);
}

// ---------------------------------------------------------------------
// Panel de propiedades
// ---------------------------------------------------------------------
function dibujarPanelBase() {
    const cont = raiz?.querySelector('#vz-panel');
    if (!cont) return;
    if (d.sel.length > 1) {
        cont.innerHTML = `<div class="flex items-start justify-between gap-2 mb-2">
                <h3 class="text-sm font-semibold">${d.sel.length} elementos seleccionados</h3>
                <button type="button" class="text-slate-400 hover:text-slate-700" title="Quitar selección (Esc)" data-acc="deseleccionar"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <p class="text-[11px] text-slate-500 mb-2">Ctrl+clic suma o quita elementos. Clic en uno para ver sus propiedades.</p>
            ${d.sel.map(e => `<div class="vz-fila flex items-center gap-1 py-0.5 px-1 rounded cursor-pointer hover:bg-slate-100 text-xs" data-el="${escapeHtml(e.key)}"><span class="flex-1 truncate" title="${escapeHtml(e.etiqueta)}">${escapeHtml(e.etiqueta)}</span><span class="text-slate-400">${escapeHtml(e.nivel)}</span></div>`).join('')}`;
        return;
    }
    const el = d.sel[0];
    if (!el) {
        cont.innerHTML = `<p class="text-xs text-slate-400">${d.modelos.length ? 'Haz clic en un elemento del modelo o del árbol para ver sus propiedades.' : 'Abre un modelo para empezar.'}</p>`;
        return;
    }
    const u = el.obj.userData;
    const centro = el.caja && !el.caja.isEmpty() ? el.caja.getCenter(new T.Vector3()).add(d.offset) : null;
    // glTF (Y arriba) -> Revit (Z arriba): Este = X, Norte = -Z, Cota = Y
    const fmt = (n) => n.toLocaleString('es-PE', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    const filaDato = (k, val, copiable = true) => `<tr class="border-b border-slate-100">
        <td class="py-1 pr-2 text-slate-500 align-top w-2/5" style="overflow-wrap:anywhere">${escapeHtml(k)}</td>
        <td class="py-1" style="overflow-wrap:break-word; word-break:break-word">${escapeHtml(val ?? '')}</td>
        <td class="py-1 pl-1 align-top">${copiable && val !== '' && val != null ? `<button type="button" class="text-slate-300 hover:text-sky-700" title="Copiar" data-acc="copiar" data-v="${escapeHtml(val)}"><i class="fa-regular fa-copy"></i></button>` : ''}</td>
    </tr>`;

    const params = u.params && typeof u.params === 'object' ? Object.entries(u.params) : [];
    const q = d.propBusqueda.trim().toLowerCase();
    const coincide = (k, val) => !q || k.toLowerCase().includes(q) || String(val ?? '').toLowerCase().includes(q);
    // Metrados (misma lectura que la Auditoría): solo los que trae el elemento; copiar = valor completo
    const mt = metradosDe(el);
    const filasMet = [['area', 'Área (m²)'], ['longitud', 'Longitud (m)'], ['volumen', 'Volumen (m³)']]
        .filter(([k]) => mt[k] != null)
        .map(([k, nombre]) => ({ nombre, texto: fmtMet(mt[k]), completo: String(Number(mt[k].toPrecision(12))), origen: mt.origen[k] }))
        .filter(f => coincide(f.nombre, f.texto));
    const filaMet = (f) => `<tr class="border-b border-slate-100" title="Origen: ${escapeHtml(f.origen || '')}">
        <td class="py-1 pr-2 text-slate-500 align-top w-2/5">${escapeHtml(f.nombre)}</td>
        <td class="py-1">${escapeHtml(f.texto)}</td>
        <td class="py-1 pl-1 align-top"><button type="button" class="text-slate-300 hover:text-sky-700" title="Copiar valor completo" data-acc="copiar" data-v="${escapeHtml(f.completo)}"><i class="fa-regular fa-copy"></i></button></td>
    </tr>`;
    const filtrados = params.filter(([k, val]) => {
        const vacio = val == null || String(val).trim() === '';
        if (d.ocultarVacios && vacio) return false;
        return coincide(k, val);
    });

    cont.innerHTML = `
        <div class="flex items-start justify-between gap-2 mb-2">
            <h3 class="text-sm font-semibold break-words">${escapeHtml(el.etiqueta)}</h3>
            <button type="button" class="text-slate-400 hover:text-slate-700" title="Quitar selección (Esc)" data-acc="deseleccionar"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <table class="w-full text-xs mb-3"><tbody>
            ${filaDato('Modelo', el.modelo.archivo)}
            ${filaDato('Id', u.id)}
            ${filaDato('UID', u.uid)}
            ${filaDato('Categoría', u.cat ?? el.cat)}
            ${filaDato('Familia', u.fam)}
            ${filaDato('Tipo', u.tipo)}
            ${filaDato('Nivel', u.nivel ?? el.nivel)}
            ${u.fase != null && u.fase !== '' ? filaDato('Fase', u.fase) : ''}
            ${u.subproyecto != null && u.subproyecto !== '' ? filaDato('Subproyecto', u.subproyecto) : ''}
            ${centro ? filaDato('Este (m)', fmt(centro.x)) + filaDato('Norte (m)', fmt(-centro.z)) + filaDato('Cota (m)', fmt(centro.y)) : ''}
        </tbody></table>
        ${filasMet.length ? `<h4 class="text-xs font-semibold mb-1">Metrados</h4><table class="w-full text-xs mb-3"><tbody>${filasMet.map(filaMet).join('')}</tbody></table>` : ''}
        <div class="flex items-center justify-between mb-1">
            <h4 class="text-xs font-semibold">Parámetros <span class="text-slate-400 font-normal">(${filtrados.length}${filtrados.length !== params.length ? ` de ${params.length}` : ''})</span></h4>
            <label class="text-[11px] flex items-center gap-1"><input type="checkbox" id="vz-ocultar-vacios" ${d.ocultarVacios ? 'checked' : ''}> Ocultar vacíos</label>
        </div>
        <input id="vz-prop-buscar" type="search" class="inp text-xs mb-2" placeholder="Filtrar parámetros…" value="${escapeHtml(d.propBusqueda)}">
        ${params.length ? `<table class="w-full text-xs"><tbody>${filtrados.map(([k, val]) => filaDato(k, textoParam(k, val))).join('')}</tbody></table>`
            : '<p class="text-xs text-slate-400">Este elemento no trae parámetros.</p>'}`;
}

// ---------------------------------------------------------------------
// Metadatos (scene.extras + datos calculados)
// ---------------------------------------------------------------------
const CLAVES_CONOCIDAS = ['archivo', 'fecha_export', 'version_addin', 'parametros', 'rutaArchivo', 'fechaExportacion', 'versionAddin'];

function fechaLegible(s) {
    if (!s) return '';
    const f = new Date(s);
    if (isNaN(f)) return String(s);
    return f.toLocaleString('es-PE', { timeZone: 'America/Lima', dateStyle: 'short', timeStyle: 'short' });
}

function dibujarMetaBase() {
    const cont = raiz?.querySelector('#vz-meta');
    if (!cont) return;
    if (!d.modelos.length) { cont.classList.add('hidden'); return; }
    cont.classList.remove('hidden');
    const tot = d.modelos.reduce((a, m) => ({ el: a.el + m.stats.elementos, tri: a.tri + m.stats.triangulos, mallas: a.mallas + m.stats.mallas, bytes: a.bytes + m.bytes }), { el: 0, tri: 0, mallas: 0, bytes: 0 });
    const n = (x) => Number(x || 0).toLocaleString('es-PE');
    const filas = d.modelos.map(m => {
        const x = m.extras;
        const params = Array.isArray(x.parametros) ? x.parametros : null;
        const otros = Object.entries(x).filter(([k]) => !CLAVES_CONOCIDAS.includes(k));
        return `<tr class="border-b border-slate-100 align-top">
            <td class="py-1 pr-2 font-semibold break-all">${escapeHtml(m.archivo)}</td>
            <td class="py-1 pr-2 break-all" ${x.rutaArchivo ? `title="${escapeHtml(x.rutaArchivo)}"` : ''}>${escapeHtml(x.archivo ?? (nombreBase(x.rutaArchivo) || '—'))}</td>
            <td class="py-1 pr-2 whitespace-nowrap">${escapeHtml(fechaLegible(x.fecha_export ?? x.fechaExportacion) || '—')}</td>
            <td class="py-1 pr-2">${escapeHtml(x.version_addin ?? x.versionAddin ?? '—')}</td>
            <td class="py-1 pr-2 text-right" ${params ? `title="${escapeHtml(params.join(', '))}"` : ''}>${params ? n(params.length) : '—'}</td>
            <td class="py-1 pr-2 text-right">${n(m.stats.elementos)}</td>
            <td class="py-1 pr-2 text-right">${n(m.stats.niveles)}</td>
            <td class="py-1 pr-2 text-right">${n(m.stats.categorias)}</td>
            <td class="py-1 pr-2 text-right" title="${n(m.stats.unicas)} mallas distintas, ${n(m.stats.mallas)} dibujadas">${n(m.stats.mallas)} <span class="text-slate-400">(${n(m.stats.unicas)})</span></td>
            <td class="py-1 pr-2 text-right">${n(m.stats.triangulos)}</td>
            <td class="py-1 pr-2 text-right whitespace-nowrap">${mb(m.bytes)}</td>
            <td class="py-1 pr-2 text-right whitespace-nowrap">${(m.ms / 1000).toFixed(1)} s</td>
        </tr>${otros.length ? `<tr class="border-b border-slate-100"><td></td><td colspan="11" class="pb-1 text-slate-500 break-all">${otros.map(([k, val]) => `<b>${escapeHtml(k)}</b>: ${escapeHtml(typeof val === 'object' ? JSON.stringify(val) : val)}`).join(' · ')}</td></tr>` : ''}`;
    }).join('');
    cont.innerHTML = `
        <div class="flex items-center justify-between cursor-pointer" data-acc="meta">
            <h3 class="text-sm font-semibold"><i class="fa-solid ${d.metaAbierta ? 'fa-caret-down' : 'fa-caret-right'} w-3"></i> Datos de los modelos</h3>
            <span class="text-xs text-slate-500">${d.modelos.length} modelo(s) · ${n(tot.el)} elementos · ${n(tot.tri)} triángulos · ${mb(tot.bytes)} · <span title="Llamadas de dibujo por cuadro: cuantas menos, más fluido">dibujos: <span id="vz-calls">${n(v?.info.calls)}</span></span> · <span title="Cuadros por segundo al girar o desplazarse (60 = fluido)">fps: <span id="vz-fps">${v?.fps || '—'}</span></span></span>
        </div>
        ${d.metaAbierta ? `<div class="overflow-auto mt-2"><table class="w-full text-xs">
            <thead><tr class="text-left text-slate-500 border-b border-slate-200">
                <th class="py-1 pr-2">Archivo</th><th class="py-1 pr-2">Archivo Revit</th><th class="py-1 pr-2">Exportado</th><th class="py-1 pr-2">Add-in</th>
                <th class="py-1 pr-2 text-right">Parámetros</th><th class="py-1 pr-2 text-right">Elementos</th><th class="py-1 pr-2 text-right">Niveles</th><th class="py-1 pr-2 text-right">Categorías</th>
                <th class="py-1 pr-2 text-right" title="Mallas dibujadas (entre paréntesis, distintas)">Mallas</th><th class="py-1 pr-2 text-right">Triángulos</th><th class="py-1 pr-2 text-right">Peso</th><th class="py-1 pr-2 text-right">Carga</th>
            </tr></thead><tbody>${filas}</tbody></table></div>` : ''}`;
}

function mb(bytes) { return `${(bytes / 1048576).toFixed(1)} MB`; }

// ---------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------
function conectarEventos() {
    const lienzo = raiz.querySelector('#vz-lienzo');
    const archivo = raiz.querySelector('#vz-archivo');
    const canvas = v.renderer.domElement;

    archivo.addEventListener('change', () => { cargarArchivos(archivo.files); archivo.value = ''; });
    const subir = raiz.querySelector('#vz-subir');
    subir.addEventListener('change', () => { const f = [...subir.files]; subir.value = ''; subirANube(f); });

    // Arrastrar y soltar
    const soltar = raiz.querySelector('#vz-soltar');
    let profundidad = 0;
    raiz.addEventListener('dragenter', e => { if (!e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); profundidad++; soltar.classList.replace('hidden', 'flex'); });
    raiz.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
    raiz.addEventListener('dragleave', () => { profundidad = Math.max(0, profundidad - 1); if (!profundidad) soltar.classList.replace('flex', 'hidden'); });
    raiz.addEventListener('drop', e => {
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault(); profundidad = 0; soltar.classList.replace('flex', 'hidden');
        cargarArchivos(e.dataTransfer.files);
    });

    // Clic vs arrastre en el lienzo. Con el botón izquierdo, el punto pinchado
    // pasa a ser el centro de giro (sin mover la imagen), como en Revizto.
    let abajo = null;
    canvas.addEventListener('pointerdown', e => {
        // asas del corte: se arrastran sin mover la cámara
        if (e.button === 0 && !d.corte.eligiendo && corteEncendido() && empezarArrastre(e)) {
            abajo = null; e.stopImmediatePropagation(); e.preventDefault(); return;
        }
        abajo = { x: e.clientX, y: e.clientY, b: e.button, golpe: null };
        if (e.button !== 0 || !d.modelos.length) return;
        const g = golpeEnPantalla(e);
        abajo.golpe = g;
        if (g && !e.altKey) v.controls.setOrbitPoint(g.punto.x, g.punto.y, g.punto.z);
    }, { capture: true });
    canvas.addEventListener('pointermove', e => {
        if (!v?.corte) return;
        if (v.corte.arrastre) { moverArrastre(e); return; }
        if (!e.buttons && corteEncendido()) hoverAsas(e);
    });
    canvas.addEventListener('pointerup', e => {
        if (v.corte?.arrastre) { terminarArrastre(e); return; }
        if (!abajo || abajo.b !== 0) { abajo = null; return; }
        const mov = Math.hypot(e.clientX - abajo.x, e.clientY - abajo.y);
        const golpe = abajo.golpe;
        abajo = null;
        if (mov > 4 || !d.modelos.length) return;
        if (e.altKey) { if (golpe) teletransportar(golpe.punto); return; }
        if (d.corte.eligiendo) { aplicarCara(golpe); return; }
        const sumar = e.ctrlKey || e.metaKey;
        if (golpe) seleccionar(golpe.el, { sumar });
        else if (!sumar) deseleccionar();
    });
    canvas.addEventListener('dblclick', e => {
        if (e.altKey) return;
        const g = golpeEnPantalla(e);
        if (g) seleccionar(g.el, { encajarSel: true }); else encajar(null);
    });

    // Teclado (solo con el Visor abierto y sin escribir en un campo)
    const escribiendo = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const hayModal = () => [...document.querySelectorAll('[id^="modal"]')].some(m => m.offsetParent !== null && !m.classList.contains('hidden'));
    v.onKeyDown = (e) => {
        if (!v || state.currentTab !== 'visor' || escribiendo(e.target) || hayModal()) return;
        const k = e.key.toLowerCase();
        const ctrl = e.ctrlKey || e.metaKey;
        if (!ctrl && !e.altKey && 'wasdqe'.includes(k) && k.length === 1) { v.teclas.add(k); e.preventDefault(); return; }
        if (k === 'shift') { v.teclas.add('shift'); return; }
        if (/^[0-9]$/.test(e.key) && !e.altKey && d.modelos.length) { e.preventDefault(); vistaPredefinida(Number(e.key)); return; }
        if (ctrl && k === 'f' && d.modelos.length) { e.preventDefault(); encajar(null); return; }
        if (ctrl && e.key === 'Home' && d.modelos.length) { e.preventDefault(); irAInicio(); return; }
        if (ctrl && k === 'h') { e.preventDefault(); ocultarSeleccion(); return; }
        if (e.key === 'Escape' && d.corte.eligiendo) { terminarEleccion(); return; }
        if (e.key === 'Escape' && d.sel.length) { deseleccionar(); return; }
        if (k === 'x' && !ctrl && !e.altKey && d.modelos.length && corteHay()) { e.preventDefault(); alternarVerCorte(); return; }
        if (e.key === 'Tab' && !ctrl && !e.altKey) { e.preventDefault(); alternarPaneles(); return; }
    };
    v.onKeyUp = (e) => {
        if (!v) return;
        const k = e.key.toLowerCase();
        v.teclas.delete(k === 'shift' ? 'shift' : k);
    };
    v.onBlur = () => v?.teclas.clear();
    window.addEventListener('keydown', v.onKeyDown);
    window.addEventListener('keyup', v.onKeyUp);
    window.addEventListener('blur', v.onBlur);
    v.onResize = () => ajustarAlto();
    v.onPantalla = () => { raiz?.classList.toggle('vz-fs', document.fullscreenElement === raiz); dibujarBarra(); ajustarAlto(); ajustarTamano(); };
    window.addEventListener('resize', v.onResize);
    document.addEventListener('fullscreenchange', v.onPantalla);

    // Botones (delegación)
    raiz.addEventListener('click', e => {
        const b = e.target.closest('[data-acc]');
        if (b && raiz.contains(b)) {
            const acc = b.dataset.acc;
            if (acc === 'abrir') return archivo.click();
            if (acc === 'pestana') return mostrarPestana(b.dataset.lado, b.dataset.k);
            if (acc === 'pestana-abajo') return ui.abajo === b.dataset.k && !ui.plegado ? (ui.plegado = true, aplicarPestanas()) : mostrarAbajo(b.dataset.k);
            if (acc === 'plegar-abajo') { ui.plegado = !ui.plegado; return aplicarPestanas(); }
            if (acc === 'pantalla') return alternarPantallaCompleta();
            if (acc === 'fijar') {
                const lado = b.dataset.lado;
                try { localStorage.setItem(`visor_fijar_${lado}`, leerFijo(lado) ? '0' : '1'); } catch (er) { /* sin almacenamiento */ }
                return aplicarDocks();
            }
            if (acc === 'asa') { b.closest('.vz-dock')?.classList.toggle('abierto'); return; }   // toque en celular
            if (acc === 'encajar') return encajar(null);
            if (acc === 'encajar-sel') return d.sel.length && encajar(d.sel);
            if (acc.startsWith('vista-')) return vistaPredefinida(Number(acc.slice(6)));
            if (acc === 'inicio') return irAInicio();
            if (acc === 'aislar') return d.sel.length && aislar(d.sel);
            if (acc === 'ocultar-sel') return ocultarSeleccion();
            if (acc === 'aislar-k') { e.stopPropagation(); return aislar(elementosDe(b.dataset.k)); }
            if (acc === 'mostrar-todo') return mostrarTodo();
            if (acc === 'quitar') { e.stopPropagation(); return quitarModelo(Number(b.dataset.id)); }
            if (acc === 'llevar-auditoria') { e.stopPropagation(); return llevarAAuditoria(Number(b.dataset.id)); }
            if (acc === 'toggle') {
                const k = b.dataset.k;
                d.abiertos.has(k) ? d.abiertos.delete(k) : d.abiertos.add(k);
                return dibujarArbol();
            }
            if (acc === 'ver-mas') { const k = b.dataset.k; d.verMas.set(k, (d.verMas.get(k) || MAX_ELEMENTOS_LISTA) + MAX_ELEMENTOS_LISTA); return dibujarArbol(); }
            if (acc === 'deseleccionar') return deseleccionar();
            if (acc === 'copiar') { navigator.clipboard?.writeText(b.dataset.v).then(() => toast('Copiado'), () => toast('No se pudo copiar')); return; }
            if (acc === 'meta') { d.metaAbierta = !d.metaAbierta; return dibujarMeta(); }
            if (acc === 'auditoria' || acc.startsWith('aud-')) return clicAuditoria(acc, b, e);
            if (acc.startsWith('cons-')) return clicConsistencia(acc, b);
            if (acc === 'choques' || acc.startsWith('cl-')) return clicChoques(acc, b);
            if (acc === 'nube' || acc.startsWith('nube-')) return clicNube(acc, b);
            if (acc.startsWith('corte-')) return clicCorte(acc, b);
            return;
        }
        // Clic en un resultado de choques
        const filaCl = e.target.closest('[data-cl]');
        if (filaCl) return verChoque(Number(filaCl.dataset.cl));
        // Clic en un elemento del árbol (fuera de su casilla)
        const filaEl = e.target.closest('[data-el]');
        if (filaEl && !e.target.matches('input')) {
            const el = buscarElemento(filaEl.dataset.el);
            if (el) seleccionar(el, { desdeArbol: true, sumar: e.ctrlKey || e.metaKey });
        }
    });
    raiz.querySelector('#vz-cl-resultados').addEventListener('dblclick', e => {
        const fila = e.target.closest('[data-cl]');
        if (fila) verChoque(Number(fila.dataset.cl), true);
    });
    // Tabla de auditoría: doble clic encuadra; Enter guarda el nombre de plantilla
    raiz.querySelector('#vz-aud-tabla').addEventListener('dblclick', e => {
        const fila = e.target.closest('[data-el]');
        const el = fila && buscarElemento(fila.dataset.el);
        if (el) seleccionar(el, { encajarSel: true, desdeArbol: true });
    });
    raiz.querySelector('#vz-aud').addEventListener('keydown', e => {
        if (e.target.id === 'vz-aud-nombre' && e.key === 'Enter') { e.preventDefault(); guardarPlantillaNueva(e.target.value); }
        if (e.target.id === 'vz-aud-nombre' && e.key === 'Escape') { d.aud.guardandoComo = false; conservarScroll(() => { raiz.querySelector('#vz-aud-plantillas').innerHTML = htmlPlantillas(); }); }
    });
    raiz.querySelector('#vz-arbol').addEventListener('dblclick', e => {
        const filaEl = e.target.closest('[data-el]');
        if (!filaEl || e.target.matches('input')) return;
        const el = buscarElemento(filaEl.dataset.el);
        if (el) { if (!el.vis) toast('El elemento está oculto'); seleccionar(el, { encajarSel: true, desdeArbol: true }); }
    });

    raiz.addEventListener('change', e => {
        const t = e.target;
        if (t.closest?.('#vz-corte')) { entradaCorte(t, true); return; }
        if (cambioAuditoria(t)) return;
        if (cambioChoques(t)) return;
        if (cambioNube(t)) return;
        if (t.classList.contains('vz-chk')) {
            const els = elementosDe(t.dataset.k);
            const mostrar = t.dataset.estado !== 'si';
            els.forEach(el => { el.userVis = mostrar; });
            aplicarVisibilidad(); dibujarArbol();
        } else if (t.classList.contains('vz-chk-el')) {
            const el = buscarElemento(t.dataset.el);
            if (el) { el.userVis = t.checked; aplicarVisibilidad(); dibujarArbol(); }
        } else if (t.id === 'vz-filtro-nivel') {
            d.filtroNivel = t.value;
            aplicarVisibilidad(); dibujarArbol();
            encajar(null);
        } else if (t.id === 'vz-fps-max') {
            guardarFpsMax(Number(t.value) || 0);
        } else if (t.id === 'vz-ocultar-vacios') {
            d.ocultarVacios = t.checked; dibujarPanel();
        }
    });

    let tBusq = null;
    raiz.addEventListener('input', e => {
        const t = e.target;
        if (t.closest?.('#vz-corte')) { if (t.dataset.corteRango) entradaCorte(t, false); return; }
        if (entradaAuditoria(t)) return;
        if (t.id === 'vz-nube-buscar') {
            d.nube.buscar = t.value;
            const pos = t.selectionStart;
            dibujarNube();
            const nuevo = raiz.querySelector('#vz-nube-buscar');
            nuevo?.focus(); nuevo?.setSelectionRange(pos, pos);
            return;
        }
        if (t.id === 'vz-buscar') {
            clearTimeout(tBusq);
            tBusq = setTimeout(() => { d.busqueda = t.value; dibujarArbol(); }, 200);
        } else if (t.id === 'vz-prop-buscar') {
            d.propBusqueda = t.value;
            const pos = t.selectionStart;
            dibujarPanel();
            const nuevo = raiz.querySelector('#vz-prop-buscar');
            nuevo?.focus(); nuevo?.setSelectionRange(pos, pos);
        }
    });
}

function aislar(lista) {
    if (!lista.length) return;
    const set = new Set(lista);
    d.modelos.forEach(m => m.elementos.forEach(el => { el.userVis = set.has(el); }));
    aplicarVisibilidad();
    dibujarArbol();
    encajar(lista.filter(el => el.vis).length ? lista.filter(el => el.vis) : null);
}

function mostrarTodo() {
    d.modelos.forEach(m => m.elementos.forEach(el => { el.userVis = true; }));
    d.filtroNivel = '';
    aplicarVisibilidad();
    dibujarBarra();
    dibujarArbol();
}

/** Ctrl+H: con selección oculta lo seleccionado; sin selección vuelve a mostrar lo ocultado a mano. */
function ocultarSeleccion() {
    if (!d.modelos.length) return;
    if (d.sel.length) {
        const lista = d.sel;
        deseleccionar(false);
        lista.forEach(el => { el.userVis = false; });
        toast(`${lista.length} elemento(s) oculto(s). Ctrl+H sin selección los vuelve a mostrar.`);
    } else {
        d.modelos.forEach(m => m.elementos.forEach(el => { el.userVis = true; }));
    }
    aplicarVisibilidad();
    dibujarPanel(); dibujarArbol(); dibujarBarra();
}

/** Tab: oculta o muestra los paneles para ver el modelo a pantalla completa. */
function alternarPaneles() {
    d.panelesOcultos = !d.panelesOcultos;
    raiz.querySelectorAll('.vz-lateral').forEach(p => p.classList.toggle('hidden', d.panelesOcultos));
    ajustarAlto();
    ajustarTamano();
}

// =====================================================================
// CORTES DE SECCIÓN (2026-12-21)
//  - Barra flotante abajo al centro de la vista 3D: X (Este), Y (Norte),
//    Z (cota), Por cara, Caja | Alinear a cara, Invertir, Ver (tecla X),
//    Quitar. Ejes como en Revit (Z = cota); en three.js: Este = +X,
//    Norte = -Z, Cota = +Y.
//  - Planos (hasta 6) o caja de corte: no se mezclan. Planos: se quita lo
//    que queda del lado cortado de CUALQUIER plano; opción Esquina = se quita
//    solo lo que queda detrás de TODOS.
//  - Corte por cara: el plano pasa 1 cm delante de la cara clicada, con su
//    normal, y quita el lado de la cámara. Alinear a cara gira el corte
//    elegido (o la caja) para quedar paralelo a la cara clicada.
//  - Solo afecta la vista: tablas, auditoría y choques no cambian.
//  - Técnica: clippingPlanes POR MATERIAL de los lotes (el marcador y las
//    asas no se cortan), siempre 6 planos (los que sobran no cortan nada),
//    así mover un corte no recompila los materiales. Tapa = caras interiores
//    pintadas planas con el color del elemento más oscuro (sin stencil:
//    no redibuja el modelo) y borde verde fosforescente en la línea de corte,
//    calculado en el shader por distancia al plano (sin calcular geometría).
//  - El clic ignora lo cortado y toma lo que está detrás.
// =====================================================================
const CORTE_MAX = 6;
const CORTE_BORDE = '#39FF14';
const CORTE_OSCURO = 0.12;    // tapa: color del elemento × 0,12 (lineal): claramente más oscuro que las caras en sombra
const CORTE_ETIQ = { x: 'X (Este)', y: 'Y (Norte)', z: 'Z (cota)', cara: 'Por cara' };

function corteVacio() {
    // modo: null | 'planos' | 'caja'; planos: [{ tipo: x|y|z|cara, n (lado que queda), p, base }]
    // caja: { c, h (medio tamaño), q }; eligiendo: null | 'nuevo' | 'alinear'
    return { modo: null, planos: [], activo: -1, visible: true, interseccion: false, caja: null, eligiendo: null, ref: null };
}

/** Dirección three.js de cada eje de Revit. */
function ejeCorte(t) {
    return t === 'x' ? new T.Vector3(1, 0, 0) : t === 'y' ? new T.Vector3(0, 0, -1) : new T.Vector3(0, 1, 0);
}

function iniciarCorte() {
    const planos = Array.from({ length: CORTE_MAX }, () => new T.Plane(new T.Vector3(0, 1, 0), 1e9));
    const grupo = new T.Group();
    grupo.name = 'corte-gizmo';
    v.scene.add(grupo);
    const acento = new T.Color(colorTema('--accent', '#F59E0B'));
    const mats = {
        plano: new T.MeshBasicMaterial({ color: acento, transparent: true, opacity: 0.07, side: T.DoubleSide, depthWrite: false }),
        planoOn: new T.MeshBasicMaterial({ color: acento, transparent: true, opacity: 0.14, side: T.DoubleSide, depthWrite: false }),
        linea: new T.LineBasicMaterial({ color: 0x8a94a6, transparent: true, opacity: 0.8 }),
        lineaOn: new T.LineBasicMaterial({ color: acento }),
        asa: new T.MeshBasicMaterial({ color: acento, depthTest: false, transparent: true, opacity: 0.95 }),
        asaOff: new T.MeshBasicMaterial({ color: 0x8a94a6, depthTest: false, transparent: true, opacity: 0.85 }),
        asaHover: new T.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.95 })
    };
    // Flecha doble a lo largo de +Y (largo 2 unidades), se escala para verse siempre del mismo tamaño
    const flecha = (() => {
        const partes = [new T.CylinderGeometry(0.07, 0.07, 1.4, 12)];
        const cono = new T.ConeGeometry(0.26, 0.5, 16);
        const c1 = cono.clone(); c1.translate(0, 0.9, 0);
        const c2 = cono.clone(); c2.rotateX(Math.PI); c2.translate(0, -0.9, 0);
        partes.push(c1, c2);
        const g = mergeGeos(partes);
        partes.forEach(p => p.dispose()); cono.dispose();
        return g;
    })();
    const cono = new T.ConeGeometry(0.28, 0.75, 14); cono.translate(0, 0.38, 0);
    const geos = {
        quad: new T.PlaneGeometry(1, 1),
        quadBorde: new T.EdgesGeometry(new T.PlaneGeometry(1, 1)),
        cajaBorde: new T.EdgesGeometry(new T.BoxGeometry(1, 1, 1)),
        flecha, cono,
        centro: new T.OctahedronGeometry(0.4)
    };
    v.corte = { planos, grupo, mats, geos, asas: [], arrastre: null, hover: null, uPx: { value: 0.002 } };
}

/** Une geometrías simples (posición + normal + índice). */
function mergeGeos(lista) {
    const pos = [], nor = [], idx = [];
    let base = 0;
    lista.forEach(g => {
        const p = g.attributes.position, n = g.attributes.normal;
        for (let i = 0; i < p.count; i++) { pos.push(p.getX(i), p.getY(i), p.getZ(i)); nor.push(n.getX(i), n.getY(i), n.getZ(i)); }
        if (g.index) for (let i = 0; i < g.index.count; i++) idx.push(g.index.getX(i) + base);
        else for (let i = 0; i < p.count; i++) idx.push(i + base);
        base += p.count;
    });
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new T.Float32BufferAttribute(nor, 3));
    g.setIndex(idx);
    return g;
}

function liberarCorte() {
    if (!v?.corte) return;
    Object.values(v.corte.geos).forEach(g => g.dispose());
    Object.values(v.corte.mats).forEach(m => m.dispose());
    v.corte.grupo.removeFromParent();
}

/** Ejes (mundo) de la caja: columnas de su rotación. */
function ejesCaja(caja) {
    const m = new T.Matrix4().makeRotationFromQuaternion(caja.q);
    const x = new T.Vector3(), y = new T.Vector3(), z = new T.Vector3();
    m.extractBasis(x, y, z);
    return [x, y, z];
}

/** Planos de corte en coordenadas del mundo: [{ n (lado que queda), p }]. */
function planosMundo() {
    const c = d.corte;
    if (c.modo === 'planos') return c.planos.map(x => ({ n: x.n, p: x.p }));
    if (c.modo === 'caja' && c.caja) {
        const out = [];
        ejesCaja(c.caja).forEach((u, i) => {
            const h = c.caja.h.getComponent(i);
            out.push({ n: u.clone().negate(), p: c.caja.c.clone().addScaledVector(u, h) });
            out.push({ n: u.clone(), p: c.caja.c.clone().addScaledVector(u, -h) });
        });
        return out;
    }
    return [];
}

const corteHay = () => !!d.corte.modo && (d.corte.modo === 'caja' ? !!d.corte.caja : d.corte.planos.length > 0);
const corteEncendido = () => corteHay() && d.corte.visible;
const corteInterseccion = () => d.corte.modo === 'planos' && d.corte.interseccion && d.corte.planos.length > 1;

/** Copia los planos del estado a los 6 planos que usan los materiales (sin recompilar). */
function sincronizarPlanos() {
    if (!v?.corte) return;
    const lista = planosMundo();
    const inter = corteInterseccion();
    v.corte.planos.forEach((pl, i) => {
        const x = lista[i];
        if (x) pl.setFromNormalAndCoplanarPoint(x.n.clone().normalize(), x.p);
        else { pl.normal.set(0, 1, 0); pl.constant = inter ? -1e9 : 1e9; }   // sobrante: no cambia el resultado
    });
}

/** ¿El punto queda visible con el corte actual? (para el clic) */
function puntoConservado(p) {
    if (!corteEncendido()) return true;
    const lista = planosMundo();
    const dist = lista.map(x => x.n.dot(p) - x.n.dot(x.p));
    return corteInterseccion() ? dist.some(s => s >= -1e-4) : dist.every(s => s >= -1e-4);
}

/** Tapa + borde verde: se inyecta en el shader de los materiales de los modelos. */
function inyectarTapa(m) {
    return (sh) => {
        const b = new T.Color(CORTE_BORDE);
        sh.uniforms.vzPx = v.corte.uPx;    // tamaño de un píxel a 1 m de distancia (compartido)
        const f = (x) => x.toFixed(4);
        const tapa = m.transparent ? '' : `if ( !gl_FrontFacing ) gl_FragColor = vec4( diffuseColor.rgb * ${f(CORTE_OSCURO)}, 1.0 );`;
        sh.fragmentShader = 'uniform float vzPx;\n' + sh.fragmentShader;
        sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', `#include <opaque_fragment>
#if NUM_CLIPPING_PLANES > 0
	${tapa}
	{
		bool vzBorde = false;
		int vzPos = 0;
		// tope del ancho: en caras vistas casi de canto fwidth se dispara y pintaría la cara entera
		float vzTope = vzPx * length( vClipPosition ) * 3.0;
		for ( int i = 0; i < NUM_CLIPPING_PLANES; i ++ ) {
			vec4 vzP = clippingPlanes[ i ];
			float vzD = vzP.w - dot( vClipPosition, vzP.xyz );
			float vzG = min( fwidth( vzD ), vzTope );
			if ( vzD >= 0.0 ) {
				vzPos ++;
				if ( vzD < vzG * 1.6 ) vzBorde = true;
			}
		}
		#if UNION_CLIPPING_PLANES < NUM_CLIPPING_PLANES
			if ( vzPos != 1 ) vzBorde = false;
		#endif
		if ( vzBorde ) gl_FragColor = vec4( ${f(b.r)}, ${f(b.g)}, ${f(b.b)}, 1.0 );
	}
#endif`);
    };
}

function configurarMaterialCorte(m, on, inter) {
    const clave = on ? (inter ? 'i' : 'u') : '';
    if ((m.userData.corteClave || '') === clave) return;
    m.userData.corteClave = clave;
    const esFant = m === v.matFantasma;
    if (!m.userData.corteListo) {
        m.userData.corteListo = true;
        m.userData.ladoOriginal = m.side;
        if (!esFant) {
            m.onBeforeCompile = inyectarTapa(m);
            m.customProgramCacheKey = () => `vz-corte-${m.transparent ? 't' : 'o'}`;
        }
    }
    m.clippingPlanes = on ? v.corte.planos : null;
    m.clipIntersection = on && inter;
    if (!esFant && !m.transparent) m.side = on ? T.DoubleSide : m.userData.ladoOriginal;
    m.needsUpdate = true;
}

/** Aplica el estado del corte a todos los materiales de los modelos y redibuja asas y barra. */
function aplicarCorte({ barra = true } = {}) {
    if (!v?.corte) return;
    const on = corteEncendido(), inter = corteInterseccion();
    const mats = new Set();
    v.modelos.traverse(o => { if (o.isBatchedMesh && o.material) mats.add(o.material); });
    if (v.matFantasma) mats.add(v.matFantasma);
    mats.forEach(m => configurarMaterialCorte(m, on, inter));
    sincronizarPlanos();
    dibujarGizmo();
    if (barra) dibujarCorte();
    pedirRender();
}

/** Caja de referencia (lo visible) para ubicar y dimensionar los planos. */
function refCorte() {
    if (!d.corte.ref || d.corte.ref.isEmpty()) d.corte.ref = cajaVisible(null, { sinCorte: true });
    return d.corte.ref;
}

function quitarCortes() {
    const eligiendo = d.corte.eligiendo;
    d.corte = corteVacio();
    if (eligiendo) v?.renderer.domElement.classList.remove('vz-eligiendo');
    aplicarCorte();
}

function corteEje(t) {
    const c = d.corte;
    if (c.modo === 'caja') { c.modo = null; c.caja = null; }
    const i = c.planos.findIndex(x => x.tipo === t);
    if (i >= 0) {                                    // segundo clic: quita ese corte
        c.planos.splice(i, 1);
        c.activo = c.planos.length ? c.planos.length - 1 : -1;
        if (!c.planos.length) c.modo = null;
        return aplicarCorte();
    }
    if (c.planos.length >= CORTE_MAX) return toast(`Máximo ${CORTE_MAX} cortes a la vez`);
    c.ref = null;
    const ref = refCorte();
    if (ref.isEmpty()) return;
    const p = ref.getCenter(new T.Vector3());
    c.modo = 'planos';
    c.visible = true;
    c.planos.push({ tipo: t, n: ejeCorte(t).negate(), p, base: p.clone() });   // queda: oeste / sur / debajo
    c.activo = c.planos.length - 1;
    aplicarCorte();
}

/** Caja desde la selección (con margen) o desde todo lo visible. */
function crearCaja(q = new T.Quaternion(), lista = null) {
    const sel = lista || (d.sel.length ? d.sel : null);
    const els = sel || d.modelos.flatMap(m => m.elementos).filter(el => el.vis);
    const caja = cajaEnMarco(els, q, sel ? 0.5 : 0.05);
    if (!caja) return false;
    d.corte.modo = 'caja';
    d.corte.planos = [];
    d.corte.activo = -1;
    d.corte.visible = true;
    d.corte.caja = caja;
    return true;
}

/** Caja (centro, medio tamaño, giro q) que encierra los elementos en el marco girado q. */
function cajaEnMarco(els, q, margen) {
    const inv = q.clone().invert();
    const min = new T.Vector3(Infinity, Infinity, Infinity), max = new T.Vector3(-Infinity, -Infinity, -Infinity);
    const p = new T.Vector3();
    const identidad = Math.abs(q.w) > 0.999999;
    els.forEach(el => {
        const b = el.caja;
        if (!b || b.isEmpty()) return;
        if (identidad) { min.min(b.min); max.max(b.max); return; }
        for (let k = 0; k < 8; k++) {
            p.set(k & 1 ? b.max.x : b.min.x, k & 2 ? b.max.y : b.min.y, k & 4 ? b.max.z : b.min.z).applyQuaternion(inv);
            min.min(p); max.max(p);
        }
    });
    if (!isFinite(min.x)) return null;
    min.subScalar(margen); max.addScalar(margen);
    const cLocal = min.clone().add(max).multiplyScalar(0.5);
    const h = max.clone().sub(min).multiplyScalar(0.5).max(new T.Vector3(0.025, 0.025, 0.025));
    return { c: cLocal.applyQuaternion(q), h, q: q.clone() };
}

function corteCaja() {
    if (d.corte.modo === 'caja') { d.corte.modo = null; d.corte.caja = null; return aplicarCorte(); }
    const desdeSel = d.sel.length > 0;
    if (!crearCaja()) return;
    aplicarCorte();
    if (desdeSel) encajar(null);
}

function empezarEleccion(tipo) {
    const c = d.corte;
    if (c.eligiendo === tipo) return terminarEleccion();
    if (tipo === 'nuevo' && c.modo === 'planos' && c.planos.length >= CORTE_MAX) return toast(`Máximo ${CORTE_MAX} cortes a la vez`);
    c.eligiendo = tipo;
    v.renderer.domElement.classList.add('vz-eligiendo');
    toast(tipo === 'nuevo' ? 'Haz clic en una cara del modelo para cortar paralelo a ella (Esc cancela)' : 'Haz clic en la cara a la que se alineará el corte (Esc cancela)');
    dibujarCorte();
}

function terminarEleccion() {
    d.corte.eligiendo = null;
    v?.renderer.domElement.classList.remove('vz-eligiendo');
    dibujarCorte();
}

/** Clic en una cara mientras se elige: crea un corte o alinea el elegido. */
function aplicarCara(g) {
    const c = d.corte;
    const tipo = c.eligiendo;
    if (!g?.normal) return toast('Haz clic sobre un elemento del modelo (Esc cancela)');
    terminarEleccion();
    const nf = g.normal.clone();                                 // hacia la cámara
    const p = g.punto.clone().addScaledVector(nf, 0.01);         // 1 cm delante de la cara
    if (tipo === 'nuevo') {
        if (c.modo === 'caja') { c.modo = null; c.caja = null; }
        if (c.planos.length >= CORTE_MAX) return toast(`Máximo ${CORTE_MAX} cortes a la vez`);
        c.modo = 'planos';
        c.visible = true;
        c.planos.push({ tipo: 'cara', n: nf.clone().negate(), p, base: p.clone() });
        c.activo = c.planos.length - 1;
        return aplicarCorte();
    }
    if (c.modo === 'planos' && c.planos[c.activo]) {
        Object.assign(c.planos[c.activo], { tipo: 'cara', n: nf.clone().negate(), p, base: p.clone() });
        return aplicarCorte();
    }
    if (c.modo === 'caja' && c.caja) {
        const arriba = new T.Vector3(0, 1, 0);
        if (Math.abs(nf.dot(arriba)) > 0.98) return toast('La caja ya está alineada a caras horizontales');
        const a = nf.clone().normalize();
        const b = arriba.clone().addScaledVector(a, -arriba.dot(a)).normalize();   // vertical proyectada
        const z = new T.Vector3().crossVectors(a, b);
        const q = new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(a, b, z));
        // se reajusta a lo que estaba dentro de la caja (si no hay nada, a lo visible)
        const dentro = d.modelos.flatMap(m => m.elementos).filter(el => el.vis && el.caja && !el.caja.isEmpty() && dentroDeCaja(el.caja.getCenter(new T.Vector3()), c.caja));
        const nueva = cajaEnMarco(dentro.length ? dentro : d.modelos.flatMap(m => m.elementos).filter(el => el.vis), q, 0.05);
        if (nueva) c.caja = nueva;
        return aplicarCorte();
    }
}

function dentroDeCaja(p, caja) {
    const l = p.clone().sub(caja.c).applyQuaternion(caja.q.clone().invert());
    return Math.abs(l.x) <= caja.h.x && Math.abs(l.y) <= caja.h.y && Math.abs(l.z) <= caja.h.z;
}

function invertirCorte() {
    const pl = d.corte.modo === 'planos' && d.corte.planos[d.corte.activo];
    if (!pl) return;
    pl.n.negate();
    aplicarCorte();
}

function alternarVerCorte() {
    if (!corteHay()) return;
    d.corte.visible = !d.corte.visible;
    aplicarCorte();
}

// ---------- Asas (flecha del plano, caras y centro de la caja) ----------
function nuevaAsa(geo, mat, pos, dir, info) {
    const a = new T.Mesh(geo, mat);
    a.position.copy(pos);
    if (dir) a.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), dir.clone().normalize());
    a.renderOrder = 1000;
    a.userData.asa = info;
    a.userData.matBase = mat;
    v.corte.grupo.add(a);
    v.corte.asas.push(a);
    return a;
}

function dibujarGizmo() {
    const g = v.corte;
    g.grupo.children.slice().forEach(o => g.grupo.remove(o));
    g.asas = [];
    g.hover = null;
    if (!corteEncendido()) return;
    const c = d.corte;
    if (c.modo === 'planos') {
        const ref = refCorte();
        const centro = ref.getCenter(new T.Vector3());
        const lado = Math.max(ref.getSize(new T.Vector3()).length() * 1.05, 1);
        c.planos.forEach((pl, i) => {
            const on = i === c.activo;
            const n = pl.n.clone().normalize();
            const q = new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 0, 1), n);
            const pos = centro.clone().addScaledVector(n, n.dot(pl.p) - n.dot(centro));   // centro de lo visible sobre el plano
            // relleno translúcido solo mientras se arrastra (si no, tiñe todo lo que queda detrás)
            const arrastrando = v.corte.arrastre?.info.tipo === 'plano' && v.corte.arrastre.info.i === i;
            const quad = new T.Mesh(g.geos.quad, g.mats.planoOn);
            quad.visible = arrastrando;
            const borde = new T.LineSegments(g.geos.quadBorde, on ? g.mats.lineaOn : g.mats.linea);
            [quad, borde].forEach(o => { o.position.copy(pos); o.quaternion.copy(q); o.scale.set(lado, lado, 1); o.renderOrder = 2; g.grupo.add(o); });
            // cada flecha un poco corrida sobre su plano para que no se tapen entre sí
            const enPlano = new T.Vector3(1, 0, 0).applyQuaternion(q).add(new T.Vector3(0, 1, 0).applyQuaternion(q).multiplyScalar(0.6)).normalize();
            const posAsa = pos.clone().addScaledVector(enPlano, i * lado * 0.06);
            nuevaAsa(g.geos.flecha, on ? g.mats.asa : g.mats.asaOff, posAsa, n, { tipo: 'plano', i, dir: n.clone() });
        });
    } else if (c.modo === 'caja') {
        const k = c.caja;
        const borde = new T.LineSegments(g.geos.cajaBorde, g.mats.lineaOn);
        borde.position.copy(k.c); borde.quaternion.copy(k.q); borde.scale.copy(k.h).multiplyScalar(2);
        g.grupo.add(borde);
        ejesCaja(k).forEach((u, e) => {
            [1, -1].forEach(s => {
                const dir = u.clone().multiplyScalar(s);
                nuevaAsa(g.geos.cono, g.mats.asa, k.c.clone().addScaledVector(dir, k.h.getComponent(e)), dir, { tipo: 'cara', e, s, dir });
            });
        });
        nuevaAsa(g.geos.centro, g.mats.asa, k.c, null, { tipo: 'centro' });
    }
    escalarAsas();
}

/** Asas siempre del mismo tamaño en pantalla. */
function escalarAsas() {
    if (!v?.corte?.asas.length) return;
    const t = Math.tan(T.MathUtils.degToRad(v.camera.fov) / 2);
    v.corte.asas.forEach(a => {
        const dist = v.camera.position.distanceTo(a.position);
        a.scale.setScalar(Math.max(dist * t * (a.userData.asa.tipo === 'plano' ? 0.12 : 0.07), 0.005));
    });
}

function rayoDesde(ev) {
    const r = v.renderer.domElement.getBoundingClientRect();
    const p = new T.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    v.raycaster.setFromCamera(p, v.camera);
    return v.raycaster.ray;
}

function asaEnPantalla(ev) {
    if (!v?.corte?.asas.length) return null;
    rayoDesde(ev);
    const hits = v.raycaster.intersectObjects(v.corte.asas, false);
    // si se tapan, gana la flecha del corte elegido
    const activa = hits.find(h => h.object.userData.asa.tipo === 'plano' && h.object.userData.asa.i === d.corte.activo);
    return activa ? activa.object : hits.length ? hits[0].object : null;
}

/** Parámetro s del punto del eje (O + s·a) más cercano al rayo del mouse. */
function paramEnEje(ev, O, a) {
    const ray = rayoDesde(ev);
    const w0 = O.clone().sub(ray.origin);
    const b = a.dot(ray.direction);
    const den = 1 - b * b;
    if (den < 1e-4) return null;
    return (b * ray.direction.dot(w0) - a.dot(w0)) / den;
}

function puntoEnPlanoVista(ev, O) {
    const ray = rayoDesde(ev);
    const n = v.camera.getWorldDirection(new T.Vector3());
    const pl = new T.Plane().setFromNormalAndCoplanarPoint(n, O);
    return ray.intersectPlane(pl, new T.Vector3());
}

function empezarArrastre(ev) {
    const asa = asaEnPantalla(ev);
    if (!asa) return false;
    const info = asa.userData.asa;
    const O = asa.position.clone();
    const ar = { info, O, fino: ev.shiftKey };
    if (info.tipo === 'centro') {
        ar.p0 = puntoEnPlanoVista(ev, O);
        ar.c0 = d.corte.caja.c.clone();
        if (!ar.p0) return false;
    } else {
        ar.a = info.dir.clone().normalize();
        ar.s = paramEnEje(ev, O, ar.a);
        if (ar.s == null) return false;
    }
    v.corte.arrastre = ar;
    if (info.tipo === 'plano') { d.corte.activo = info.i; dibujarGizmo(); dibujarCorte(); pedirRender(); }
    v.controls.enabled = false;
    v.renderer.domElement.setPointerCapture?.(ev.pointerId);
    return true;
}

function moverArrastre(ev) {
    const ar = v.corte.arrastre;
    const c = d.corte;
    if (ar.info.tipo === 'centro') {
        const p = puntoEnPlanoVista(ev, ar.O);
        if (!p) return;
        const delta = p.sub(ar.p0).multiplyScalar(ev.shiftKey ? 0.2 : 1);
        c.caja.c.copy(ar.c0).add(delta);
    } else {
        const s = paramEnEje(ev, ar.O, ar.a);
        if (s == null) return;
        const delta = (s - ar.s) * (ev.shiftKey ? 0.2 : 1);
        ar.s = s;
        if (!delta) return;
        // ar.O queda fijo durante todo el arrastre: s se mide siempre desde el mismo punto
        // (si se moviera, el corte iría y volvería: parpadeo)
        if (ar.info.tipo === 'plano') {
            const pl = c.planos[ar.info.i];
            if (!pl) return;
            pl.p.addScaledVector(ar.a, delta);
        } else {
            // una cara de la caja: crece o se achica solo ese lado
            const k = c.caja, e = ar.info.e;
            const h = k.h.getComponent(e);
            const nuevo = Math.max(h + delta / 2, 0.025);
            k.h.setComponent(e, nuevo);
            k.c.addScaledVector(ar.a, nuevo - h);
        }
    }
    sincronizarPlanos();
    dibujarGizmo();
    dibujarCorte();
    pedirRender();
}

function terminarArrastre(ev) {
    v.corte.arrastre = null;
    dibujarGizmo();
    pedirRender();
    v.controls.enabled = true;
    try { v.renderer.domElement.releasePointerCapture?.(ev.pointerId); } catch { /* ya liberado */ }
}

/** Cursor de mano sobre las asas. */
function hoverAsas(ev) {
    const asa = asaEnPantalla(ev);
    const g = v.corte;
    if (asa === g.hover) return;
    if (g.hover) g.hover.material = g.hover.userData.matBase;
    g.hover = asa;
    if (asa) asa.material = g.mats.asaHover;
    v.renderer.domElement.style.cursor = asa ? 'grab' : '';
    pedirRender();
}

// ---------- Barra flotante ----------
function realDe(t, p) {
    const o = d.offset || new T.Vector3();
    return t === 'x' ? p.x + o.x : t === 'y' ? -(p.z + o.z) : p.y + o.y;
}
function escenaDe(t, valor, p) {
    const o = d.offset || new T.Vector3();
    if (t === 'x') p.x = valor - o.x; else if (t === 'y') p.z = -valor - o.z; else p.y = valor - o.y;
}
const fmtCorte = (x) => (Math.round(x * 1000) / 1000).toFixed(3);
function leerNumero(s) {
    const n = Number(String(s).trim().replace(',', '.'));
    return isFinite(n) ? n : null;
}

function rangoEje(t) {
    const ref = refCorte();
    const a = realDe(t, ref.min), b = realDe(t, ref.max);
    const m = 0.5;
    return [Math.min(a, b) - m, Math.max(a, b) + m];
}

function htmlFilaCorte() {
    const c = d.corte;
    const inp = (k, val, extra = '') => `<input type="text" inputmode="decimal" data-corte-inp="${k}" value="${val}" class="inp text-xs vz-corte-num" ${extra}>`;
    if (c.modo === 'planos') {
        const chips = c.planos.map((pl, i) => `<span class="vz-corte-chip ${i === c.activo ? 'on' : ''}">
                <button type="button" data-acc="corte-activo" data-i="${i}" title="Elegir este corte">${pl.tipo === 'cara' ? 'Cara' : pl.tipo.toUpperCase()}${c.planos.filter(x => x.tipo === 'cara').length > 1 && pl.tipo === 'cara' ? ' ' + (c.planos.filter((x, j) => x.tipo === 'cara' && j <= i).length) : ''}</button>
                <button type="button" data-acc="corte-borrar" data-i="${i}" title="Quitar este corte">✕</button></span>`).join('');
        const pl = c.planos[c.activo];
        let ctrl = '';
        if (pl && pl.tipo !== 'cara') {
            const [mn, mx] = rangoEje(pl.tipo);
            const val = realDe(pl.tipo, pl.p);
            const nombre = pl.tipo === 'x' ? 'Este' : pl.tipo === 'y' ? 'Norte' : 'Cota';
            ctrl = `<label class="flex items-center gap-1">${nombre} (m) ${inp('pos', fmtCorte(val))}</label>
                <input type="range" data-corte-rango="pos" min="${mn}" max="${mx}" step="0.01" value="${Math.min(Math.max(val, mn), mx)}" class="vz-corte-rango">`;
        } else if (pl) {
            const off = pl.p.clone().sub(pl.base).dot(pl.n) * -1;
            const lim = Math.max(refCorte().getSize(new T.Vector3()).length() / 2, 1);
            ctrl = `<label class="flex items-center gap-1" title="Distancia desde la cara elegida (positivo = hacia donde se quita)">Desplazamiento (m) ${inp('off', fmtCorte(off))}</label>
                <input type="range" data-corte-rango="off" min="${-lim}" max="${lim}" step="0.01" value="${Math.min(Math.max(off, -lim), lim)}" class="vz-corte-rango">`;
        }
        const esquina = c.planos.length > 1 ? `<label class="flex items-center gap-1" title="Quitar solo lo que queda detrás de TODOS los planos (corte en esquina)"><input type="checkbox" data-corte-chk="esquina" ${c.interseccion ? 'checked' : ''}> Esquina</label>` : '';
        return `<div class="flex items-center gap-1">${chips}</div>${ctrl ? '<span class="vz-corte-sep"></span>' + ctrl : ''}${esquina ? '<span class="vz-corte-sep"></span>' + esquina : ''}`;
    }
    if (c.modo === 'caja' && c.caja) {
        const k = c.caja;
        const giro = giroCaja(k.q);
        let medidas;
        if (giro === 0) {
            const lo = k.c.clone().sub(k.h), hi = k.c.clone().add(k.h);
            const par = (t, nombre) => {
                const a = realDe(t, lo), b = realDe(t, hi);
                return `<span class="flex items-center gap-1">${nombre} ${inp(`min-${t}`, fmtCorte(Math.min(a, b)), 'title="Mínimo (m)"')}–${inp(`max-${t}`, fmtCorte(Math.max(a, b)), 'title="Máximo (m)"')}</span>`;
            };
            medidas = par('x', 'Este') + par('y', 'Norte') + par('z', 'Cota');
        } else {
            medidas = `<span class="flex items-center gap-1" title="Medidas de la caja girada (m)">Largo ${inp('tam-0', fmtCorte(k.h.x * 2))} Alto ${inp('tam-1', fmtCorte(k.h.y * 2))} Ancho ${inp('tam-2', fmtCorte(k.h.z * 2))}</span>`;
        }
        const giroTxt = giro == null ? `<span class="text-slate-400" title="La caja está inclinada (alineada a una cara inclinada)">Inclinada</span>` : '';
        return `${medidas}<span class="vz-corte-sep"></span>
            <label class="flex items-center gap-1" title="Giro alrededor de la vertical (grados)">Giro (°) ${inp('giro', giro == null ? '' : (Math.round(giro * 100) / 100).toFixed(2))}</label>${giroTxt}
            <span class="vz-corte-sep"></span>
            <button type="button" data-acc="corte-ajustar" class="vz-corte-btn" title="${d.sel.length ? 'Ajustar la caja a lo seleccionado (+0,5 m)' : 'Ajustar la caja a todo lo visible'}"><i class="fa-solid fa-compress"></i> Ajustar a ${d.sel.length ? 'selección' : 'lo visible'}</button>`;
    }
    return '';
}

/** Giro de la caja alrededor de la vertical en grados; null si está inclinada. */
function giroCaja(q) {
    const [x, y] = ejesCaja({ q });
    if (Math.abs(y.y) < 0.9999) return null;
    let g = T.MathUtils.radToDeg(Math.atan2(-x.z, x.x));
    if (Math.abs(g) < 1e-6) g = 0;
    return g;
}

function dibujarCorte() {
    const el = raiz?.querySelector('#vz-corte');
    if (!el || !v?.corte) return;
    if (!d.modelos.length) { el.innerHTML = ''; return; }
    const c = d.corte;
    const hay = corteHay();
    const on = (cond) => cond ? 'on' : '';
    const b = (acc, contenido, titulo, cls = '', dis = false) => `<button type="button" data-acc="${acc}" class="vz-corte-btn ${cls}" title="${titulo}" ${dis ? 'disabled' : ''}>${contenido}</button>`;
    const tiene = (t) => c.modo === 'planos' && c.planos.some(x => x.tipo === t);
    const puedeAlinear = (c.modo === 'planos' && !!c.planos[c.activo]) || c.modo === 'caja';
    const puedeInvertir = c.modo === 'planos' && !!c.planos[c.activo];
    const fila = hay && c.visible ? htmlFilaCorte() : '';
    el.innerHTML = `
        ${fila ? `<div class="vz-corte-barra vz-corte-fila">${fila}</div>` : ''}
        <div class="vz-corte-barra">
            <span class="vz-corte-tit"><i class="fa-solid fa-scissors"></i> Corte</span>
            ${b('corte-x', 'X', 'Corte X (Este): clic otra vez para quitarlo', on(tiene('x')))}
            ${b('corte-y', 'Y', 'Corte Y (Norte): clic otra vez para quitarlo', on(tiene('y')))}
            ${b('corte-z', 'Z', 'Corte Z horizontal (cota): clic otra vez para quitarlo', on(tiene('z')))}
            ${b('corte-cara', '<i class="fa-solid fa-hand-pointer"></i> Por cara', 'Clic en una cara: corte paralelo a ella', on(c.eligiendo === 'nuevo'))}
            ${b('corte-caja', '<i class="fa-solid fa-cube"></i> Caja', d.sel.length ? 'Caja de corte alrededor de lo seleccionado (+0,5 m). Clic otra vez para quitarla' : 'Caja de corte alrededor de todo lo visible. Clic otra vez para quitarla', on(c.modo === 'caja'))}
            <span class="vz-corte-sep"></span>
            ${b('corte-alinear', '<i class="fa-solid fa-ruler-combined"></i> Alinear a cara', 'Girar el corte elegido (o la caja) para que quede paralelo a la cara que cliquees', on(c.eligiendo === 'alinear'), !puedeAlinear)}
            ${b('corte-invertir', '<i class="fa-solid fa-right-left"></i>', 'Invertir el lado que se corta', '', !puedeInvertir)}
            ${b('corte-ver', `<i class="fa-solid ${hay && !c.visible ? 'fa-eye-slash' : 'fa-eye'}"></i>`, hay && !c.visible ? 'Encender el corte (tecla X)' : 'Apagar el corte sin perderlo (tecla X)', hay && !c.visible ? 'apagado' : '', !hay)}
            ${b('corte-quitar', '<i class="fa-solid fa-xmark"></i> Quitar', 'Quitar todos los cortes', '', !hay && !c.eligiendo)}
        </div>`;
}

function clicCorte(acc, btn) {
    if (!d.modelos.length) return;
    if (acc === 'corte-x' || acc === 'corte-y' || acc === 'corte-z') return corteEje(acc.slice(-1));
    if (acc === 'corte-cara') return empezarEleccion('nuevo');
    if (acc === 'corte-caja') return corteCaja();
    if (acc === 'corte-alinear') return empezarEleccion('alinear');
    if (acc === 'corte-invertir') return invertirCorte();
    if (acc === 'corte-ver') return alternarVerCorte();
    if (acc === 'corte-quitar') return quitarCortes();
    if (acc === 'corte-activo') { d.corte.activo = Number(btn.dataset.i); return aplicarCorte(); }
    if (acc === 'corte-borrar') {
        const c = d.corte;
        c.planos.splice(Number(btn.dataset.i), 1);
        if (!c.planos.length) { c.modo = null; c.activo = -1; } else c.activo = Math.min(c.activo, c.planos.length - 1);
        return aplicarCorte();
    }
    if (acc === 'corte-ajustar' && d.corte.caja) {
        const lista = d.sel.length ? d.sel : null;
        crearCaja(d.corte.caja.q, lista);
        return aplicarCorte();
    }
}

/** Entradas de la barra: 'input' (barra deslizante, en vivo) o 'change' (número escrito). */
function entradaCorte(t, final) {
    const c = d.corte;
    if (t.dataset.corteChk === 'esquina') { c.interseccion = t.checked; aplicarCorte(); return true; }
    const k = t.dataset.corteRango || (final ? t.dataset.corteInp : null);
    if (!k) return !!t.dataset.corteInp;
    const val = leerNumero(t.value);
    if (val == null) { dibujarCorte(); return true; }
    const pl = c.modo === 'planos' ? c.planos[c.activo] : null;
    if (k === 'pos' && pl) escenaDe(pl.tipo, val, pl.p);
    else if (k === 'off' && pl) pl.p.copy(pl.base).addScaledVector(pl.n, -val);
    else if (c.modo === 'caja' && c.caja) {
        const caja = c.caja;
        if (k === 'giro') {
            caja.q = new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), T.MathUtils.degToRad(val));
        } else if (k.startsWith('tam-')) {
            caja.h.setComponent(Number(k.slice(4)), Math.max(val / 2, 0.025));
        } else {
            // mín / máx en coordenadas reales (caja sin giro)
            const [lado, t2] = k.split('-');
            const e = t2 === 'x' ? 0 : t2 === 'y' ? 2 : 1;
            const lo = caja.c.clone().sub(caja.h), hi = caja.c.clone().add(caja.h);
            const a = realDe(t2, lo), b = realDe(t2, hi);
            let mn = Math.min(a, b), mx = Math.max(a, b);
            if (lado === 'min') mn = Math.min(val, mx - 0.05); else mx = Math.max(val, mn + 0.05);
            const p1 = new T.Vector3(), p2 = new T.Vector3();
            escenaDe(t2, mn, p1); escenaDe(t2, mx, p2);
            const v1 = p1.getComponent(e), v2 = p2.getComponent(e);
            caja.c.setComponent(e, (v1 + v2) / 2);
            caja.h.setComponent(e, Math.abs(v2 - v1) / 2);
        }
    } else return true;
    if (final) aplicarCorte();
    else {
        // en vivo: no se redibuja la barra (se perdería el arrastre del deslizador)
        sincronizarPlanos(); dibujarGizmo(); pedirRender();
        const n = raiz.querySelector(`[data-corte-inp="${k}"]`);
        if (n) n.value = fmtCorte(val);
    }
    return true;
}

/** Modelos nuevos o quitados: los materiales nuevos reciben el corte. */
function corteTrasCambioModelos() {
    if (!v?.corte) return;
    d.corte.ref = null;
    if (!d.modelos.length) { d.corte = corteVacio(); v.renderer.domElement.classList.remove('vz-eligiendo'); }
    aplicarCorte();
}
