// ============================================================
// REPORTE PDF · Actividades planificadas / proyectadas por modelador y semana
// (botón en Recursos > "Riesgo por modelador", para presentar a residencia)
//
// Reglas:
// - Filas: todos los modeladores. Columnas: `atras` semanas cerradas (lun–dom)
//   + la semana en curso + `adelante` semanas futuras (hora Lima).
//   Periodos: Historial (4/8/12 atrás), Proyección (2/4/6/8 adelante),
//   Ventana (4 atrás + 4 adelante).
// - Una actividad aparece en una semana si su rango [inicio, fin] toca algún
//   día laborable del modelador en esa semana. Inicio = fecha_inicio_programado
//   o, si no hay, la fecha de creación (Lima). Fin = fecha fin vigente; si la
//   actividad está Cerrada con fecha de cierre, el rango se corta en el cierre
//   (no aparece en semanas posteriores a su cierre). Sin fecha fin = no entra.
// - Semanas futuras: solo actividades abiertas (No iniciado, En proceso, En espera).
// - Vencidas abiertas (fin vigente < hoy): aparecen en la semana en curso con la
//   marca "vencida"; no se proyectan hacia adelante.
// - En la semana en curso y futuras, las actividades En espera llevan "en espera".
// - Semana futura sin actividades (y con días laborables) = "Libre".
// - Pico WIP: en semanas futuras, si en algún día laborable el modelador tiene
//   más actividades en paralelo que el límite WIP de modelador, se muestra
//   "pico N en paralelo" en naranja.
// - Se incluye si el modelador es responsable o recurso de la actividad.
// - Se excluyen canceladas/anuladas. Las archivadas no llegan (tasksCache).
// - Roster: si no tiene ningún día laborable en la semana, la celda dice "Descanso".
// - Sin riesgo, horas ni respaldo: es un resumen para residencia.
// ============================================================
import { hoyLima, lunesDeSemana, sumarDias, nombreFormateado, TZ_PROYECTO } from './utils.js';

const fmtFechaLima = new Intl.DateTimeFormat('en-CA', { timeZone: TZ_PROYECTO, year: 'numeric', month: '2-digit', day: '2-digit' });
const fechaLima = (ts) => ts ? fmtFechaLima.format(new Date(ts)) : null;

/** Número de semana ISO 8601 de una fecha 'YYYY-MM-DD'. */
export function semanaISO(fechaStr) {
    const d = new Date(fechaStr + 'T00:00:00Z');
    const dow = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dow);
    const inicioAnio = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil(((d - inicioAnio) / 86400000 + 1) / 7);
}

const ddmm = (f) => `${f.slice(8, 10)}/${f.slice(5, 7)}`;

/** Opciones del selector de periodo: clave -> semanas atrás y adelante de la semana en curso. */
export const PERIODOS_REPORTE = {
    h4: { atras: 4, adelante: 0 }, h8: { atras: 8, adelante: 0 }, h12: { atras: 12, adelante: 0 },
    p2: { atras: 0, adelante: 2 }, p4: { atras: 0, adelante: 4 }, p6: { atras: 0, adelante: 6 }, p8: { atras: 0, adelante: 8 },
    v4: { atras: 4, adelante: 4 }
};

/** Semanas del reporte: `atras` cerradas + la semana en curso + `adelante` futuras, de la más antigua a la última. */
export function semanasReporte(hoy, atras, adelante = 0) {
    const lunesActual = lunesDeSemana(hoy);
    const out = [];
    for (let i = -atras; i <= adelante; i++) {
        const lunes = sumarDias(lunesActual, 7 * i);
        const domingo = sumarDias(lunes, 6);
        out.push({ lunes, domingo, codigo: `S${String(semanaISO(lunes)).padStart(2, '0')}`, rango: `${ddmm(lunes)} – ${ddmm(domingo)}`, enCurso: i === 0, futura: i > 0 });
    }
    return out;
}

const ESTADOS_ABIERTOS = new Set(['No iniciado', 'En proceso', 'En espera']);

/**
 * Arma la matriz modelador × semana con las actividades planificadas / proyectadas.
 * @param esLaborable (usuarioId, 'YYYY-MM-DD') => boolean, según el Roster.
 * @param limiteWIP actividades en paralelo permitidas por modelador (para el pico).
 * @returns {{ semanas, filas: [{ id, nombre, descanso: [bool], picos: [number|null], celdas: [[{ actividad, especialidad, codigo, marca }]] }] }}
 */
