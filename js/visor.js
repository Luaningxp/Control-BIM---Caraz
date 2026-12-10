// =====================================================================
// VISOR 3D (V1): modelos .glb exportados por el add-in de Revit "WebModelExport".
//
// Formato esperado (definido con el usuario, 2026-12-10):
//  - Un .glb por modelo, en metros, Y hacia arriba, comprimido con
//    EXT_meshopt_compression (o Draco). Coordenadas COMPARTIDAS.
//  - Nodos: raíz -> Nivel -> Categoría -> elemento (con nombre en cada nodo).
//    Cada elemento puede tener varias mallas hijas (una por material) y los
//    repetidos comparten malla.
//  - node.extras del elemento (= object.userData):
//      { id, uid, cat, fam, tipo, nivel, params: { ... } }
//  - scene.extras: { archivo, fecha_export, version_addin, parametros: [...] }
//
// Reglas del visor:
//  - Federado: varios .glb a la vez. Árbol Modelo -> Nivel -> Categoría -> elemento.
//  - Archivo local (V1): no se sube a ningún sitio. Al salir de la pestaña se
//    libera la memoria (hay que volver a abrir los archivos).
//  - Coordenadas grandes: se resta UN desplazamiento común (centro del primer
//    modelo cargado) a todos los modelos, así siguen alineados y la imagen no
//    tiembla. El panel muestra las coordenadas reales.
//  - Clic: Raycaster sobre lo visible y se sube por object.parent hasta el
//    nodo con userData.uid. Elemento = modelo + uid (dos modelos pueden repetir).
//  - Se dibuja solo cuando algo cambia (no hay bucle de animación).
//  - three.js se descarga solo al abrir esta pestaña (import map en index.html).
// =====================================================================
import { state } from './db.js';
import { escapeHtml, toast } from './utils.js';
import { colorTema } from './tema.js';

const DRACO_PATH = 'https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/libs/draco/gltf/';
const MAX_ELEMENTOS_LISTA = 300;     // elementos por categoría antes de "ver más"
const MAX_RESULTADOS_BUSQUEDA = 200;

let T = null;            // módulo three
let libs = null;         // { OrbitControls, GLTFLoader, DRACOLoader, MeshoptDecoder }
let v = null;            // motor del visor (renderer, escena, cámara...); null = liberado
let raiz = null;         // nodo DOM del visor (se conserva entre re-render de la misma pestaña)

