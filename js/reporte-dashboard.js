// ============================================================
// REPORTE PDF · Dashboard completo en un solo archivo
// (botón "Exportar PDF" en la cabecera del Dashboard)
//
// Reglas:
// - Imprime el Dashboard TAL CUAL se ve en la web: mismas secciones, mismo
//   orden, mismas cifras (se dibuja con el mismo código de js/dashboard.js).
// - A4 horizontal. Tema claro u oscuro a elección del usuario (por defecto el
//   que está usando); al terminar la pantalla vuelve a su tema.
// - Sin controles: los filtros activos salen escritos como texto. Las listas
//   (En espera, Estancadas, Desempeño) salen completas, sin scroll.
// - El flujo sale dos veces: por grupo y por especialidad.
// - Ninguna sección se corta si cabe en una hoja. Si una sección es más alta
//   que una hoja, se corta entre filas de tabla y la tabla repite su cabecera.
// - Encabezado y pie de página en cada hoja (fecha de corte en hora Lima,
//   "Página X de Y").
// ============================================================
import { state } from './db.js';
import { renderDashboard } from './dashboard.js';
import { aplicarTemaCharts, colorTema } from './tema.js';
import { hoyLima, lunesDeSemana, sumarDias, nombreFormateado, TZ_PROYECTO } from './utils.js';
import { semanaISO } from './reporte-modeladores.js';

// Geometría de la hoja (mm) · A4 horizontal
const HOJA = { ancho: 297, alto: 210, margen: 10, cabecera: 9, pie: 7 };
// Ancho en píxeles con que se dibuja el Dashboard para el PDF (escritorio)
const ANCHO_PX = 1280;
const ESCALA = 2;          // resolución de captura
const SEPARACION_PX = 12;  // espacio entre secciones dentro de una hoja

const ddmm = (f) => `${f.slice(8, 10)}/${f.slice(5, 7)}`;
const ddmmaaaa = (f) => `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}`;

