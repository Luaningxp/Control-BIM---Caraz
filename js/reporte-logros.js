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
// - Formato y presentación del reporte de referencia
//   logros-bim-cerradas_2026-12-08.pdf (fuente Inter en assets/fonts),
//   sin la parte interpretativa. Páginas: portada (4 indicadores) · resumen
//   ejecutivo (por grupo, por especialidad, cierres por semana) · grupo
//   principal (indicadores, especialidades, top 10 entregas por HH) · frente
//   contractual (Eventos Compensables, Procuras, Valorizaciones) · otros
//   grupos (máx. 15 por grupo, los de más HH, "y N más") · notas de método.
// ============================================================
import { state } from './db.js';
import { hoyLima, lunesDeSemana, sumarDias, nombreFormateado, finReferencia, TZ_PROYECTO } from './utils.js';

const HORAS_POR_100 = 9.3333;
const MAX_POR_GRUPO = 15;
const TOP_ENTREGAS = 10;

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
        principal: (() => {
            const g = porGrupo.find(x => x.nombre !== 'SIN GRUPO');
            if (!g) return null;
            const map = new Map();
            g.lista.forEach(i => { if (!map.has(i.especialidad)) map.set(i.especialidad, []); map.get(i.especialidad).push(i); });
            const porEspecialidad = [...map.entries()].map(([nombre, l]) => ({ nombre, ...resumir(l) })).sort((a, b) => b.n - a.n || b.hh - a.hh);
            const top = g.lista.filter(i => i.hh > 0).sort((a, b) => b.hh - a.hh).slice(0, TOP_ENTREGAS);
            return { ...g, porEspecialidad, top };
        })(),
        porGrupo, porEspecialidad, porPeriodo, topEntregas, contractuales, resto, futurasExcluidas
    };
}

// ------------------------------------------------------------------
// DIBUJO (jsPDF, 210 × 280 mm vertical) · mismo formato que el reporte
// de referencia logros-bim-cerradas_2026-12-08.pdf (fuente Inter, tarjetas,
// cabecera con logo, portada blanca + franja azul marino).
// ------------------------------------------------------------------
const HOJA = { ancho: 210, alto: 280, margen: 15 };
const ANCHO_UTIL = HOJA.ancho - 2 * HOJA.margen;
const Y_FIN = HOJA.alto - 20;
const LOGO_PROP = 377 / 1055; // alto / ancho de assets/suyay.png

// Paleta del reporte de referencia
const C = {
    navy: [20, 53, 91], navyD: [11, 34, 64], navy2: [61, 102, 148], navyT: [230, 236, 243],
    silver: [157, 159, 160], silverL: [218, 220, 222], bg: [245, 246, 248],
    ink: [26, 34, 48], mut: [92, 102, 117], blanco: [255, 255, 255],
    lineaPortada: [102, 121, 144] // blanco al 35 % sobre azul marino
};

const FUENTES = [
    ['Inter-Regular.ttf', 'Inter', 'normal'],
    ['Inter-Light.ttf', 'Inter', 'light'],
    ['Inter-SemiBold.ttf', 'Inter', 'semibold'],
    ['Inter-Bold.ttf', 'Inter', 'bold'],
    ['InterDisplay-Bold.ttf', 'InterDisplay', 'bold'],
    ['InterDisplay-ExtraBold.ttf', 'InterDisplay', 'extrabold']
];
let fuentesCache = null;

async function aBase64(resp) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
}

/** Descarga (una vez) las fuentes Inter de assets/fonts. Si fallan, el PDF sale en Helvetica. */
export async function cargarRecursosLogros() {
    const logo = await (async () => {
        try {
            const r = await fetch('assets/suyay.png');
            if (!r.ok) return null;
            return 'data:image/png;base64,' + await aBase64(r);
        } catch { return null; }
    })();
    if (!fuentesCache) {
        try {
            fuentesCache = await Promise.all(FUENTES.map(async ([archivo, familia, estilo]) => {
                const r = await fetch('assets/fonts/' + archivo);
                if (!r.ok) throw new Error(archivo);
                return { archivo, familia, estilo, b64: await aBase64(r) };
            }));
        } catch (e) { console.warn('Logros PDF: sin fuentes Inter', e); fuentesCache = null; }
    }
    return { logo, fuentes: fuentesCache };
}

