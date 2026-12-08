// ============================================================
// REPORTE PDF · Logros del equipo BIM (actividades cerradas)
// (botón "Logros PDF" en la cabecera del Dashboard)
//
// Reglas (definidas con el usuario el 2026-12-08):
// - Lo ven y lo generan: admins (BIM Manager, Coordinador) y Supervisores BIM.
// - Periodo elegible: semana en curso, última semana cerrada, mes en curso
//   (por defecto), mes anterior, últimas 4 semanas (incluye la en curso),
//   desde el inicio, o rango personalizado. Hora de Lima.
// - Entra una actividad si está Cerrada, NO archivada y su fecha de cierre
//   cae dentro del periodo. Las cerradas con fecha de cierre futura (después
//   de hoy) no entran y se avisa en las notas.
// - Dentro del plazo: fecha de cierre <= fecha fin original (línea base);
//   si no hay, se usa la fecha fin. Sin ninguna de las dos: no se evalúa.
// - HH: Manpower, % del día × 9,33 h, TODO lo registrado en la actividad
//   (también lo anterior al periodo).
// - Solo datos, sin texto interpretativo. Formato 3:4 vertical (210×280 mm),
//   colores del logo: azul marino #14355B y plata #9D9FA0.
// - Páginas: portada (4 indicadores) · resumen (por grupo, por especialidad,
//   cierres por semana) · entregas con más HH (top 10) · frente contractual
//   (Eventos Compensables, Procuras, Valorizaciones) · resto de grupos
//   (máx. 15 por grupo, los de más HH, "y N más") · notas de método.
// ============================================================
import { state } from './db.js';
import { hoyLima, lunesDeSemana, sumarDias, nombreFormateado, finReferencia, TZ_PROYECTO } from './utils.js';

const HORAS_POR_100 = 9.3333;
const MAX_POR_GRUPO = 15;
const TOP_ENTREGAS = 10;

// Paleta (logo Consorcio Suyay II)
const AZUL = [20, 53, 91];        // #14355B
const PLATA = [157, 159, 160];    // #9D9FA0
const PLATA_CLARA = [232, 233, 234];
const AZUL_SUAVE = [226, 233, 242];
const TEXTO = [40, 44, 52];
const GRIS = [110, 114, 120];

const ddmm = (f) => `${f.slice(8, 10)}/${f.slice(5, 7)}`;
const ddmmaaaa = (f) => `${f.slice(8, 10)}/${f.slice(5, 7)}/${f.slice(0, 4)}`;
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fechaLarga = (f) => `${f.slice(8, 10)} de ${MESES[Number(f.slice(5, 7)) - 1]} de ${f.slice(0, 4)}`;
const miles = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const normal = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

/** jsPDF con fuentes estándar solo dibuja Latin-1: se cambian los símbolos comunes y se quita el resto. */
export function textoPDF(s) {
    return String(s == null ? '' : s)
        .replace(/[‘’‚′]/g, "'")
        .replace(/[“”„″]/g, '"')
        .replace(/[–—−]/g, '-')
        .replace(/…/g, '...')
        .replace(/[•●]/g, '·')
        .replace(/≤/g, '<=').replace(/≥/g, '>=')
        .replace(/\s+/g, ' ')
        .replace(/[^\x20-\x7E -ÿ]/g, '')
        .trim();
}

// ------------------------------------------------------------------
// PERIODOS
// ------------------------------------------------------------------
export const PERIODOS_LOGROS = [
    { clave: 'semana', texto: 'Semana en curso' },
    { clave: 'ultima', texto: 'Última semana cerrada' },
    { clave: 'mes', texto: 'Mes en curso' },
    { clave: 'mesAnterior', texto: 'Mes anterior' },
    { clave: '4sem', texto: 'Últimas 4 semanas (incluye la en curso)' },
    { clave: 'inicio', texto: 'Desde el inicio' },
    { clave: 'rango', texto: 'Rango personalizado' }
];
export const PERIODO_LOGROS_DEFECTO = 'mes';