export function armarReporteModeladores({ modeladores, tareas, recursos, especialidades, hoy = hoyLima(), atras = 0, adelante = 4, nCerradas, esLaborable = () => true, limiteWIP = 3 }) {
    if (nCerradas != null) { atras = nCerradas; adelante = 0; }
    const semanas = semanasReporte(hoy, atras, adelante);
    const desde = semanas[0].lunes, hasta = semanas[semanas.length - 1].domingo;
    const espNombre = {};
    (especialidades || []).forEach(e => espNombre[String(e.id)] = e.nombre);

    const recursosPorTarea = {};
    (recursos || []).forEach(r => (recursosPorTarea[r.pendiente_id] ||= new Set()).add(r.usuario_id));

    const actividades = (tareas || [])
        .filter(t => t.fecha_fin && t.estado !== 'Cancelado' && t.estado !== 'Anulado' && !t.archivada_en)
        .map(t => {
            const abierta = ESTADOS_ABIERTOS.has(t.estado) || !t.estado;
            let fin = t.fecha_fin;
            if (t.estado === 'Cerrado' && t.fecha_cierre && t.fecha_cierre < fin) fin = t.fecha_cierre;
            let ini = t.fecha_inicio_programado || fechaLima(t.created_at) || fin;
            if (ini > fin) ini = fin;
            const personas = new Set(recursosPorTarea[t.id] || []);
            if (t.responsable_id) personas.add(t.responsable_id);
            return {
                ini, fin, personas, abierta,
                vencida: abierta && t.fecha_fin < hoy,
                enEspera: t.estado === 'En espera',
                actividad: (t.actividad || '').trim() || '(sin nombre)',
                especialidad: espNombre[String(t.especialidad_id)] || '',
                codigo: t.codigo_contenedor || ''
            };
        })
        .filter(a => (a.ini <= hasta && a.fin >= desde) || a.vencida);

    const ordenar = (x, y) => x.especialidad.localeCompare(y.especialidad) || x.actividad.localeCompare(y.actividad);

    const filas = modeladores.map(p => {
        const propias = actividades.filter(a => a.personas.has(p.id));
        const laborables = semanas.map(s => Array.from({ length: 7 }, (_, i) => sumarDias(s.lunes, i)).filter(d => esLaborable(p.id, d)));
        const descanso = laborables.map(l => l.length === 0);
        const picos = semanas.map(() => null);
        const celdas = semanas.map((s, i) => {
            const lab = laborables[i];
            let lista;
            if (s.futura) {
                lista = propias.filter(a => a.abierta && lab.some(d => a.ini <= d && a.fin >= d));
                const pico = Math.max(0, ...lab.map(d => lista.filter(a => a.ini <= d && a.fin >= d).length));
                if (pico > limiteWIP) picos[i] = pico;
            } else if (s.enCurso) {
                lista = propias.filter(a => a.vencida ? lab.length > 0 : lab.some(d => a.ini <= d && a.fin >= d));
            } else {
                lista = propias.filter(a => lab.some(d => a.ini <= d && a.fin >= d));
            }
            const conMarca = s.enCurso || s.futura;
            return lista.sort(ordenar).map(a => ({
                actividad: a.actividad, especialidad: a.especialidad, codigo: a.codigo,
                marca: !conMarca ? '' : (s.enCurso && a.vencida) ? 'vencida' : a.enEspera ? 'en espera' : ''
            }));
        });
        return { id: p.id, nombre: nombreFormateado(p) || p.nombre || p.email || 'Sin nombre', descanso, picos, celdas };
    }).sort((a, b) => a.nombre.localeCompare(b.nombre));

    return { semanas, filas, limiteWIP };
}

// ------------------------------------------------------------
// Dibujo del PDF (jsPDF, A4 horizontal). Colores fijos de la paleta
// "Marino noche y Azafrán" para que el PDF salga igual en modo claro u oscuro.
// ------------------------------------------------------------
const C = {
    marino: [15, 29, 48], marinoSuave: [26, 43, 68], azafran: [245, 158, 11],
    texto: [15, 29, 48], gris: [86, 98, 122], grisClaro: [174, 187, 208],
    fila: [246, 243, 236], linea: [228, 224, 213], blanco: [255, 255, 255],
    marinoProy: [44, 70, 104], tintaProy: [253, 246, 228], naranja: [234, 88, 12], rojo: [185, 28, 28]
};