const nombreGrupo = (g) => {
    if (!g || g === 'SIN GRUPO') return 'Sin grupo asignado';
    if (g !== g.toUpperCase()) return g;
    const s = g.toLowerCase().replace(/^./, c => c.toUpperCase());
    return s.replace(/\brfcs\b/g, 'RFCs').replace(/\brfc\b/g, 'RFC').replace(/\bnods\b/g, 'NODs').replace(/\bbim\b/g, 'BIM')
        .replace(/\bot\b/g, 'OT').replace(/\bec\b/g, 'EC').replace(/\banin\b/g, 'ANIN').replace(/\btdr\b/g, 'TDR').replace(/\b(\d)d\b/g, '$1D');
};
const nombreEsp = (e) => (e === 'GENERAL' ? 'General' : e);
const nombreItem = (i) => (i.especialidad && i.especialidad !== 'GENERAL' ? `${i.nombre} (${i.especialidad})` : i.nombre);
const HH_DESTACADAS = 20; // en las listas se escribe "· N HH" si la actividad llega a estas horas

/** Dibuja el PDF y devuelve el documento jsPDF. */
export function dibujarPDFLogros(datos, { logo = null, fuentes = null, preparadoPor = '', horaCorte = '' } = {}) {
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: 'p', unit: 'mm', format: [HOJA.ancho, HOJA.alto] });
    const M = HOJA.margen, W = HOJA.ancho;
    const corte = ddmmaaaa(datos.hoy);
    const T = datos.total;

    let conInter = false;
    if (fuentes) {
        try {
            fuentes.forEach(f => { pdf.addFileToVFS(f.archivo, f.b64); pdf.addFont(f.archivo, f.familia, f.estilo); });
            conInter = true;
        } catch (e) { console.warn('Logros PDF: fuentes no válidas', e); }
    }
    const fuente = (peso, tam) => {
        if (conInter) {
            const mapa = { normal: ['Inter', 'normal'], light: ['Inter', 'light'], semibold: ['Inter', 'semibold'], bold: ['Inter', 'bold'], display: ['InterDisplay', 'bold'], displayXB: ['InterDisplay', 'extrabold'] };
            const [fam, est] = mapa[peso] || mapa.normal;
            pdf.setFont(fam, est);
        } else {
            pdf.setFont('helvetica', ['bold', 'semibold', 'display', 'displayXB'].includes(peso) ? 'bold' : 'normal');
        }
        pdf.setFontSize(tam);
    };
    const color = (c) => pdf.setTextColor(...c);
    const relleno = (c) => pdf.setFillColor(...c);
    const trazo = (c, w) => { pdf.setDrawColor(...c); pdf.setLineWidth(w); };
    const txt = (s, x, y, opc) => pdf.text(textoPDF(s), x, y, opc);
    const ancho = (s) => pdf.getTextWidth(textoPDF(s));
    const partir = (s, w) => pdf.splitTextToSize(textoPDF(s), w);
    const espaciado = (s, x, y, cs = 0.55) => { pdf.setCharSpace(cs); txt(String(s).toUpperCase(), x, y); pdf.setCharSpace(0); };
    const rect = (x, y, w, h, c) => { relleno(c); pdf.rect(x, y, w, h, 'F'); };
    const pastilla = (s, xDer, yBase, { fondo = C.navyT, texto = C.navy, borde = null, tam = 7.2, peso = 'bold' } = {}) => {
        fuente(peso, tam);
        const w = ancho(s) + 5, h = tam * 0.3528 + 2;
        const x = xDer - w, y = yBase - h + 1.3;
        if (borde) { trazo(borde, 0.25); relleno(C.blanco); pdf.roundedRect(x, y, w, h, h / 2, h / 2, 'FD'); }
        else { relleno(fondo); pdf.roundedRect(x, y, w, h, h / 2, h / 2, 'F'); }
        color(texto); txt(s, x + 2.5, yBase);
        return w;
    };

    // ---------------- Cabecera y pie ----------------
    let y = 0;
    const nuevaHoja = (kicker, titulo) => {
        pdf.addPage([HOJA.ancho, HOJA.alto], 'p');
        fuente('bold', 7.4); color(C.silver); espaciado(kicker, M, 19);
        fuente('display', 19);
        const ls = partir(titulo, 128);
        color(C.navy); pdf.text(ls, M, 27.5, { lineHeightFactor: 1.15 });
        const finTitulo = 27.5 + (ls.length - 1) * 7.7;
        if (logo) { try { const lw = 36; pdf.addImage(logo, 'PNG', W - M - lw, finTitulo - lw * LOGO_PROP + 1.2, lw, lw * LOGO_PROP); } catch { /* sin logo */ } }
        const yLinea = finTitulo + 3.4;
        trazo(C.navy, 0.5); pdf.line(M, yLinea, W - M, yLinea);
        y = yLinea + 6;
    };
    const continuar = (kicker, titulo) => nuevaHoja(kicker, titulo + ' (continuación)');

    // ---------------- Bloques ----------------
    const kpis = (lista) => {
        const sep = 4, w = (ANCHO_UTIL - sep * (lista.length - 1)) / lista.length, h = 25;
        lista.forEach((k, i) => {
            const x = M + i * (w + sep);
            rect(x, y, w, h, C.bg); rect(x, y, w, 1.2, C.navy);
            fuente('display', 20); color(C.navy); txt(k.valor, x + 4, y + 10.5);
            fuente('semibold', 7.8); color(C.ink); const l1 = partir(k.etiqueta, w - 8).slice(0, 2); pdf.text(l1, x + 4, y + 15.3);
            if (k.sub) { fuente('normal', 6.9); color(C.mut); pdf.text(partir(k.sub, w - 8).slice(0, 2), x + 4, y + 15.3 + l1.length * 3.2 + 0.4); }
        });
        y += h + 5;
    };
    const marcoTarjeta = (x, y0, w, h) => { trazo(C.silverL, 0.3); relleno(C.blanco); pdf.roundedRect(x, y0, w, h, 2, 2, 'FD'); };
    const cabTarjeta = (x, y0, w, titulo, nota, pill) => {
        fuente('bold', 9.6); color(C.navy);
        const anchoPill = pill ? (fuente('bold', 7.2), ancho(pill) + 9) : 0;
        fuente('bold', 9.6);
        const lt = partir(titulo, w - 9 - anchoPill);
        pdf.text(lt, x + 4.5, y0 + 7.2);
        if (pill) pastilla(pill, x + w - 4.5, y0 + 7.2);
        let yy = y0 + 7.2 + (lt.length - 1) * 4.2;
        if (nota) { fuente('normal', 7.4); color(C.mut); const ln = partir(nota, w - 9); pdf.text(ln, x + 4.5, yy + 4.2); yy += ln.length * 3.2 + 1; }
        return yy + 3.5;
    };
    const barras = (x, y0, w, filas, { etiquetaW, valorW, valor }) => {
        const max = Math.max(1, ...filas.map(f => f.n));
        let yy = y0;
        filas.forEach(f => {
            fuente('normal', 7.9); color(C.ink);
            let et = textoPDF(f.etiqueta);
            while (ancho(et) > etiquetaW - 2 && et.length > 4) et = et.slice(0, -2);
            if (et !== textoPDF(f.etiqueta)) et = et.replace(/\s*$/, '') + '...';
            pdf.text(et, x, yy + 2.6);
            const xb = x + etiquetaW, wb = w - etiquetaW - valorW - 2;
            rect(xb, yy, wb, 3.4, C.bg);
            if (f.n > 0) { relleno(C.navy); pdf.roundedRect(xb, yy, Math.max(0.9, (wb * f.n) / max), 3.4, 0.6, 0.6, 'F'); }
            valor(f, x + w, yy + 2.6);
            yy += 5.4;
        });
        return yy;
    };
    const valorDoble = (fuerte, suave) => (f, xd, yb) => {
        fuente('normal', 7.6); color(C.mut);
        const s2 = suave(f).trim(); const w2 = ancho(s2) + 1.2;
        txt(s2, xd, yb, { align: 'right' });
        fuente('bold', 7.6); color(C.ink); txt(fuerte(f), xd - w2, yb, { align: 'right' });
    };

    /** Lista de actividades dentro de una tarjeta; se parte entre hojas si no cabe. */
    const tarjetaLista = (g, { kicker, tituloHoja, nota = '', pill, x = M, w = ANCHO_UTIL, soloMedir = false }) => {
        const filas = g.mostrados.map(i => {
            fuente('normal', 8.1);
            let t = nombreItem(i);
            if (i.hh >= HH_DESTACADAS) t += ` · ${miles(i.hh)} HH`;
            const tagW = i.enPlazo === false ? 22 : 0;
            const ls = partir(t, w - 9 - 12 - tagW);
            return { i, ls, h: ls.length * 3.5 + 3 };
        });
        const altoCab = (() => { fuente('bold', 9.6); return 7.2 + 3.5 + (nota ? (fuente('normal', 7.4), partir(nota, w - 9).length * 3.2 + 1) : 0) + 1.5; })();
        const altoPie = g.ocultos ? 6 : 0;
        const total = altoCab + filas.reduce((s, f) => s + f.h, 0) + altoPie + 3;
        if (soloMedir) return total;

        let idx = 0, primera = true;
        while (idx < filas.length || primera) {
            if (y + altoCab + (filas[idx]?.h || 0) + 6 > Y_FIN) { continuar(kicker, tituloHoja); }
            const y0 = y;
            let disponible = Y_FIN - y0;
            let usadas = altoCab, fin = idx;
            while (fin < filas.length && usadas + filas[fin].h + 3 <= disponible) { usadas += filas[fin].h; fin++; }
            const esUltimo = fin >= filas.length;
            const alto = usadas + (esUltimo ? altoPie : 0) + 3;
            marcoTarjeta(x, y0, w, alto);
            let yy = cabTarjeta(x, y0, w, nombreGrupo(g.nombre) + (primera ? '' : ' (cont.)'), primera ? nota : '', pill) + 0.5;
            for (let k = idx; k < fin; k++) {
                const f = filas[k];
                fuente('bold', 7.4); color(C.navy); txt(ddmm(f.i.cierre), x + 4.5, yy + 3.3);
                fuente('normal', 8.1); color(C.ink); pdf.text(f.ls, x + 16.5, yy + 3.3);
                if (f.i.enPlazo === false) pastilla('fuera de plazo', x + w - 4.5, yy + 3.2, { borde: C.silver, texto: C.mut, tam: 6.2, peso: 'normal' });
                if (k < fin - 1 || (esUltimo && g.ocultos)) { trazo(C.silverL, 0.2); pdf.line(x + 4.5, yy + f.h, x + w - 4.5, yy + f.h); }
                yy += f.h;
            }
            if (esUltimo && g.ocultos) { fuente('normal', 7.2); color(C.mut); txt(`y ${g.ocultos} más (se muestran las ${MAX_POR_GRUPO} con más horas hombre).`, x + 16.5, yy + 4); }
            y = y0 + alto + 4.5;
            idx = fin; primera = false;
            if (idx === 0 && filas.length) idx = 1; // evita bucle si una fila no cabe en una hoja vacía
        }
        return total;
    };

    // ================= PORTADA =================
    const yBanda = 88;
    if (logo) { try { const lw = 120; pdf.addImage(logo, 'PNG', (W - lw) / 2, (yBanda - lw * LOGO_PROP) / 2, lw, lw * LOGO_PROP); } catch { /* sin logo */ } }
    rect(0, yBanda, W, HOJA.alto - yBanda, C.navy);
    rect(M, yBanda - 1.2, ANCHO_UTIL * 0.3, 1.2, C.silver);
    rect(M + ANCHO_UTIL * 0.3, yBanda - 1.2, ANCHO_UTIL * 0.7, 1.2, C.navy);
    fuente('semibold', 8.6); color(C.silverL); espaciado('Gestión BIM · Hospital de Caraz', M, yBanda + 23, 0.9);
    fuente('displayXB', 36); color(C.blanco); txt('Logros del equipo BIM', M, yBanda + 39);
    fuente('light', 13.5); color([232, 237, 243]); txt('Actividades cerradas registradas en Control BIM', M, yBanda + 48);
    rect(M, yBanda + 56, 1.2, 6, C.silver);
    fuente('semibold', 10.5); color(C.blanco); txt(`${fechaLarga(datos.desde)} al ${fechaLarga(datos.hasta)}`, M + 4.5, yBanda + 60.4);

    const P = datos.principal;
    const cubos = [
        { valor: miles(T.n), etiqueta: 'actividades cerradas' },
        { valor: T.pctPlazo == null ? '-' : `${T.pctPlazo} %`, etiqueta: 'cerradas dentro del plazo original' },
        { valor: miles(T.hh), etiqueta: 'horas hombre invertidas' },
        P ? { valor: miles(P.n), etiqueta: `cierres en ${nombreGrupo(P.nombre)}` } : { valor: String(T.especialidades), etiqueta: 'especialidades atendidas' }
    ];
    const cw = (ANCHO_UTIL - 5) / 2;
    cubos.forEach((k, i) => {
        const x = M + (i % 2) * (cw + 5), yy = 206 + Math.floor(i / 2) * 25;
        trazo(C.lineaPortada, 0.4); pdf.line(x, yy, x + cw, yy);
        fuente('display', 27); color(C.blanco); txt(k.valor, x, yy + 12.5);
        fuente('normal', 8.6); color(C.silverL); txt(k.etiqueta, x, yy + 18.5);
    });
    fuente('normal', 7.2); color(C.silverL);
    txt(`Preparado por ${preparadoPor || 'Coordinación BIM'} · Fuente: Control BIM Caraz (Supabase), corte ${corte}${horaCorte ? ' ' + horaCorte : ''}, hora Lima`, M, 268);

    // ================= RESUMEN EJECUTIVO =================
    nuevaHoja('Panorama general', 'Resumen ejecutivo');
    const hhProm = T.n ? T.hh / T.n : 0;
    kpis([
        { valor: miles(T.n), etiqueta: 'Actividades cerradas', sub: `${T.grupos} grupos de trabajo` },
        { valor: miles(T.enPlazo), etiqueta: 'Dentro del plazo original', sub: T.pctPlazo == null ? 'sin línea base' : `${T.pctPlazo} % del total` },
        { valor: miles(T.hh), etiqueta: 'Horas hombre', sub: `Manpower · ${Math.round(hhProm)} HH por actividad` },
        { valor: String(T.especialidades), etiqueta: 'Especialidades atendidas', sub: datos.porEspecialidad.slice(0, 3).map(e => nombreEsp(e.nombre)).join(', ') + (datos.porEspecialidad.length ? ' lideran' : '') }
    ]);

    if (!T.n) {
        fuente('normal', 10); color(C.mut); txt('No hay actividades cerradas en el periodo elegido.', M, y + 4);
    } else {
        // Por grupo
        const filasG = datos.porGrupo.map(g => ({ ...g, etiqueta: nombreGrupo(g.nombre) }));
        const altoG = 16 + filasG.length * 5.4 + 2;
        marcoTarjeta(M, y, ANCHO_UTIL, altoG);
        let yy = cabTarjeta(M, y, ANCHO_UTIL, 'Actividades cerradas por grupo', 'Número de actividades · horas hombre registradas · % dentro del plazo');
        barras(M + 4.5, yy, ANCHO_UTIL - 9, filasG, {
            etiquetaW: 60, valorW: 44,
            valor: valorDoble(f => `${f.n} act.`, f => ` · ${miles(f.hh)} HH · ${f.pctPlazo == null ? '-' : f.pctPlazo + ' %'}`)
        });
        y += altoG + 4.5;

        // Especialidad + cierres por semana
        const filasE = datos.porEspecialidad.map(e => ({ ...e, etiqueta: nombreEsp(e.nombre) }));
        const mitad = (ANCHO_UTIL - 4.5) / 2;
        const altoB = Math.max(16 + filasE.length * 5.4 + 2, 74);
        if (y + altoB > Y_FIN) nuevaHoja('Panorama general', 'Resumen ejecutivo (continuación)');
        marcoTarjeta(M, y, mitad, altoB);
        yy = cabTarjeta(M, y, mitad, 'Por especialidad', 'Actividades · horas hombre');
        barras(M + 4.5, yy, mitad - 9, filasE, { etiquetaW: 15, valorW: 20, valor: valorDoble(f => `${f.n}`, f => ` · ${miles(f.hh)} HH`) });

        const xs = M + mitad + 4.5;
        const PP = datos.porPeriodo;
        marcoTarjeta(xs, y, mitad, altoB);
        yy = cabTarjeta(xs, y, mitad, PP.tipo === 'semana' ? 'Cierres por semana' : 'Cierres por mes', PP.tipo === 'semana' ? 'Semana que inicia el lunes indicado' : 'Mes de la fecha de cierre');
        const baseY = y + altoB - 14, altoMax = baseY - yy - 6;
        const maxP = Math.max(1, ...PP.barras.map(b => b.n));
        const xi = xs + 4.5, wi = mitad - 9;
        const paso = wi / Math.max(1, PP.barras.length), anchoB = Math.min(7.5, paso * 0.62);
        PP.barras.forEach((b, i) => {
            const cx = xi + paso * i + paso / 2, h = (altoMax * b.n) / maxP;
            if (b.n > 0) { relleno(C.navy); pdf.roundedRect(cx - anchoB / 2, baseY - h, anchoB, h, 0.8, 0.8, 'F'); rect(cx - anchoB / 2, baseY - Math.min(h, 1), anchoB, Math.min(h, 1), C.navy); }
            fuente('bold', 7.4); color(C.ink); txt(String(b.n), cx, baseY - h - 1.4, { align: 'center' });
            fuente('normal', PP.barras.length > 10 ? 5.4 : 6.6); color(C.mut); txt(b.etiqueta, cx, baseY + 3.8, { align: 'center' });
        });
        trazo(C.silver, 0.3); pdf.line(xi, baseY, xi + wi, baseY);
        if (PP.barras.some(b => b.enCurso)) { fuente('normal', 6.6); color(C.mut); txt(`* ${PP.tipo === 'semana' ? 'Semana' : 'Mes'} en curso, con datos hasta el ${ddmmaaaa(datos.hoy)}.`, xi, baseY + 9); }
        y += altoB + 4.5;

        // ================= GRUPO PRINCIPAL =================
        if (P) {
            const kick = `Grupo principal · ${pct(P.n, T.n)} % de los cierres`;
            const tit = nombreGrupo(P.nombre);
            nuevaHoja(kick, tit);
            kpis([
                { valor: miles(P.n), etiqueta: 'Actividades cerradas' },
                { valor: miles(P.hh), etiqueta: 'Horas hombre' },
                { valor: P.pctPlazo == null ? '-' : `${P.pctPlazo} %`, etiqueta: 'Dentro del plazo original' }
            ]);
            // Especialidades dentro del grupo
            const espG = P.porEspecialidad.map(e => ({ ...e, etiqueta: nombreEsp(e.nombre) }));
            const altoEG = 16 + espG.length * 5.4 + 2;
            marcoTarjeta(M, y, ANCHO_UTIL, altoEG);
            yy = cabTarjeta(M, y, ANCHO_UTIL, 'Cierres por especialidad', 'Actividades · horas hombre · % dentro del plazo');
            barras(M + 4.5, yy, ANCHO_UTIL - 9, espG, { etiquetaW: 22, valorW: 44, valor: valorDoble(f => `${f.n} act.`, f => ` · ${miles(f.hh)} HH · ${f.pctPlazo == null ? '-' : f.pctPlazo + ' %'}`) });
            y += altoEG + 4.5;

            // Entregas con mayor esfuerzo (tabla)
            if (P.top.length) {
                fuente('normal', 8.2);
                const filasT = P.top.map(e => { const ls = partir(e.nombre, ANCHO_UTIL - 9 - 50); return { e, ls, h: ls.length * 3.5 + 3.4 }; });
                const altoT = 13 + 7 + filasT.reduce((s, f) => s + f.h, 0) + 3;
                if (y + altoT > Y_FIN) nuevaHoja(kick, tit + ' (continuación)');
                marcoTarjeta(M, y, ANCHO_UTIL, altoT);
                yy = cabTarjeta(M, y, ANCHO_UTIL, 'Entregas con mayor esfuerzo') + 1;
                const xA = M + 4.5, xE = W - M - 4.5 - 42, xH = W - M - 4.5;
                fuente('semibold', 6.8); color(C.mut);
                espaciado('Actividad', xA, yy + 3, 0.35); espaciado('Especialidad', xE, yy + 3, 0.35);
                pdf.setCharSpace(0.35); txt('HH', xH, yy + 3, { align: 'right' }); pdf.setCharSpace(0);
                trazo(C.navy, 0.4); pdf.line(xA, yy + 5, xH, yy + 5);
                yy += 5;
                filasT.forEach((f, k) => {
                    fuente('normal', 8.2); color(C.ink); pdf.text(f.ls, xA, yy + 4);
                    fuente('normal', 8.2); txt(nombreEsp(f.e.especialidad), xE, yy + 4);
                    fuente('bold', 8.2); txt(miles(f.e.hh), xH, yy + 4, { align: 'right' });
                    if (k < filasT.length - 1) { trazo(C.silverL, 0.2); pdf.line(xA, yy + f.h, xH, yy + f.h); }
                    yy += f.h;
                });
                y += altoT + 4.5;
            }
        }

        // ================= FRENTE CONTRACTUAL =================
        const kickC = 'Frente contractual y comercial', titC = 'Eventos compensables, procuras y valorizaciones';
        nuevaHoja(kickC, titC);
        const pillDe = (g) => `${g.n} cerrada${g.n === 1 ? '' : 's'} · ${g.enPlazo} en plazo`;
        const pillCorta = (g) => `${g.n} · ${miles(g.hh)} HH`;
        const [ec, procuras, valoriz] = datos.contractuales;
        const vacio = (g) => ({ ...g, mostrados: g.mostrados || [], ocultos: g.ocultos || 0 });
        const listaOVacia = (g, opc) => {
            if (g.n) return tarjetaLista(vacio(g), opc);
            const h = 18; if (y + h > Y_FIN) continuar(kickC, titC);
            marcoTarjeta(opc.x || M, y, opc.w || ANCHO_UTIL, h);
            const yy2 = cabTarjeta(opc.x || M, y, opc.w || ANCHO_UTIL, g.nombre, '', opc.pill);
            fuente('normal', 7.8); color(C.mut); txt('Sin cierres en el periodo.', (opc.x || M) + 4.5, yy2 + 3);
            y += h + 4.5; return h;
        };
        listaOVacia(ec, { kicker: kickC, tituloHoja: titC, nota: 'Actividades del grupo Eventos compensables cerradas en el periodo.', pill: pillDe(ec) });

        // Procuras y Valorizaciones lado a lado si caben; si no, una debajo de otra
        const mitadC = (ANCHO_UTIL - 4.5) / 2;
        const hP = procuras.n ? tarjetaLista(vacio(procuras), { kicker: kickC, tituloHoja: titC, pill: pillCorta(procuras), w: mitadC, soloMedir: true }) : 18;
        const hV = valoriz.n ? tarjetaLista(vacio(valoriz), { kicker: kickC, tituloHoja: titC, pill: pillCorta(valoriz), w: mitadC, soloMedir: true }) : 18;
        const hMax = Math.max(hP, hV);
        if (hMax <= Y_FIN - 26 - 6) {
            if (y + hMax > Y_FIN) continuar(kickC, titC);
            const y0 = y;
            listaOVacia(procuras, { kicker: kickC, tituloHoja: titC, pill: pillCorta(procuras), x: M, w: mitadC });
            const yP = y; y = y0;
            listaOVacia(valoriz, { kicker: kickC, tituloHoja: titC, pill: pillCorta(valoriz), x: M + mitadC + 4.5, w: mitadC });
            y = Math.max(y, yP);
        } else {
            listaOVacia(procuras, { kicker: kickC, tituloHoja: titC, pill: pillCorta(procuras) });
            listaOVacia(valoriz, { kicker: kickC, tituloHoja: titC, pill: pillCorta(valoriz) });
        }

        // ================= RESTO DE GRUPOS =================
        const resto = datos.resto.filter(g => !P || g.nombre !== P.nombre);
        if (resto.length) {
            const kickR = 'Soporte a obra y gestión de la información', titR = 'Otros grupos de trabajo';
            nuevaHoja(kickR, titR);
            resto.forEach(g => tarjetaLista(g, { kicker: kickR, tituloHoja: titR, pill: pillCorta(g) }));
        }
    }

    // ================= NOTAS DE MÉTODO =================
    const notas = 'Incluye las actividades en estado Cerrado no archivadas, con fecha de cierre dentro del periodo. '
        + '"Dentro del plazo" compara la fecha de cierre con la fecha fin original (línea base); si no existe, con la fecha fin.'
        + (T.sinLineaBase ? ` ${T.sinLineaBase} actividad(es) sin fecha fin no se evalúan.` : '')
        + ' Las horas hombre provienen de Manpower (% del día × 9,33 h) y suman lo registrado en cada actividad, incluidas las horas anteriores al periodo.'
        + ` En las listas se indican las horas de las actividades con ${HH_DESTACADAS} HH o más; en los grupos con más de ${MAX_POR_GRUPO} cierres se listan los ${MAX_POR_GRUPO} con más horas.`
        + (datos.futurasExcluidas ? ` ${datos.futurasExcluidas} actividad(es) con fecha de cierre posterior al ${ddmmaaaa(datos.hoy)} no se incluyen.` : '');
    fuente('normal', 7.6);
    const lnNotas = partir(notas, ANCHO_UTIL - 9);
    const altoN = 11 + lnNotas.length * 3.3 + 3;
    if (y + altoN > Y_FIN) nuevaHoja('Notas', 'Notas de método');
    relleno(C.bg); pdf.roundedRect(M, y, ANCHO_UTIL, altoN, 2, 2, 'F');
    fuente('bold', 8.6); color(C.navy); txt('Notas de método', M + 4.5, y + 6.5);
    fuente('normal', 7.6); color(C.mut); pdf.text(lnNotas, M + 4.5, y + 11.5);

    // ================= PIES DE PÁGINA =================
    const total = pdf.getNumberOfPages();
    for (let p = 2; p <= total; p++) {
        pdf.setPage(p);
        trazo(C.silverL, 0.25); pdf.line(M, HOJA.alto - 12, W - M, HOJA.alto - 12);
        fuente('normal', 6.8); color(C.silver);
        txt('Consorcio Suyay II · Gestión BIM · Hospital de Caraz', M, HOJA.alto - 8);
        txt(`Reporte de logros · corte ${corte}`, W / 2 + 10, HOJA.alto - 8, { align: 'center' });
        fuente('bold', 7); color(C.navy); txt(String(p), W - M, HOJA.alto - 8, { align: 'right' });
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
            const { logo, fuentes } = await cargarRecursosLogros();
            const pdf = dibujarPDFLogros(datos, { logo, fuentes, preparadoPor: nombreUsuario(), horaCorte: horaLima() });
            pdf.save(`logros-bim_${datos.desde}_${datos.hasta}.pdf`);
            document.getElementById('modal-logros-pdf')?.remove();
        } catch (err) {
            console.error('Logros PDF:', err);
            alert('No se pudo generar el PDF de logros: ' + (err?.message || err));
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-download"></i> Descargar PDF'; }
        }
    });
};