/** Devuelve { desde, hasta } ('YYYY-MM-DD') del periodo. `hasta` nunca pasa de hoy. */
export function rangoPeriodoLogros(clave, hoy = hoyLima(), personalizado = {}) {
    const lunes = lunesDeSemana(hoy);
    const anio = Number(hoy.slice(0, 4)), mes = Number(hoy.slice(5, 7));
    switch (clave) {
        case 'semana': return { desde: lunes, hasta: hoy };
        case 'ultima': return { desde: sumarDias(lunes, -7), hasta: sumarDias(lunes, -1) };
        case 'mesAnterior': {
            const a = mes === 1 ? anio - 1 : anio, m = mes === 1 ? 12 : mes - 1;
            const desde = `${a}-${String(m).padStart(2, '0')}-01`;
            return { desde, hasta: sumarDias(`${hoy.slice(0, 7)}-01`, -1) };
        }
        case '4sem': return { desde: sumarDias(lunes, -21), hasta: hoy };
        case 'inicio': return { desde: null, hasta: hoy };
        case 'rango': {
            let { desde, hasta } = personalizado;
            if (!hasta || hasta > hoy) hasta = hoy;
            if (desde && desde > hasta) desde = hasta;
            return { desde: desde || null, hasta };
        }
        case 'mes':
        default: return { desde: `${hoy.slice(0, 7)}-01`, hasta: hoy };
    }
}

// ------------------------------------------------------------------
// CÁLCULO (lógica pura)
// ------------------------------------------------------------------
const esGrupo = (g, patron) => patron.test(normal(g));
const CONTRACTUALES = [
    { titulo: 'Eventos compensables', patron: /EVENTOS?\s+COMPENSABLE/ },
    { titulo: 'Procuras', patron: /PROCURA/ },
    { titulo: 'Valorizaciones', patron: /VALORIZACION/ }
];

/**
 * Arma los datos del reporte de logros.
 * @returns objeto con indicadores, agrupaciones y listas (ver uso en dibujarPDFLogros).
 */