// ---------------------------------------------------------------------
// Estado de datos (vive mientras el motor exista)
// ---------------------------------------------------------------------
function estadoVacio() {
    return {
        modelos: [],            // [{ id, archivo, bytes, ms, extras, group, niveles: Map, elementos: [], stats }]
        porObjeto: new Map(),   // Object3D (nodo del elemento) -> elemento
        offset: null,           // Vector3 restado a todos los modelos
        sel: null,              // elemento seleccionado
        filtroNivel: '',        // '' = todos
        abiertos: new Set(),    // claves del árbol expandidas
        verMas: new Map(),      // clave de categoría -> nº de elementos a mostrar
        busqueda: '',
        propBusqueda: '',
        ocultarVacios: false,
        metaAbierta: true,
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
    raiz.innerHTML = plantilla();
    container.appendChild(raiz);
    iniciarMotor();
    conectarEventos();
    dibujarArbol();
    dibujarPanel();
    dibujarMeta();
    dibujarBarra();
}

/** Libera memoria de GPU y del navegador. Se llama al salir de la pestaña. */
export function liberarVisor() {
    if (!v) { raiz = null; return; }
    d.modelos.forEach(m => liberarObjeto(m.group));
    v.selMat?.dispose();
    v.controls.dispose();
    v.ro?.disconnect();
    v.mo?.disconnect();
    v.renderer.dispose();
    v.renderer.forceContextLoss?.();
    v = null;
    raiz = null;
    d = estadoVacio();
}

async function cargarLibrerias() {
    if (T && libs) return;
    const [three, oc, gl, dr, mo] = await Promise.all([
        import('three'),
        import('three/addons/controls/OrbitControls.js'),
        import('three/addons/loaders/GLTFLoader.js'),
        import('three/addons/loaders/DRACOLoader.js'),
        import('three/addons/libs/meshopt_decoder.module.js')
    ]);
    T = three;
    libs = { OrbitControls: oc.OrbitControls, GLTFLoader: gl.GLTFLoader, DRACOLoader: dr.DRACOLoader, MeshoptDecoder: mo.MeshoptDecoder };
}

// ---------------------------------------------------------------------
// Maquetación
// ---------------------------------------------------------------------
function plantilla() {
    return `
    <div class="card p-3 mb-3">
        <div class="flex flex-wrap items-center gap-2" id="vz-barra"></div>
    </div>
    <div class="flex flex-col lg:flex-row gap-3">
        <div class="card p-3 lg:w-80 shrink-0 flex flex-col" style="max-height: calc(100vh - 190px); min-height: 320px;">
            <div class="flex items-center justify-between mb-2">
                <h3 class="text-sm font-semibold">Modelos</h3>
                <button type="button" data-acc="abrir" class="text-xs px-2 py-1 bg-sky-600 text-white rounded hover:bg-sky-700"><i class="fa-solid fa-plus"></i> Agregar .glb</button>
            </div>
            <input id="vz-buscar" type="search" class="inp text-xs mb-2" placeholder="Buscar elemento (id, familia, tipo)…">
            <div id="vz-arbol" class="text-xs overflow-auto flex-1 min-h-0 select-none"></div>
        </div>
        <div class="flex-1 min-w-0 flex flex-col gap-3">
            <div id="vz-lienzo" class="card relative overflow-hidden" style="height: calc(100vh - 190px); min-height: 360px; padding: 0;">
                <div id="vz-vacio" class="absolute inset-0 flex flex-col items-center justify-center text-center p-6 pointer-events-none">
                    <i class="fa-solid fa-cube text-4xl text-slate-300 mb-3"></i>
                    <p class="text-sm font-semibold">Arrastra aquí uno o varios archivos .glb</p>
                    <p class="text-xs text-slate-500 mt-1">o usa <b>Agregar .glb</b>. Los archivos se abren en tu navegador, no se suben a ningún sitio.</p>
                    <p class="text-xs text-slate-400 mt-1">Al salir de esta pestaña se liberan los modelos.</p>
                </div>
                <div id="vz-soltar" class="absolute inset-0 hidden items-center justify-center text-sm font-semibold pointer-events-none" style="background: var(--accent-ring); border: 2px dashed var(--accent);">Suelta los archivos .glb</div>
                <div id="vz-cargando" class="absolute top-2 left-1/2 -translate-x-1/2 hidden text-xs px-3 py-1.5 rounded shadow" style="background: var(--struct); color: var(--on-struct);"></div>
                <div class="absolute bottom-2 left-2 text-[10px] text-slate-400 pointer-events-none" id="vz-ayuda">Izq.: girar · Der.: desplazar · Rueda: acercar · Doble clic: encajar</div>
            </div>
            <div class="card p-3" id="vz-meta"></div>
        </div>
        <div class="card p-3 lg:w-80 shrink-0 overflow-auto" id="vz-panel" style="max-height: calc(100vh - 190px); min-height: 320px;"></div>
    </div>
    <input type="file" id="vz-archivo" accept=".glb" multiple class="hidden">`;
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
        <label class="text-xs flex items-center gap-1">Nivel
            <select id="vz-filtro-nivel" class="inp text-xs" style="width:auto" ${dis}>
                <option value="">Todos los niveles</option>
                ${niveles.map(n => `<option value="${escapeHtml(n)}" ${n === d.filtroNivel ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}
            </select>
        </label>
        <span class="w-px h-5 bg-slate-200 mx-1"></span>
        ${btn('encajar', 'fa-expand', 'Encajar todo', 'Ver todo lo visible')}
        ${btn('encajar-sel', 'fa-crosshairs', 'Encajar selección', 'Acercar al elemento seleccionado', d.sel ? '' : 'disabled')}
        ${btn('vista-3d', 'fa-cube', '3D', 'Vista isométrica')}
        ${btn('vista-planta', 'fa-arrow-down', 'Planta', 'Vista desde arriba')}
        ${btn('vista-frontal', 'fa-square', 'Frontal', 'Vista frontal')}
        ${btn('vista-lateral', 'fa-square-caret-right', 'Lateral', 'Vista lateral')}
        <span class="w-px h-5 bg-slate-200 mx-1"></span>
        ${btn('aislar', 'fa-eye-low-vision', 'Aislar', 'Ver solo el elemento seleccionado', d.sel ? '' : 'disabled')}
        ${btn('mostrar-todo', 'fa-eye', 'Mostrar todo', 'Mostrar todos los elementos y quitar el filtro de nivel')}`;
    el.querySelectorAll('button[disabled]').forEach(b => b.disabled = true);
}

// ---------------------------------------------------------------------
// Motor three.js
// ---------------------------------------------------------------------
function iniciarMotor() {
    const lienzo = raiz.querySelector('#vz-lienzo');
    const renderer = new T.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.touchAction = 'none';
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

    const controls = new libs.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false;
    controls.screenSpacePanning = true;
    controls.zoomToCursor = true;
    controls.addEventListener('change', pedirRender);

    const loader = new libs.GLTFLoader();
    const draco = new libs.DRACOLoader();
    draco.setDecoderPath(DRACO_PATH);
    loader.setDRACOLoader(draco);
    loader.setMeshoptDecoder(libs.MeshoptDecoder);

    const acento = new T.Color(colorTema('--accent', '#F59E0B'));
    const selMat = new T.MeshStandardMaterial({ color: acento, emissive: acento, emissiveIntensity: 0.35, roughness: 0.6, metalness: 0, side: T.DoubleSide });

    v = { renderer, scene, camera, controls, loader, modelos, selMat, raycaster: new T.Raycaster(), pendiente: false, info: { calls: 0, triangles: 0 } };

    v.ro = new ResizeObserver(() => ajustarTamano());
    v.ro.observe(lienzo);
    // Cambio de tema claro/oscuro
    v.mo = new MutationObserver(() => { aplicarFondo(); pedirRender(); });
    v.mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    aplicarFondo();
    ajustarTamano();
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
    pedirRender();
}

function pedirRender() {
    if (!v || v.pendiente) return;
    v.pendiente = true;
    requestAnimationFrame(() => {
        if (!v) return;
        v.pendiente = false;
        v.renderer.render(v.scene, v.camera);
        const calls = v.renderer.info.render.calls;
        if (calls !== v.info.calls) { v.info.calls = calls; actualizarDibujos(); }
    });
}

function actualizarDibujos() {
    const el = raiz?.querySelector('#vz-calls');
    if (el) el.textContent = v.info.calls.toLocaleString('es-PE');
}

function liberarObjeto(obj) {
    const geos = new Set(), mats = new Set();
    obj.traverse(o => {
        if (o.geometry) geos.add(o.geometry);
        const ms = o.userData?.__matOrig ?? o.material;
        (Array.isArray(ms) ? ms : [ms]).forEach(m => m && mats.add(m));
    });
    geos.forEach(g => g.dispose());
    mats.forEach(m => {
        if (m === v?.selMat) return;
        Object.values(m).forEach(x => { if (x && x.isTexture) x.dispose(); });
        m.dispose();
    });
    obj.removeFromParent();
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
    const aviso = raiz.querySelector('#vz-cargando');
    aviso.textContent = `Cargando ${file.name} (${mb(file.size)})…`;
    aviso.classList.remove('hidden');
    const t0 = performance.now();
    try {
        const buf = await file.arrayBuffer();
        const gltf = await v.loader.parseAsync(buf, '');
        if (!v) return;
        const ms = performance.now() - t0;
        registrarModelo(gltf, file, ms);
    } catch (e) {
        console.error(e);
        toast(`No se pudo abrir ${file.name}: ${e?.message || e}`);
    } finally {
        aviso?.classList.add('hidden');
    }
}

function registrarModelo(gltf, file, ms) {
    const group = gltf.scene;
    const id = d.sigId++;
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

    const modelo = { id, archivo: file.name, bytes: file.size, ms, extras, group, niveles: new Map(), elementos: [], stats: {} };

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

    const categorias = new Set();
    modelo.niveles.forEach(cats => cats.forEach((_, c) => categorias.add(c)));
    modelo.stats = { elementos: modelo.elementos.length, niveles: modelo.niveles.size, categorias: categorias.size, mallas, unicas: geosUnicas.size, triangulos: Math.round(triangulos) };

    if (!modelo.elementos.length) toast(`${file.name}: no se encontraron elementos con "uid". ¿Es un archivo de WebModelExport?`);

    d.modelos.push(modelo);
    d.abiertos.add(`m${id}`);
    aplicarVisibilidad();
    raiz.querySelector('#vz-vacio')?.classList.add('hidden');
    if (d.modelos.length === 1) vistaPredefinida('3d'); else pedirRender();
    dibujarBarra();
    dibujarArbol();
    dibujarMeta();
}

function quitarModelo(id) {
    const m = d.modelos.find(x => x.id === id);
    if (!m) return;
    if (d.sel?.modelo === m) deseleccionar();
    m.elementos.forEach(el => d.porObjeto.delete(el.obj));
    liberarObjeto(m.group);
    d.modelos = d.modelos.filter(x => x !== m);
    if (!d.modelos.length) {
        d.offset = null;
        d.filtroNivel = '';
        raiz.querySelector('#vz-vacio')?.classList.remove('hidden');
    } else if (d.filtroNivel && !nivelesGlobales().includes(d.filtroNivel)) {
        d.filtroNivel = '';
        aplicarVisibilidad();
    }
    pedirRender();
    dibujarBarra(); dibujarArbol(); dibujarPanel(); dibujarMeta();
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

function aplicarVisibilidad() {
    d.modelos.forEach(m => m.elementos.forEach(el => { el.obj.visible = el.userVis && pasaFiltro(el); }));
    if (d.sel && !d.sel.obj.visible) deseleccionar();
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
function dibujarArbol() {
    const cont = raiz?.querySelector('#vz-arbol');
    if (!cont) return;
    const sc = cont.scrollTop;
    if (!d.modelos.length) {
        cont.innerHTML = '<p class="text-slate-400 p-2">Sin modelos abiertos.</p>';
        return;
    }
    if (d.busqueda.trim()) { cont.innerHTML = htmlBusqueda(); cont.scrollTop = 0; return; }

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
    const sel = d.sel === el;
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
function seleccionar(el, { encajarSel = false, desdeArbol = false } = {}) {
    if (d.sel === el && !encajarSel) return;
    deseleccionar(false);
    if (!el) { dibujarPanel(); dibujarArbol(); dibujarBarra(); pedirRender(); return; }
    d.sel = el;
    el.obj.traverse(o => {
        if (!o.isMesh) return;
        o.userData.__matOrig = o.material;
        o.material = Array.isArray(o.material) ? o.material.map(() => v.selMat) : v.selMat;
    });
    if (!desdeArbol) {
        // abrir su rama en el árbol
        const km = `m${el.modelo.id}`;
        d.abiertos.add(km); d.abiertos.add(`${km}|${el.nivel}`); d.abiertos.add(`${km}|${el.nivel}|${el.cat}`);
        const kc = `${km}|${el.nivel}|${el.cat}`;
        const lista = el.modelo.niveles.get(el.nivel)?.get(el.cat) || [];
        const pos = lista.indexOf(el);
        if (pos >= (d.verMas.get(kc) || MAX_ELEMENTOS_LISTA)) d.verMas.set(kc, pos + 1);
    }
    if (encajarSel) encajar([el]);
    pedirRender();
    dibujarPanel();
    dibujarArbol();
    dibujarBarra();
    if (!desdeArbol) {
        const fila = raiz.querySelector(`#vz-arbol [data-el="${CSS.escape(el.key)}"]`);
        fila?.scrollIntoView({ block: 'nearest' });
    }
}

function deseleccionar(redibujar = true) {
    const el = d.sel;
    if (el) {
        el.obj.traverse(o => {
            if (o.isMesh && o.userData.__matOrig) { o.material = o.userData.__matOrig; delete o.userData.__matOrig; }
        });
    }
    d.sel = null;
    if (redibujar) { pedirRender(); dibujarPanel(); dibujarArbol(); dibujarBarra(); }
}

function elementoDeObjeto(o) {
    while (o && o !== v.modelos) {
        if (o.userData && o.userData.uid != null && d.porObjeto.has(o)) return d.porObjeto.get(o);
        o = o.parent;
    }
    return null;
}

function esVisible(o) {
    while (o && o !== v.modelos) { if (!o.visible) return false; o = o.parent; }
    return true;
}

function elegirEnPantalla(ev) {
    const r = v.renderer.domElement.getBoundingClientRect();
    const p = new T.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    v.raycaster.setFromCamera(p, v.camera);
    const hits = v.raycaster.intersectObject(v.modelos, true);
    for (const h of hits) {
        if (!esVisible(h.object)) continue;
        const el = elementoDeObjeto(h.object);
        if (el) return el;
    }
    return null;
}

// ---------------------------------------------------------------------
// Cámara
// ---------------------------------------------------------------------
function cajaVisible(lista) {
    const caja = new T.Box3();
    (lista || d.modelos.flatMap(m => m.elementos).filter(el => el.obj.visible)).forEach(el => { if (el.caja && !el.caja.isEmpty()) caja.union(el.caja); });
    if (caja.isEmpty()) d.modelos.forEach(m => caja.expandByObject(m.group));
    return caja;
}

function encajar(lista, dir = null) {
    if (!v) return;
    const caja = cajaVisible(lista);
    if (caja.isEmpty()) return;
    const centro = caja.getCenter(new T.Vector3());
    const radio = Math.max(caja.getSize(new T.Vector3()).length() / 2, 0.5);
    const fov = T.MathUtils.degToRad(v.camera.fov);
    const dist = radio / Math.sin(Math.min(fov, fov * v.camera.aspect) / 2) * 1.05;
    const direccion = dir ? dir.clone().normalize() : v.camera.position.clone().sub(v.controls.target).normalize();
    if (!isFinite(direccion.x) || direccion.lengthSq() === 0) direccion.set(1, 0.8, 1).normalize();
    v.camera.position.copy(centro).addScaledVector(direccion, dist);
    v.camera.near = Math.max(dist / 2000, 0.01);
    v.camera.far = dist + radio * 20;
    v.camera.updateProjectionMatrix();
    v.controls.target.copy(centro);
    v.controls.update();
    pedirRender();
}

function vistaPredefinida(tipo) {
    const dirs = {
        '3d': new T.Vector3(1, 0.8, 1),
        'planta': new T.Vector3(0, 1, 0.0001),
        'frontal': new T.Vector3(0, 0, 1),
        'lateral': new T.Vector3(1, 0, 0)
    };
    encajar(null, dirs[tipo]);
}

// ---------------------------------------------------------------------
// Panel de propiedades
// ---------------------------------------------------------------------
function dibujarPanel() {
    const cont = raiz?.querySelector('#vz-panel');
    if (!cont) return;
    const el = d.sel;
    if (!el) {
        cont.innerHTML = `<h3 class="text-sm font-semibold mb-2">Propiedades</h3>
            <p class="text-xs text-slate-400">${d.modelos.length ? 'Haz clic en un elemento del modelo o del árbol para ver sus propiedades.' : 'Abre un modelo para empezar.'}</p>`;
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
    const filtrados = params.filter(([k, val]) => {
        const vacio = val == null || String(val).trim() === '';
        if (d.ocultarVacios && vacio) return false;
        return !q || k.toLowerCase().includes(q) || String(val ?? '').toLowerCase().includes(q);
    });

    cont.innerHTML = `
        <div class="flex items-start justify-between gap-2 mb-2">
            <h3 class="text-sm font-semibold break-words">${escapeHtml(el.etiqueta)}</h3>
            <button type="button" class="text-slate-400 hover:text-slate-700" title="Quitar selección" data-acc="deseleccionar"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <table class="w-full text-xs mb-3"><tbody>
            ${filaDato('Modelo', el.modelo.archivo)}
            ${filaDato('Id', u.id)}
            ${filaDato('UID', u.uid)}
            ${filaDato('Categoría', u.cat ?? el.cat)}
            ${filaDato('Familia', u.fam)}
            ${filaDato('Tipo', u.tipo)}
            ${filaDato('Nivel', u.nivel ?? el.nivel)}
            ${centro ? filaDato('Este (m)', fmt(centro.x)) + filaDato('Norte (m)', fmt(-centro.z)) + filaDato('Cota (m)', fmt(centro.y)) : ''}
        </tbody></table>
        <div class="flex items-center justify-between mb-1">
            <h4 class="text-xs font-semibold">Parámetros <span class="text-slate-400 font-normal">(${filtrados.length}${filtrados.length !== params.length ? ` de ${params.length}` : ''})</span></h4>
            <label class="text-[11px] flex items-center gap-1"><input type="checkbox" id="vz-ocultar-vacios" ${d.ocultarVacios ? 'checked' : ''}> Ocultar vacíos</label>
        </div>
        <input id="vz-prop-buscar" type="search" class="inp text-xs mb-2" placeholder="Filtrar parámetros…" value="${escapeHtml(d.propBusqueda)}">
        ${params.length ? `<table class="w-full text-xs"><tbody>${filtrados.map(([k, val]) => filaDato(k, val)).join('')}</tbody></table>`
            : '<p class="text-xs text-slate-400">Este elemento no trae parámetros.</p>'}`;
}

// ---------------------------------------------------------------------
// Metadatos (scene.extras + datos calculados)
// ---------------------------------------------------------------------
const CLAVES_CONOCIDAS = ['archivo', 'fecha_export', 'version_addin', 'parametros'];

function fechaLegible(s) {
    if (!s) return '';
    const f = new Date(s);
    if (isNaN(f)) return String(s);
    return f.toLocaleString('es-PE', { timeZone: 'America/Lima', dateStyle: 'short', timeStyle: 'short' });
}

function dibujarMeta() {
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
            <td class="py-1 pr-2 break-all">${escapeHtml(x.archivo ?? '—')}</td>
            <td class="py-1 pr-2 whitespace-nowrap">${escapeHtml(fechaLegible(x.fecha_export) || '—')}</td>
            <td class="py-1 pr-2">${escapeHtml(x.version_addin ?? '—')}</td>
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
            <span class="text-xs text-slate-500">${d.modelos.length} modelo(s) · ${n(tot.el)} elementos · ${n(tot.tri)} triángulos · ${mb(tot.bytes)} · <span title="Llamadas de dibujo por cuadro (rendimiento)">dibujos: <span id="vz-calls">${n(v?.info.calls)}</span></span></span>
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

    // Clic vs arrastre en el lienzo
    let abajo = null;
    canvas.addEventListener('pointerdown', e => { abajo = { x: e.clientX, y: e.clientY, b: e.button }; });
    canvas.addEventListener('pointerup', e => {
        if (!abajo || abajo.b !== 0) { abajo = null; return; }
        const mov = Math.hypot(e.clientX - abajo.x, e.clientY - abajo.y);
        abajo = null;
        if (mov > 4 || !d.modelos.length) return;
        const el = elegirEnPantalla(e);
        if (el) seleccionar(el); else deseleccionar();
    });
    canvas.addEventListener('dblclick', e => {
        const el = elegirEnPantalla(e);
        if (el) seleccionar(el, { encajarSel: true }); else encajar(null);
    });

    // Botones (delegación)
    raiz.addEventListener('click', e => {
        const b = e.target.closest('[data-acc]');
        if (b && raiz.contains(b)) {
            const acc = b.dataset.acc;
            if (acc === 'abrir') return archivo.click();
            if (acc === 'encajar') return encajar(null);
            if (acc === 'encajar-sel') return d.sel && encajar([d.sel]);
            if (acc.startsWith('vista-')) return vistaPredefinida(acc.slice(6));
            if (acc === 'aislar') return d.sel && aislar([d.sel]);
            if (acc === 'aislar-k') { e.stopPropagation(); return aislar(elementosDe(b.dataset.k)); }
            if (acc === 'mostrar-todo') return mostrarTodo();
            if (acc === 'quitar') { e.stopPropagation(); return quitarModelo(Number(b.dataset.id)); }
            if (acc === 'toggle') {
                const k = b.dataset.k;
                d.abiertos.has(k) ? d.abiertos.delete(k) : d.abiertos.add(k);
                return dibujarArbol();
            }
            if (acc === 'ver-mas') { const k = b.dataset.k; d.verMas.set(k, (d.verMas.get(k) || MAX_ELEMENTOS_LISTA) + MAX_ELEMENTOS_LISTA); return dibujarArbol(); }
            if (acc === 'deseleccionar') return deseleccionar();
            if (acc === 'copiar') { navigator.clipboard?.writeText(b.dataset.v).then(() => toast('Copiado'), () => toast('No se pudo copiar')); return; }
            if (acc === 'meta') { d.metaAbierta = !d.metaAbierta; return dibujarMeta(); }
            return;
        }
        // Clic en un elemento del árbol (fuera de su casilla)
        const filaEl = e.target.closest('[data-el]');
        if (filaEl && !e.target.matches('input')) {
            const el = buscarElemento(filaEl.dataset.el);
            if (el) seleccionar(el, { desdeArbol: true });
        }
    });
    raiz.querySelector('#vz-arbol').addEventListener('dblclick', e => {
        const filaEl = e.target.closest('[data-el]');
        if (!filaEl || e.target.matches('input')) return;
        const el = buscarElemento(filaEl.dataset.el);
        if (el) { if (!el.obj.visible) toast('El elemento está oculto'); seleccionar(el, { encajarSel: true, desdeArbol: true }); }
    });

    raiz.addEventListener('change', e => {
        const t = e.target;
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
        } else if (t.id === 'vz-ocultar-vacios') {
            d.ocultarVacios = t.checked; dibujarPanel();
        }
    });

    let tBusq = null;
    raiz.addEventListener('input', e => {
        const t = e.target;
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
    encajar(lista.filter(el => el.obj.visible).length ? lista.filter(el => el.obj.visible) : null);
}

function mostrarTodo() {
    d.modelos.forEach(m => m.elementos.forEach(el => { el.userVis = true; }));
    d.filtroNivel = '';
    aplicarVisibilidad();
    dibujarBarra();
    dibujarArbol();
}