function horaLima() {
    return new Intl.DateTimeFormat('es-PE', { timeZone: TZ_PROYECTO, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
}

function nombreUsuario() {
    const p = (state.perfilesCache || []).find(x => x.id === state.currentUser?.id);
    return p ? nombreFormateado(p) : (state.currentUser?.email || '');
}

// ------------------------------------------------------------------
// DIÁLOGO
// ------------------------------------------------------------------
window.abrirExportarDashboardPDF = function() {
    document.getElementById('modal-export-dashboard')?.remove();
    const oscuro = document.documentElement.classList.contains('dark');
    const opcion = (valor, texto, icono, marcado) => `
        <label class="flex-1 flex items-center gap-2 border border-slate-300 dark:border-slate-600 rounded p-2 cursor-pointer has-[:checked]:border-sky-600 has-[:checked]:bg-sky-50">
            <input type="radio" name="exp-dash-tema" value="${valor}" ${marcado ? 'checked' : ''}>
            <i class="fa-solid ${icono} text-slate-500"></i>
            <span class="font-semibold text-slate-700">${texto}</span>
        </label>`;
    document.body.insertAdjacentHTML('beforeend', `
        <div id="modal-export-dashboard" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-4 border border-slate-200 dark:border-slate-700">
                <div class="flex justify-between items-center border-b border-slate-200 dark:border-slate-700 pb-2">
                    <h3 class="font-bold text-sm text-slate-800 dark:text-white">Exportar Dashboard a PDF</h3>
                    <button onclick="document.getElementById('modal-export-dashboard').remove()" class="text-slate-400 hover:text-slate-700 dark:hover:text-white"><i class="fa-solid fa-xmark"></i></button>
                </div>
                <form id="form-export-dashboard" class="space-y-3 text-xs">
                    <p class="text-slate-500">Se imprime todo el Dashboard tal como se ve, en hojas <b>A4 horizontal</b>, con los filtros que tienes elegidos. El flujo sale por grupo y por especialidad.</p>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Colores</label>
                        <div class="flex gap-2">
                            ${opcion('claro', 'Modo claro', 'fa-sun', !oscuro)}
                            ${opcion('oscuro', 'Modo oscuro', 'fa-moon', oscuro)}
                        </div>
                    </div>
                    <div class="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                        <button type="button" onclick="document.getElementById('modal-export-dashboard').remove()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="submit" id="btn-generar-pdf-dashboard" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700 flex items-center gap-2">
                            <i class="fa-solid fa-download"></i> Descargar PDF
                        </button>
                    </div>
                </form>
            </div>
        </div>`);
    document.getElementById('form-export-dashboard').addEventListener('submit', async (e) => {
        e.preventDefault();
        const tema = document.querySelector('input[name="exp-dash-tema"]:checked')?.value || 'claro';
        document.getElementById('modal-export-dashboard')?.remove();
        await generarPDFDashboard(tema);
    });
};

// ------------------------------------------------------------------
// GENERACIÓN
// ------------------------------------------------------------------
function mostrarAviso() {
    document.getElementById('aviso-pdf-dashboard')?.remove();
    document.body.insertAdjacentHTML('beforeend', `
        <div id="aviso-pdf-dashboard" class="fixed inset-0 z-[60] flex items-center justify-center" style="background: var(--bg-body);">
            <div class="text-sm font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2">
                <i class="fa-solid fa-spinner fa-spin"></i> Generando PDF del Dashboard…
            </div>
        </div>`);
}

const esperarFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

/**
 * Agrupa las secciones: un título suelto (h3/h4) viaja con la sección que lo sigue.
 * @returns [{ elementos: [HTMLElement] }]
 */
function unidadesDe(contenedor) {
    const hijos = [...contenedor.children].filter(el => el.offsetHeight > 0);
    const unidades = [];
    let pendiente = [];
    hijos.forEach(el => {
        pendiente.push(el);
        if (!/^H[1-6]$/.test(el.tagName)) { unidades.push(pendiente); pendiente = []; }
    });
    if (pendiente.length) unidades.push(pendiente);
    return unidades;
}

/**
 * Puntos de corte permitidos (px, relativos al bloque): alturas que no atraviesan
 * ninguna fila de tabla, texto, gráfica ni tarjeta (sin tabla) en todo el ancho.
 */
function cortesDe(el) {
    const top = el.getBoundingClientRect().top;
    const rect = n => { const r = n.getBoundingClientRect(); return { a: r.top - top, b: r.bottom - top }; };
    const atomicos = [...el.querySelectorAll('tr, .chart-box, p, h3, h4, h5, li, span, .card, [class*="rounded"]')]
        .filter(n => n.offsetHeight > 0 && !n.querySelector('table'))
        .map(rect);
    const candidatos = new Set(atomicos.map(r => Math.round(r.b)));
    el.querySelectorAll('tr').forEach(tr => candidatos.add(Math.round(rect(tr).a)));
    return [...candidatos]
        .filter(c => c > 0 && !atomicos.some(r => r.a < c - 1 && r.b > c + 1))
        .sort((a, b) => a - b);
}

/** Cabecera de la tabla que contiene la posición y (px relativos al bloque), para repetirla. */
function cabeceraEn(el, y) {
    const caja = el.getBoundingClientRect();
    const top = caja.top;
    for (const tabla of el.querySelectorAll('table')) {
        const r = tabla.getBoundingClientRect();
        const thead = tabla.querySelector('thead');
        if (!thead) continue;
        if (y > r.top - top && y < r.bottom - top) {
            const rt = thead.getBoundingClientRect();
            return { y: rt.top - top, alto: rt.height, x: rt.left - caja.left, ancho: rt.width };
        }
    }
    return null;
}

/** Recorta un trozo vertical del canvas capturado (en px CSS) como imagen JPEG. */
function recorte(canvas, y, alto) {
    const c = document.createElement('canvas');
    c.width = canvas.width;
    c.height = Math.max(1, Math.round(alto * ESCALA));
    c.getContext('2d').drawImage(canvas, 0, Math.round(y * ESCALA), canvas.width, c.height, 0, 0, canvas.width, c.height);
    return c.toDataURL('image/jpeg', 0.92);
}

function hexARgb(color) {
    const m = /^#?([0-9a-f]{6})$/i.exec((color || '').trim());
    if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
    const r = /rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(color || '');
    return r ? [Number(r[1]), Number(r[2]), Number(r[3])] : [255, 255, 255];
}

async function generarPDFDashboard(tema) {
    const html = document.documentElement;
    const eraOscuro = html.classList.contains('dark');
    const scrollY = window.scrollY;
    const vista = document.getElementById('view-container');
    const Chart = window.Chart;
    const prevAnim = Chart.defaults.animation;
    const prevDpr = Chart.defaults.devicePixelRatio;
    let escenario = null;

    mostrarAviso();
    try {
        // 1. Tema elegido y gráficas sin animación, a doble resolución
        html.classList.toggle('dark', tema === 'oscuro');
        aplicarTemaCharts();
        Chart.defaults.animation = false;
        Chart.defaults.devicePixelRatio = ESCALA;

        const fondo = colorTema('--bg-body', tema === 'oscuro' ? '#060A11' : '#FAF9F5');
        const textoColor = colorTema('--chart-text', '#56627A');
        const acento = colorTema('--accent', '#F59E0B');
        const borde = colorTema('--border-card', '#E4E0D5');

        // 2. Dashboard en modo PDF, fuera de pantalla y con ancho de escritorio
        if (vista) vista.innerHTML = ''; // evita ids repetidos de las gráficas
        escenario = document.createElement('div');
        escenario.id = 'pdf-dashboard-escenario';
        escenario.style.cssText = `position:absolute; left:-${ANCHO_PX + 200}px; top:0; width:${ANCHO_PX}px; padding:16px; background:${fondo}; box-sizing:border-box;`;
        document.body.appendChild(escenario);

        const hoy = hoyLima();
        const lunes = lunesDeSemana(hoy);
        const semana = `S${String(semanaISO(lunes)).padStart(2, '0')}`;
        const corte = `Corte: ${ddmmaaaa(hoy)} ${horaLima()} (hora Lima)`;
        const usuario = nombreUsuario();
        // html2canvas dibuja el texto unos px más abajo: holgura para títulos sueltos
        const holgura = document.createElement('style');
        holgura.textContent = '#pdf-dashboard-escenario > h4, #pdf-dashboard-escenario > div:first-child { padding-bottom: 6px; }';
        document.head.appendChild(holgura);
        escenario._holgura = holgura;
        renderDashboard(escenario, {
            pdf: true,
            encabezado: `${corte} · Semana ${semana} (${ddmm(lunes)} al ${ddmm(sumarDias(lunes, 6))})${usuario ? ` · Generado por: ${usuario}` : ''}`
        });
        if (document.fonts?.ready) await document.fonts.ready;
        await esperarFrame();

        // 3. Captura de cada sección
        const unidades = [];
        for (const grupo of unidadesDe(escenario)) {
            const bloques = [];
            for (const el of grupo) {
                const canvas = await window.html2canvas(el, {
                    scale: ESCALA, backgroundColor: fondo, useCORS: true, logging: false, windowWidth: ANCHO_PX + 400,
                    // html2canvas dibuja el texto unos px más abajo que el navegador:
                    // - Tailwind pone img {display:block} y eso le hace medir mal la línea base.
                    // - En textos recortados (.truncate) la parte baja de las letras quedaba fuera:
                    //   se amplía la zona visible hacia abajo sin mover nada (padding y margen negativo).
                    onclone: doc => {
                        const st = doc.createElement('style');
                        st.textContent = 'img { display: inline-block !important; } .truncate { padding-bottom: 4px !important; margin-bottom: -4px !important; }';
                        doc.head.appendChild(st);
                    }
                });
                bloques.push({ el, canvas, alto: el.getBoundingClientRect().height, cortes: cortesDe(el) });
            }
            unidades.push(bloques);
        }

        // 4. Paginación (en px CSS del escenario)
        const anchoUtil = HOJA.ancho - 2 * HOJA.margen;
        const mmPorPx = anchoUtil / (ANCHO_PX - 32);
        const yInicio = HOJA.margen + HOJA.cabecera;
        const altoUtilPx = (HOJA.alto - yInicio - HOJA.margen - HOJA.pie) / mmPorPx;

        const hojas = [[]];   // cada hoja: [{ img, y (px en hoja), alto }]
        let cursor = 0;
        const nuevaHoja = () => { hojas.push([]); cursor = 0; };
        const colocar = (img, alto) => { hojas[hojas.length - 1].push({ img, y: cursor, alto }); cursor += alto + SEPARACION_PX; };

        for (const bloques of unidades) {
            const altoUnidad = bloques.reduce((s, b) => s + b.alto, 0) + SEPARACION_PX * (bloques.length - 1);
            const resto = altoUtilPx - cursor;
            if (altoUnidad <= resto) {
                bloques.forEach(b => colocar(recorte(b.canvas, 0, b.alto), b.alto));
                continue;
            }
            // No cabe en lo que queda: hoja nueva, salvo que sea más alta que una hoja
            // y quede bastante espacio (entonces empieza aquí y se corta entre filas).
            if (cursor > 0 && (altoUnidad <= altoUtilPx || resto < altoUtilPx * 0.35)) nuevaHoja();
            for (const b of bloques) {
                let y = 0;
                let cabecera = null;
                while (y < b.alto - 1) {
                    let disponible = altoUtilPx - cursor;
                    const altoCab = cabecera ? cabecera.alto : 0;
                    if (b.alto - y + altoCab <= disponible) {
                        if (cabecera) colocarConCabecera(b, cabecera, y, b.alto - y);
                        else colocar(recorte(b.canvas, y, b.alto - y), b.alto - y);
                        break;
                    }
                    // Último corte permitido que entra en la hoja
                    const limite = y + disponible - altoCab;
                    let corte = [...b.cortes].reverse().find(c => c > y + 20 && c <= limite);
                    if (!corte) {
                        if (cursor > 0) { nuevaHoja(); continue; }
                        corte = Math.min(b.alto, limite); // sin corte posible: se corta a la medida
                    }
                    if (cabecera) colocarConCabecera(b, cabecera, y, corte - y);
                    else colocar(recorte(b.canvas, y, corte - y), corte - y);
                    // La tabla que continúa repite su cabecera en la hoja siguiente
                    cabecera = cabeceraEn(b.el, corte + 1);
                    if (cabecera && cabecera.y + cabecera.alto > corte) cabecera = null;
                    y = corte;
                    nuevaHoja();
                }
            }
        }
        function colocarConCabecera(b, cab, y, alto) {
            const c = document.createElement('canvas');
            c.width = b.canvas.width;
            c.height = Math.round((cab.alto + alto) * ESCALA);
            const ctx = c.getContext('2d');
            // Solo el ancho de la tabla: lo que está a su lado no se repite
            ctx.fillStyle = fondo;
            ctx.fillRect(0, 0, c.width, Math.round(cab.alto * ESCALA));
            const sx = Math.round(cab.x * ESCALA), sw = Math.round(cab.ancho * ESCALA), sh = Math.round(cab.alto * ESCALA);
            ctx.drawImage(b.canvas, sx, Math.round(cab.y * ESCALA), sw, sh, sx, 0, sw, sh);
            ctx.drawImage(b.canvas, 0, Math.round(y * ESCALA), c.width, Math.round(alto * ESCALA), 0, Math.round(cab.alto * ESCALA), c.width, Math.round(alto * ESCALA));
            colocar(c.toDataURL('image/jpeg', 0.92), cab.alto + alto);
        }
        while (hojas.length > 1 && !hojas[hojas.length - 1].length) hojas.pop();

        // 5. PDF
        const { jsPDF } = window.jspdf;
        const pdf = new jsPDF('l', 'mm', 'a4');
        const [fr, fg, fb] = hexARgb(fondo);
        const [tr, tg, tb] = hexARgb(textoColor);
        const [ar, ag, ab] = hexARgb(acento);
        const [br, bg, bb] = hexARgb(borde);
        hojas.forEach((items, i) => {
            if (i > 0) pdf.addPage('a4', 'l');
            pdf.setFillColor(fr, fg, fb);
            pdf.rect(0, 0, HOJA.ancho, HOJA.alto, 'F');
            // Encabezado
            pdf.setTextColor(tr, tg, tb);
            pdf.setFont('helvetica', 'bold'); pdf.setFontSize(10);
            pdf.text('Dashboard de Control BIM', HOJA.margen, HOJA.margen + 3);
            pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8);
            pdf.text(`${corte} · Semana ${semana}`, HOJA.ancho - HOJA.margen, HOJA.margen + 3, { align: 'right' });
            pdf.setDrawColor(ar, ag, ab); pdf.setLineWidth(0.6);
            pdf.line(HOJA.margen, HOJA.margen + 5.5, HOJA.ancho - HOJA.margen, HOJA.margen + 5.5);
            // Contenido
            items.forEach(it => {
                pdf.addImage(it.img, 'JPEG', HOJA.margen, yInicio + it.y * mmPorPx, anchoUtil, it.alto * mmPorPx);
            });
            // Pie
            const yPie = HOJA.alto - HOJA.margen;
            pdf.setDrawColor(br, bg, bb); pdf.setLineWidth(0.2);
            pdf.line(HOJA.margen, yPie - 4, HOJA.ancho - HOJA.margen, yPie - 4);
            pdf.setFontSize(7);
            pdf.text(`Control BIM · Caraz${usuario ? ` · Generado por: ${usuario}` : ''}`, HOJA.margen, yPie);
            pdf.text(`Página ${i + 1} de ${hojas.length}`, HOJA.ancho - HOJA.margen, yPie, { align: 'right' });
        });
        pdf.save(`Dashboard_BIM_${semana}_${hoy}.pdf`);
    } catch (error) {
        console.error('Error al generar el PDF del Dashboard:', error);
        alert('Hubo un error al generar el PDF del Dashboard. Revisa la consola.');
    } finally {
        // 6. Todo vuelve como estaba
        escenario?._holgura?.remove();
        escenario?.remove();
        html.classList.toggle('dark', eraOscuro);
        Chart.defaults.animation = prevAnim;
        Chart.defaults.devicePixelRatio = prevDpr;
        aplicarTemaCharts();
        window.renderView();
        document.getElementById('aviso-pdf-dashboard')?.remove();
        window.scrollTo(0, scrollY);
    }
}