export function armarLogros({ tareas, manpower, especialidades, desde, hasta, hoy = hoyLima() }) {
    const espNombre = {};
    (especialidades || []).forEach(e => espNombre[String(e.id)] = e.nombre);

    const hhPorTarea = {};
    (manpower || []).forEach(r => {
        if (r.pendiente_id == null) return;
        hhPorTarea[r.pendiente_id] = (hhPorTarea[r.pendiente_id] || 0) + (parseFloat(r.porcentaje_dia || 0) * HORAS_POR_100) / 100;
    });

    const cerradasTodas = (tareas || []).filter(t => !t.archivada_en && t.estado === 'Cerrado' && t.fecha_cierre);
    const futurasExcluidas = cerradasTodas.filter(t => t.fecha_cierre > hoy).length;

    const items = cerradasTodas
        .filter(t => t.fecha_cierre <= hoy && t.fecha_cierre <= hasta && (!desde || t.fecha_cierre >= desde))
        .map(t => {
            const ref = finReferencia(t);
            return {
                id: t.id,
                nombre: t.actividad || '(sin nombre)',
                grupo: (t.grupo && String(t.grupo).trim()) || 'SIN GRUPO',
                especialidad: espNombre[String(t.especialidad_id)] || 'GENERAL',
                cierre: t.fecha_cierre,
                hh: hhPorTarea[t.id] || 0,
                conLineaBase: !!ref,
                enPlazo: ref ? t.fecha_cierre <= ref : null
            };
        });

    const desdeReal = desde || (items.length ? items.reduce((m, i) => (i.cierre < m ? i.cierre : m), items[0].cierre) : hasta);

    const resumir = (lista) => {
        const conLB = lista.filter(i => i.conLineaBase);
        const enPlazo = conLB.filter(i => i.enPlazo).length;
        return { n: lista.length, hh: lista.reduce((s, i) => s + i.hh, 0), enPlazo, conLineaBase: conLB.length, pctPlazo: pct(enPlazo, conLB.length) };
    };
    const agrupar = (clave) => {
        const map = new Map();
        items.forEach(i => { if (!map.has(i[clave])) map.set(i[clave], []); map.get(i[clave]).push(i); });
        return [...map.entries()]
            .map(([nombre, lista]) => ({ nombre, lista, ...resumir(lista) }))
            .sort((a, b) => (a.nombre === 'SIN GRUPO') - (b.nombre === 'SIN GRUPO') || b.n - a.n || b.hh - a.hh || a.nombre.localeCompare(b.nombre, 'es'));
    };

    const porGrupo = agrupar('grupo');
    const porEspecialidad = agrupar('especialidad');

    // Cierres por semana (lunes); si son más de 16 semanas, por mes.
    const semanas = [];
    for (let l = lunesDeSemana(desdeReal); l <= hasta; l = sumarDias(l, 7)) semanas.push(l);
    let porPeriodo;
    if (semanas.length <= 16) {
        const lunesHoy = lunesDeSemana(hoy);
        porPeriodo = {
            tipo: 'semana',
            barras: semanas.map(l => ({ etiqueta: ddmm(l) + (l === lunesHoy ? '*' : ''), n: items.filter(i => lunesDeSemana(i.cierre) === l).length, enCurso: l === lunesHoy }))
        };
    } else {
        const meses = [];
        for (let m = desdeReal.slice(0, 7); m <= hasta.slice(0, 7);) {
            meses.push(m);
            const a = Number(m.slice(0, 4)), mm = Number(m.slice(5, 7));
            m = mm === 12 ? `${a + 1}-01` : `${a}-${String(mm + 1).padStart(2, '0')}`;
        }
        const mesHoy = hoy.slice(0, 7);
        porPeriodo = {
            tipo: 'mes',
            barras: meses.map(m => ({ etiqueta: `${MESES[Number(m.slice(5, 7)) - 1].slice(0, 3)} ${m.slice(2, 4)}` + (m === mesHoy ? '*' : ''), n: items.filter(i => i.cierre.slice(0, 7) === m).length, enCurso: m === mesHoy }))
        };
    }

    const topEntregas = items.filter(i => i.hh > 0).sort((a, b) => b.hh - a.hh || a.cierre.localeCompare(b.cierre)).slice(0, TOP_ENTREGAS);

    const recortar = (g) => {
        const orden = (l) => l.slice().sort((a, b) => a.cierre.localeCompare(b.cierre) || a.nombre.localeCompare(b.nombre, 'es'));
        if (g.lista.length <= MAX_POR_GRUPO) return { ...g, mostrados: orden(g.lista), ocultos: 0 };
        const top = g.lista.slice().sort((a, b) => b.hh - a.hh).slice(0, MAX_POR_GRUPO);
        return { ...g, mostrados: orden(top), ocultos: g.lista.length - MAX_POR_GRUPO };
    };

    const contractuales = CONTRACTUALES.map(c => {
        const grupos = porGrupo.filter(g => esGrupo(g.nombre, c.patron));
        const lista = grupos.flatMap(g => g.lista);
        return recortar({ nombre: c.titulo, lista, ...resumir(lista) });
    });
    const resto = porGrupo.filter(g => !CONTRACTUALES.some(c => esGrupo(g.nombre, c.patron))).map(recortar);

    const total = resumir(items);
    return {
        desde: desdeReal, hasta, hoy,
        total: { ...total, grupos: porGrupo.filter(g => g.nombre !== 'SIN GRUPO').length, especialidades: porEspecialidad.length, sinLineaBase: items.length - total.conLineaBase },
        principal: porGrupo.find(g => g.nombre !== 'SIN GRUPO') || null,
        porGrupo, porEspecialidad, porPeriodo, topEntregas, contractuales, resto, futurasExcluidas
    };
}

// ------------------------------------------------------------------
// DIBUJO (jsPDF, 210 × 280 mm vertical)
// ------------------------------------------------------------------
const HOJA = { ancho: 210, alto: 280, margen: 16 };
const ANCHO_UTIL = HOJA.ancho - 2 * HOJA.margen;
const Y_INICIO = 26;
const Y_FIN = HOJA.alto - 18;

async function cargarLogo() {
    try {
        const resp = await fetch('assets/suyay.png');
        if (!resp.ok) return null;
        const blob = await resp.blob();
        return await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => ok(null); r.readAsDataURL(blob); });
    } catch { return null; }
}