export function exportarPDFModeladores(datos, { generado = new Date() } = {}) {
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF('landscape', 'mm', 'a4');
    const W = pdf.internal.pageSize.getWidth(), H = pdf.internal.pageSize.getHeight();
    const M = 12, top = 22, bottom = H - 13;
    const { semanas, filas } = datos;
    const hayFuturo = semanas.some(s => s.futura), hayPasado = semanas.some(s => !s.futura && !s.enCurso);
    const titulo = hayFuturo && !hayPasado ? 'Actividades proyectadas por modelador y semana'
        : hayFuturo ? 'Actividades planificadas y proyectadas por modelador y semana'
        : 'Actividades planificadas por modelador y semana';
    const periodo = `${ddmm(semanas[0].lunes)}/${semanas[0].lunes.slice(0, 4)} al ${ddmm(semanas[semanas.length - 1].domingo)}/${semanas[semanas.length - 1].domingo.slice(0, 4)}`;
    const sello = new Intl.DateTimeFormat('es-PE', { timeZone: TZ_PROYECTO, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(generado);

    const muchas = semanas.length > 7;
    const anchoNombre = muchas ? 32 : 42;
    const anchoSemana = (W - 2 * M - anchoNombre) / semanas.length;
    const fs = semanas.length > 9 ? 5.8 : semanas.length > 5 ? 6.6 : 7.5;
    const lh = fs * 0.42;
    const pad = 2;

    const encabezadoPagina = () => {
        pdf.setFillColor(...C.marino); pdf.rect(0, 0, W, 14, 'F');
        pdf.setFillColor(...C.azafran); pdf.rect(0, 14, W, 1, 'F');
        pdf.setTextColor(...C.blanco); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(11);
        pdf.text(titulo, M, 9);
        pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8);
        pdf.text(`Control BIM – Caraz · ${periodo}`, W - M, 9, { align: 'right' });
    };
    const encabezadoTabla = (y) => {
        const h = 11;
        pdf.setFillColor(...C.marino); pdf.rect(M, y, W - 2 * M, h, 'F');
        pdf.setFillColor(...C.azafran); pdf.rect(M, y + h, W - 2 * M, 0.6, 'F');
        pdf.setTextColor(...C.blanco); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8);
        pdf.text('Modelador', M + pad, y + 6.5);
        semanas.forEach((s, i) => {
            const cx = M + anchoNombre + anchoSemana * i + anchoSemana / 2;
            if (s.enCurso || s.futura) { pdf.setFillColor(...(s.futura ? C.marinoProy : C.marinoSuave)); pdf.rect(cx - anchoSemana / 2, y, anchoSemana, h, 'F'); }
            pdf.setTextColor(...C.blanco); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8);
            pdf.text(s.codigo, cx, y + 4.5, { align: 'center' });
            pdf.setTextColor(...C.grisClaro); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(6.5);
            const etq = s.enCurso ? 'en curso' : s.futura ? 'proyectada' : '';
            if (s.futura) pdf.setTextColor(...C.azafran);
            pdf.text(muchas ? (s.enCurso ? 'en curso' : s.futura ? `proy. ${ddmm(s.lunes)}` : ddmm(s.lunes)) : s.rango + (etq ? ` · ${etq}` : ''), cx, y + 8.5, { align: 'center' });
        });
        return y + h + 0.6;
    };

        // Prepara las líneas de cada celda: "• Actividad  ESP  marca"; al final, el pico WIP si lo hay.
    const lineasCelda = (items, pico) => {
        pdf.setFontSize(fs);
        const out = [];
        items.forEach(it => {
            pdf.setFont('helvetica', 'normal');
            const esp = it.especialidad ? `  ${it.especialidad}` : '';
            const marca = it.marca ? `  ${it.marca}` : '';
            pdf.setFontSize(fs - 1); const wCola = pdf.getTextWidth(esp + marca); pdf.setFontSize(fs);
            const partes = pdf.splitTextToSize(`• ${it.actividad}`, anchoSemana - 2 * pad);
            // especialidad y marca van en la última línea si caben; si no, en una línea propia
            const ultima = partes[partes.length - 1];
            const cabe = !(esp || marca) || pdf.getTextWidth(ultima) + wCola <= anchoSemana - 2 * pad;
            partes.forEach((t, k) => out.push({ t: k === 0 ? t : '  ' + t, esp: (k === partes.length - 1 && cabe) ? esp : '', marca: (k === partes.length - 1 && cabe) ? marca : '', vencida: it.marca === 'vencida' }));
            if (!cabe) out.push({ t: '', esp: esp ? '  ' + it.especialidad : '', marca, vencida: it.marca === 'vencida' });
        });
        if (pico) out.push({ t: '', pico: `pico ${pico} en paralelo (lím. ${datos.limiteWIP ?? 3})` });
        return out;
    };

    encabezadoPagina();
    let y = encabezadoTabla(top - 2);

    filas.forEach((f, idx) => {
        pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8.5);
        const nombreL = pdf.splitTextToSize(f.nombre, anchoNombre - 2 * pad);
        const celdas = f.celdas.map((c, i) => lineasCelda(c, f.picos?.[i]));
        const nLineas = Math.max(nombreL.length * 1.15, ...celdas.map(c => c.length), 1);
        const alto = nLineas * lh + 2 * pad + 1;
        if (y + alto > bottom) { pdf.addPage(); encabezadoPagina(); y = encabezadoTabla(top - 2); }

        if (idx % 2 === 1) { pdf.setFillColor(...C.fila); pdf.rect(M, y, W - 2 * M, alto, 'F'); }
        semanas.forEach((s, i) => { if (s.futura) { pdf.setFillColor(...C.tintaProy); pdf.rect(M + anchoNombre + anchoSemana * i, y, anchoSemana, alto, 'F'); } });
        pdf.setDrawColor(...C.linea); pdf.setLineWidth(0.25);
        pdf.rect(M, y, W - 2 * M, alto);
        for (let i = 0; i < semanas.length; i++) pdf.line(M + anchoNombre + anchoSemana * i, y, M + anchoNombre + anchoSemana * i, y + alto);

        pdf.setTextColor(...C.texto); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8.5);
        nombreL.forEach((t, k) => pdf.text(t, M + pad, y + pad + 3 + k * 3.8));

        celdas.forEach((lineas, i) => {
            const x0 = M + anchoNombre + anchoSemana * i + pad;
            if (f.descanso[i]) {
                pdf.setTextColor(...C.gris); pdf.setFont('helvetica', 'bolditalic'); pdf.setFontSize(fs);
                pdf.text('Descanso', x0, y + pad + 2.8);
                return;
            }
            if (!lineas.length) {
                if (semanas[i].futura) {
                    pdf.setTextColor(...C.gris); pdf.setFont('helvetica', 'italic'); pdf.setFontSize(fs);
                    pdf.text('Libre', x0, y + pad + 2.8);
                } else {
                    pdf.setTextColor(...C.grisClaro); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(fs);
                    pdf.text('—', x0, y + pad + 2.8);
                }
                return;
            }
            lineas.forEach((l, k) => {
                const yy = y + pad + 2.8 + k * lh;
                pdf.setTextColor(...C.texto); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(fs);
                if (l.t) pdf.text(l.t, x0, yy);
                if (l.pico) {
                    pdf.setTextColor(...C.naranja); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(fs - 1);
                    pdf.text(l.pico, x0, yy);
                    return;
                }
                let wx = l.t ? pdf.getTextWidth(l.t) : 0;
                if (l.esp) {
                    pdf.setTextColor(...C.gris); pdf.setFontSize(fs - 1);
                    pdf.text(l.esp, x0 + wx, yy);
                    wx += pdf.getTextWidth(l.esp);
                }
                if (l.marca) {
                    pdf.setTextColor(...(l.vencida ? C.rojo : C.naranja)); pdf.setFont('helvetica', 'bolditalic'); pdf.setFontSize(fs - 1);
                    pdf.text(l.marca, x0 + wx, yy);
                }
            });
        });
        y += alto;
    });

    if (!filas.length) {
        pdf.setTextColor(...C.gris); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(9);
        pdf.text('No hay modeladores registrados.', M + pad, y + 6); y += 8;
    }

    const fechaGen = new Intl.DateTimeFormat('es-PE', { timeZone: TZ_PROYECTO, day: '2-digit', month: '2-digit', year: 'numeric' }).format(generado);
    let nota = 'Una actividad aparece en una semana si sus fechas de inicio y fin vigente (o de cierre, si se cerró antes) tocan algún día laborable de esa semana. Se incluyen las actividades donde el modelador es responsable o recurso. Solo cuentan sus días laborables según el Roster; "Descanso" = sin días laborables esa semana. "vencida" = abierta con fecha fin pasada, se muestra solo en la semana en curso.';
    if (hayFuturo) nota += ` Semanas proyectadas: solo actividades abiertas, según las fechas programadas vigentes al ${fechaGen}; pueden cambiar si se reprograma. "Libre" = sin actividades programadas; "pico N en paralelo" = algún día con más actividades a la vez que el límite WIP de modelador (Configuración).`;
    if (y + 8 > bottom) { pdf.addPage(); encabezadoPagina(); y = top; }
    pdf.setTextColor(...C.gris); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7.5);
    pdf.text(pdf.splitTextToSize(nota, W - 2 * M), M, y + 6);

    const total = pdf.internal.getNumberOfPages();
    for (let p = 1; p <= total; p++) {
        pdf.setPage(p);
        pdf.setTextColor(...C.gris); pdf.setFont('helvetica', 'normal'); pdf.setFontSize(7);
        pdf.text(`Generado ${sello} (hora Lima)`, M, H - 7);
        pdf.text(`Página ${p} de ${total}`, W - M, H - 7, { align: 'right' });
    }

    pdf.save(`${hayFuturo && !hayPasado ? 'Proyeccion' : 'Actividades'}_por_modelador_${semanas[0].lunes}_al_${semanas[semanas.length - 1].domingo}.pdf`);
}