/** Dibuja el PDF y devuelve el documento jsPDF. */
export function dibujarPDFLogros(datos, { logo = null, preparadoPor = '', horaCorte = '' } = {}) {
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: 'p', unit: 'mm', format: [HOJA.ancho, HOJA.alto] });
    const M = HOJA.margen;
    const corte = ddmmaaaa(datos.hoy);
    let y = Y_INICIO;
    let seccionActual = '';

    const color = (c) => pdf.setTextColor(...c);
    const fuente = (estilo, tam) => { pdf.setFont('helvetica', estilo); pdf.setFontSize(tam); };
    const texto = (s, x, yy, opc) => pdf.text(textoPDF(s), x, yy, opc);
    const espaciado = (s, x, yy, opc = {}) => { pdf.setCharSpace(0.6); texto(s.toUpperCase(), x, yy, opc); pdf.setCharSpace(0); };
    const lineas = (s, ancho) => pdf.splitTextToSize(textoPDF(s), ancho);
    const rect = (x, yy, w, h, c, estilo = 'F') => { pdf.setFillColor(...c); pdf.rect(x, yy, w, h, estilo); };

    const cabecera = (seccion) => {
        fuente('bold', 7); color(PLATA);
        espaciado(seccion, M, 14);
        pdf.setDrawColor(...PLATA_CLARA); pdf.setLineWidth(0.3); pdf.line(M, 17, HOJA.ancho - M, 17);
    };
    const nuevaHoja = (seccion = seccionActual) => {
        pdf.addPage([HOJA.ancho, HOJA.alto], 'p');
        seccionActual = seccion;
        cabecera(seccion);
        y = Y_INICIO;
    };
    const espacio = (h) => { if (y + h > Y_FIN) nuevaHoja(); };
    const titulo = (s) => {
        fuente('bold', 17); color(AZUL);
        const ls = lineas(s, ANCHO_UTIL);
        espacio(ls.length * 7 + 4);
        pdf.text(ls, M, y + 5); y += ls.length * 7 + 5;
    };
    const subtitulo = (s, derecha = '') => {
        espacio(16);
        rect(M, y, 1.2, 6, AZUL);
        fuente('bold', 10.5); color(AZUL); texto(s, M + 4, y + 4.5);
        if (derecha) { fuente('normal', 8.5); color(GRIS); texto(derecha, HOJA.ancho - M, y + 4.5, { align: 'right' }); }
        y += 10;
    };
    const tarjetas = (lista, alto = 26) => {
        espacio(alto + 4);
        const sep = 4, w = (ANCHO_UTIL - sep * (lista.length - 1)) / lista.length;
        lista.forEach((k, i) => {
            const x = M + i * (w + sep);
            rect(x, y, w, alto, AZUL_SUAVE);
            rect(x, y, w, 1, AZUL);
            fuente('bold', 18); color(AZUL); texto(k.valor, x + 4, y + 11);
            fuente('bold', 7.5); color(TEXTO); pdf.text(lineas(k.etiqueta, w - 8), x + 4, y + 16.5);
            if (k.sub) { fuente('normal', 6.8); color(GRIS); pdf.text(lineas(k.sub, w - 8).slice(0, 1), x + 4, y + 23); }
        });
        y += alto + 6;
    };
    const barraH = (x, yy, ancho, valor, max, c = AZUL) => {
        rect(x, yy, ancho, 3.2, PLATA_CLARA);
        if (max > 0 && valor > 0) rect(x, yy, Math.max(0.8, (ancho * valor) / max), 3.2, c);
    };

    // ---------- PORTADA ----------
    rect(0, 0, HOJA.ancho, 150, AZUL);
    if (logo) {
        try {
            rect(M, 18, 52, 22, [255, 255, 255]);
            pdf.addImage(logo, 'PNG', M + 3, 21, 46, 46 * 377 / 1055);
        } catch { /* sin logo */ }
    }
    fuente('bold', 8); color(PLATA); espaciado('Gestión BIM · Hospital de Caraz', M, 62);
    fuente('bold', 30); color([255, 255, 255]); texto('Logros del equipo BIM', M, 80);
    fuente('normal', 12); color(PLATA_CLARA); texto('Actividades cerradas registradas en Control BIM', M, 90);
    fuente('bold', 12); color([255, 255, 255]); texto(`${fechaLarga(datos.desde)} al ${fechaLarga(datos.hasta)}`, M, 104);
    fuente('normal', 8); color(PLATA);
    texto('Datos de Control BIM, sin interpretación. Excluye actividades archivadas.', M, 136);

    const T = datos.total;
    const cubos = [
        { valor: miles(T.n), etiqueta: 'actividades cerradas' },
        { valor: T.pctPlazo == null ? '-' : `${T.pctPlazo} %`, etiqueta: 'cerradas dentro del plazo original' },
        { valor: miles(T.hh), etiqueta: 'horas hombre invertidas' },
        { valor: String(T.especialidades), etiqueta: 'especialidades atendidas' }
    ];
    const cw = (ANCHO_UTIL - 8) / 2;
    cubos.forEach((k, i) => {
        const x = M + (i % 2) * (cw + 8), yy = 164 + Math.floor(i / 2) * 36;
        rect(x, yy, 1.4, 26, AZUL);
        fuente('bold', 30); color(AZUL); texto(k.valor, x + 6, yy + 13);
        fuente('normal', 9.5); color(GRIS); texto(k.etiqueta, x + 6, yy + 21);
    });
    pdf.setDrawColor(...PLATA_CLARA); pdf.line(M, 246, HOJA.ancho - M, 246);
    fuente('normal', 7.5); color(GRIS);
    texto(`Preparado por ${preparadoPor || 'Coordinación BIM'} · Fuente: Control BIM Caraz · corte ${corte}${horaCorte ? ' ' + horaCorte : ''}, hora Lima`, M, 252);

    // ---------- RESUMEN ----------
    nuevaHoja('Panorama general');
    titulo('Resumen');
    const hhProm = T.n ? T.hh / T.n : 0;
    tarjetas([
        { valor: miles(T.n), etiqueta: 'Actividades cerradas', sub: `${T.grupos} grupos de trabajo` },
        { valor: miles(T.enPlazo), etiqueta: 'Dentro del plazo original', sub: T.pctPlazo == null ? 'sin línea base' : `${T.pctPlazo} % de ${T.conLineaBase} con línea base` },
        { valor: miles(T.hh), etiqueta: 'Horas hombre (Manpower)', sub: `${hhProm.toFixed(1).replace('.', ',')} HH por actividad en promedio` },
        { valor: String(T.especialidades), etiqueta: 'Especialidades atendidas', sub: datos.porEspecialidad.slice(0, 3).map(e => e.nombre).join(', ') }
    ]);

    if (!T.n) {
        fuente('normal', 10); color(GRIS); texto('No hay actividades cerradas en el periodo elegido.', M, y + 4); y += 12;
    } else {
        subtitulo('Actividades cerradas por grupo', 'act. · HH · % dentro del plazo');
        const maxG = Math.max(...datos.porGrupo.map(g => g.n));
        datos.porGrupo.forEach(g => {
            const nom = lineas(g.nombre, 74);
            const h = Math.max(7, nom.length * 3.6 + 3.4);
            espacio(h);
            fuente('normal', 8); color(TEXTO); pdf.text(nom, M, y + 3);
            barraH(M + 78, y + 0.6, 50, g.n, maxG);
            fuente('normal', 8); color(TEXTO);
            texto(`${g.n} act. · ${miles(g.hh)} HH · ${g.pctPlazo == null ? '-' : g.pctPlazo + ' %'}`, HOJA.ancho - M, y + 3, { align: 'right' });
            y += h;
        });
        y += 4;

        // Especialidad (izquierda) + cierres por semana/mes (derecha)
        const altoEsp = datos.porEspecialidad.length * 6.5 + 14;
        const altoBloque = Math.max(altoEsp, 62);
        espacio(altoBloque);
        const y0 = y;
        const mitad = (ANCHO_UTIL - 8) / 2;
        rect(M, y0, 1.2, 6, AZUL); fuente('bold', 10.5); color(AZUL); texto('Por especialidad', M + 4, y0 + 4.5);
        fuente('normal', 7); color(GRIS); texto('actividades · horas hombre', M + 4, y0 + 9);
        const maxE = Math.max(...datos.porEspecialidad.map(e => e.n));
        datos.porEspecialidad.forEach((e, i) => {
            const yy = y0 + 14 + i * 6.5;
            fuente('bold', 8); color(TEXTO); texto(e.nombre, M, yy + 2.6);
            barraH(M + 22, yy, mitad - 58, e.n, maxE);
            fuente('normal', 8); texto(`${e.n} · ${miles(e.hh)} HH`, M + mitad, yy + 2.6, { align: 'right' });
        });

        const xs = M + mitad + 8;
        const P = datos.porPeriodo;
        rect(xs, y0, 1.2, 6, AZUL); fuente('bold', 10.5); color(AZUL); texto(P.tipo === 'semana' ? 'Cierres por semana' : 'Cierres por mes', xs + 4, y0 + 4.5);
        fuente('normal', 7); color(GRIS); texto(P.tipo === 'semana' ? 'semana que inicia el lunes indicado' : 'mes de cierre', xs + 4, y0 + 9);
        const baseY = y0 + 50, altoMax = 30;
        const maxP = Math.max(1, ...P.barras.map(b => b.n));
        const paso = mitad / Math.max(1, P.barras.length);
        const anchoB = Math.min(10, paso * 0.62);
        P.barras.forEach((b, i) => {
            const cx = xs + paso * i + paso / 2;
            const h = (altoMax * b.n) / maxP;
            if (b.n > 0) rect(cx - anchoB / 2, baseY - h, anchoB, h, b.enCurso ? PLATA : AZUL);
            fuente('bold', 7); color(TEXTO); texto(String(b.n), cx, baseY - h - 1.5, { align: 'center' });
            fuente('normal', P.barras.length > 10 ? 5.5 : 6.5); color(GRIS); texto(b.etiqueta, cx, baseY + 4, { align: 'center' });
        });
        pdf.setDrawColor(...PLATA); pdf.setLineWidth(0.2); pdf.line(xs, baseY, xs + mitad, baseY);
        if (P.barras.some(b => b.enCurso)) {
            fuente('italic', 6.5); color(GRIS);
            texto(`* ${P.tipo === 'semana' ? 'Semana' : 'Mes'} en curso, con datos hasta el ${ddmmaaaa(datos.hoy)}.`, xs, baseY + 9);
        }
        y = y0 + altoBloque + 4;

        // ---------- ENTREGAS CON MÁS ESFUERZO ----------
        if (datos.topEntregas.length) {
            nuevaHoja('Entregas destacadas');
            titulo('Entregas con mayor esfuerzo');
            fuente('normal', 8.5); color(GRIS);
            texto(`Las ${datos.topEntregas.length} actividades cerradas en el periodo con más horas hombre registradas.`, M, y); y += 7;
            const cols = { act: M + 2, grupo: M + 104, esp: M + 148, hh: HOJA.ancho - M - 2 };
            rect(M, y, ANCHO_UTIL, 7, AZUL);
            fuente('bold', 7.5); color([255, 255, 255]);
            texto('ACTIVIDAD', cols.act, y + 4.8); texto('GRUPO', cols.grupo, y + 4.8); texto('ESPEC.', cols.esp, y + 4.8); texto('HH', cols.hh, y + 4.8, { align: 'right' });
            y += 7;
            datos.topEntregas.forEach((e, i) => {
                fuente('normal', 8);
                const ln = lineas(e.nombre, 98), lg = lineas(e.grupo, 42);
                const h = Math.max(ln.length, lg.length) * 3.6 + 4;
                espacio(h);
                if (i % 2) rect(M, y, ANCHO_UTIL, h, [246, 247, 248]);
                color(TEXTO); pdf.text(ln, cols.act, y + 4.3);
                fuente('normal', 7); color(GRIS); pdf.text(lg, cols.grupo, y + 4.3);
                fuente('bold', 7.5); color(TEXTO); texto(e.especialidad, cols.esp, y + 4.3);
                fuente('bold', 8.5); color(AZUL); texto(miles(e.hh), cols.hh, y + 4.3, { align: 'right' });
                y += h;
            });
            y += 6;
        }

        // ---------- LISTAS POR GRUPO ----------
        const listaGrupo = (g, conEspecialidad = true) => {
            const cab = `${g.n} cerrada${g.n === 1 ? '' : 's'} · ${g.enPlazo} en plazo · ${miles(g.hh)} HH`;
            espacio(22);
            subtitulo(g.nombre, cab);
            if (!g.n) { fuente('italic', 8); color(GRIS); texto('Sin cierres en el periodo.', M + 4, y); y += 8; return; }
            g.mostrados.forEach(i => {
                fuente('normal', 8.5);
                const nombre = conEspecialidad ? `${i.nombre} (${i.especialidad})` : i.nombre;
                const ln = lineas(nombre, ANCHO_UTIL - 58);
                const h = ln.length * 3.8 + 2.4;
                espacio(h);
                fuente('bold', 8); color(GRIS); texto(ddmm(i.cierre), M + 4, y + 3);
                fuente('normal', 8.5); color(TEXTO); pdf.text(ln, M + 18, y + 3);
                const derecha = [];
                if (i.hh >= 0.5) derecha.push(`${miles(i.hh)} HH`);
                fuente('normal', 7.5); color(GRIS);
                if (derecha.length) texto(derecha.join(''), HOJA.ancho - M, y + 3, { align: 'right' });
                if (i.enPlazo === false) {
                    fuente('italic', 7); color(PLATA);
                    texto('fuera de plazo', HOJA.ancho - M - 17, y + 3, { align: 'right' });
                }
                y += h;
            });
            if (g.ocultos) {
                fuente('italic', 7.5); color(GRIS);
                texto(`y ${g.ocultos} más (se muestran las ${MAX_POR_GRUPO} con más HH).`, M + 18, y + 3); y += 6;
            }
            y += 5;
        };

        nuevaHoja('Frente contractual y comercial');
        titulo('Eventos compensables, procuras y valorizaciones');
        datos.contractuales.forEach(g => listaGrupo(g));

        if (datos.resto.length) {
            nuevaHoja('Resto de grupos');
            titulo('Cierres por grupo');
            datos.resto.forEach(g => listaGrupo(g));
        }
    }

    // ---------- NOTAS DE MÉTODO ----------
    const notas = [
        'Incluye las actividades en estado Cerrado, no archivadas, con fecha de cierre dentro del periodo.',
        '"Dentro del plazo" compara la fecha de cierre con la fecha fin original (línea base); si no existe, con la fecha fin.' + (T.sinLineaBase ? ` ${T.sinLineaBase} actividad(es) sin fecha fin no se evalúan.` : ''),
        'Las horas hombre provienen de Manpower (% del día × 9,33 h) y suman todo lo registrado en cada actividad, incluidas las horas anteriores al periodo.',
        'En los grupos con más de 15 cierres se listan los 15 con más horas hombre.'
    ];
    if (datos.futurasExcluidas) notas.push(`${datos.futurasExcluidas} actividad(es) cerrada(s) con fecha de cierre posterior al ${ddmmaaaa(datos.hoy)} no se incluyen.`);
    fuente('normal', 7.5);
    const lineasNotas = notas.map(n => lineas('· ' + n, ANCHO_UTIL - 8));
    const altoNotas = lineasNotas.reduce((s, l) => s + l.length * 3.4 + 1, 0) + 12;
    espacio(altoNotas);
    rect(M, y, ANCHO_UTIL, altoNotas, [246, 247, 248]);
    fuente('bold', 8.5); color(AZUL); texto('Notas de método', M + 4, y + 6);
    let yn = y + 11;
    fuente('normal', 7.5); color(GRIS);
    lineasNotas.forEach(l => { pdf.text(l, M + 4, yn); yn += l.length * 3.4 + 1; });
    y += altoNotas;

    // ---------- PIES DE PÁGINA ----------
    const total = pdf.getNumberOfPages();
    for (let p = 2; p <= total; p++) {
        pdf.setPage(p);
        pdf.setDrawColor(...PLATA_CLARA); pdf.setLineWidth(0.3); pdf.line(M, HOJA.alto - 12, HOJA.ancho - M, HOJA.alto - 12);
        fuente('normal', 6.8); color(GRIS);
        texto('Consorcio Suyay II · Gestión BIM · Hospital de Caraz', M, HOJA.alto - 7.5);
        texto(`Reporte de logros · ${ddmm(datos.desde)} al ${ddmmaaaa(datos.hasta)} · corte ${corte}`, HOJA.ancho / 2 + 8, HOJA.alto - 7.5, { align: 'center' });
        texto(`${p} / ${total}`, HOJA.ancho - M, HOJA.alto - 7.5, { align: 'right' });
    }
    return pdf;
}

// ------------------------------------------------------------------
// INTERFAZ
// ------------------------------------------------------------------
/** Admins (BIM Manager, Coordinador) y Supervisores BIM. */
export const puedeVerLogros = (st = state) => !!(st.isAdmin || st.isCoordinador || st.isSupervisor);

function horaLima() {
    return new Intl.DateTimeFormat('es-PE', { timeZone: TZ_PROYECTO, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
}

function nombreUsuario() {
    const p = (state.perfilesCache || []).find(x => x.id === state.currentUser?.id);
    return p ? nombreFormateado(p) : '';
}

window.abrirLogrosPDF = function() {
    if (!puedeVerLogros()) return;
    document.getElementById('modal-logros-pdf')?.remove();
    const hoy = hoyLima();
    const opciones = PERIODOS_LOGROS.map(p => `<option value="${p.clave}" ${p.clave === PERIODO_LOGROS_DEFECTO ? 'selected' : ''}>${p.texto}</option>`).join('');
    document.body.insertAdjacentHTML('beforeend', `
        <div id="modal-logros-pdf" class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-4 border border-slate-200 dark:border-slate-700">
                <div class="flex justify-between items-center border-b border-slate-200 dark:border-slate-700 pb-2">
                    <h3 class="font-bold text-sm text-slate-800 dark:text-white">Logros del equipo BIM (PDF)</h3>
                    <button onclick="document.getElementById('modal-logros-pdf').remove()" class="text-slate-400 hover:text-slate-700 dark:hover:text-white"><i class="fa-solid fa-xmark"></i></button>
                </div>
                <form id="form-logros-pdf" class="space-y-3 text-xs">
                    <p class="text-slate-500">Actividades <b>cerradas</b> (sin archivadas) cuya fecha de cierre cae en el periodo: indicadores, cierres por grupo, especialidad y semana, frente contractual y entregas con más HH.</p>
                    <div>
                        <label class="block font-semibold text-slate-600 dark:text-slate-300 mb-1">Periodo</label>
                        <select id="logros-periodo" class="w-full border border-slate-300 dark:border-slate-600 rounded p-1.5 bg-white dark:bg-slate-700">${opciones}</select>
                    </div>
                    <div id="logros-rango" class="hidden grid grid-cols-2 gap-2">
                        <label class="block"><span class="font-semibold text-slate-600 dark:text-slate-300">Desde</span>
                            <input type="date" id="logros-desde" max="${hoy}" value="${hoy.slice(0, 7)}-01" class="w-full border border-slate-300 dark:border-slate-600 rounded p-1.5 bg-white dark:bg-slate-700"></label>
                        <label class="block"><span class="font-semibold text-slate-600 dark:text-slate-300">Hasta</span>
                            <input type="date" id="logros-hasta" max="${hoy}" value="${hoy}" class="w-full border border-slate-300 dark:border-slate-600 rounded p-1.5 bg-white dark:bg-slate-700"></label>
                    </div>
                    <p id="logros-resumen" class="text-slate-500"></p>
                    <div class="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                        <button type="button" onclick="document.getElementById('modal-logros-pdf').remove()" class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300">Cancelar</button>
                        <button type="submit" class="px-4 py-1.5 bg-sky-600 text-white font-semibold rounded hover:bg-sky-700 flex items-center gap-2"><i class="fa-solid fa-download"></i> Descargar PDF</button>
                    </div>
                </form>
            </div>
        </div>`);

    const leer = () => {
        const clave = document.getElementById('logros-periodo').value;
        document.getElementById('logros-rango').classList.toggle('hidden', clave !== 'rango');
        return rangoPeriodoLogros(clave, hoyLima(), { desde: document.getElementById('logros-desde').value, hasta: document.getElementById('logros-hasta').value });
    };
    const calcular = () => {
        const { desde, hasta } = leer();
        return armarLogros({ tareas: state.tasksTodasCache || state.tasksCache, manpower: state.manpowerCache, especialidades: state.especialidadesTodasCache, desde, hasta });
    };
    const refrescar = () => {
        const d = calcular();
        document.getElementById('logros-resumen').textContent = `${ddmmaaaa(d.desde)} al ${ddmmaaaa(d.hasta)}: ${d.total.n} actividades cerradas.`;
    };
    ['logros-periodo', 'logros-desde', 'logros-hasta'].forEach(id => document.getElementById(id).addEventListener('change', refrescar));
    refrescar();

    document.getElementById('form-logros-pdf').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.submitter;
        if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Generando…'; }
        try {
            const datos = calcular();
            const logo = await cargarLogo();
            const pdf = dibujarPDFLogros(datos, { logo, preparadoPor: nombreUsuario(), horaCorte: horaLima() });
            pdf.save(`logros-bim_${datos.desde}_${datos.hasta}.pdf`);
            document.getElementById('modal-logros-pdf')?.remove();
        } catch (err) {
            console.error('Logros PDF:', err);
            alert('No se pudo generar el PDF de logros: ' + (err?.message || err));
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-download"></i> Descargar PDF'; }
        }
    });
};
