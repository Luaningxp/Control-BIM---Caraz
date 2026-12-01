// =====================================================================
// Edge Function "revizto" (Supabase) · Dashboard de issues de Revizto
//
// Conecta la app con la API v5 de Revizto y copia los issues del proyecto
// elegido a la tabla public.revizto_issues (sql/022_revizto_issues.sql).
//
// Seguridad:
//  - Los tokens de Revizto se guardan en public.revizto_secreto, que la app
//    no puede leer (solo esta función, con la service role).
//  - Acciones de usuario: solo admin / coordinador BIM (rol en perfiles).
//  - Tarea diaria: cabecera x-cron-secret = revizto_secreto.cron_secret.
//  - Opcional: si se registró una app en el Developer Portal de Revizto,
//    poner REVIZTO_CLIENT_ID, REVIZTO_CLIENT_SECRET y REVIZTO_REDIRECT_URI en
//    Supabase > Edge Functions > Secrets. Sin ellos se usa el "código de acceso".
//
// Despliegue: Supabase > Edge Functions > Deploy new function > nombre "revizto",
// pegar este archivo y DESACTIVAR "Verify JWT" (la función valida al usuario).
// =====================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CLIENT_ID = Deno.env.get('REVIZTO_CLIENT_ID') || '';
const CLIENT_SECRET = Deno.env.get('REVIZTO_CLIENT_SECRET') || '';
const REDIRECT_URI = Deno.env.get('REVIZTO_REDIRECT_URI') || '';

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

class ErrorApp extends Error {
    status: number;
    constructor(msg: string, status = 400) { super(msg); this.status = status; }
}

// ---------------------------------------------------------------------
// Autorización
// ---------------------------------------------------------------------
async function esCron(req: Request): Promise<boolean> {
    const s = req.headers.get('x-cron-secret');
    if (!s) return false;
    const { data } = await db.from('revizto_secreto').select('cron_secret').eq('id', 1).maybeSingle();
    return !!data?.cron_secret && data.cron_secret === s;
}

async function adminDe(req: Request): Promise<string> {
    const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!jwt) throw new ErrorApp('Inicia sesión en la app.', 401);
    const { data: u, error } = await db.auth.getUser(jwt);
    if (error || !u?.user) throw new ErrorApp('Sesión no válida. Vuelve a iniciar sesión.', 401);
    const { data: p } = await db.from('perfiles').select('rol, dado_de_baja_en').eq('id', u.user.id).maybeSingle();
    const rol = String(p?.rol || '').trim().toLowerCase();
    if (p?.dado_de_baja_en || !['admin', 'coordinador_bim'].includes(rol)) {
        throw new ErrorApp('Solo un administrador puede hacer esto.', 403);
    }
    return u.user.id;
}

// ---------------------------------------------------------------------
// Revizto: tokens y llamadas
// ---------------------------------------------------------------------
const REGION_OK = /^[a-z0-9-]{2,30}$/;
const apiBase = (region: string) => `https://api.${region}.revizto.com/v5`;

async function leerConfig() {
    const { data } = await db.from('revizto_config').select('*').eq('id', 1).maybeSingle();
    return data || {};
}

async function pedirToken(region: string, params: Record<string, string>) {
    const form = new URLSearchParams(params);
    if (CLIENT_ID) form.set('client_id', CLIENT_ID);
    if (CLIENT_SECRET) form.set('client_secret', CLIENT_SECRET);
    if (REDIRECT_URI && params.grant_type === 'authorization_code') form.set('redirect_uri', REDIRECT_URI);
    const r = await fetch(`${apiBase(region)}/oauth2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        body: form.toString()
    });
    const txt = await r.text();
    let d: any = {};
    try { d = JSON.parse(txt); } catch { /* respuesta no JSON */ }
    const tok = d.access_token || d.data?.access_token;
    if (!r.ok || !tok) {
        throw new ErrorApp(`Revizto rechazó el código o el token (HTTP ${r.status}): ${(d.message || d.error_description || d.error || txt).toString().slice(0, 200)}`);
    }
    const src = d.access_token ? d : d.data;
    const expira = new Date(Date.now() + (Number(src.expires_in) || 3600) * 1000).toISOString();
    const fila: Record<string, unknown> = { id: 1, access_token: src.access_token, expira_en: expira };
    if (src.refresh_token) fila.refresh_token = src.refresh_token;
    const { error } = await db.from('revizto_secreto').update(fila).eq('id', 1);
    if (error) throw new ErrorApp('No se pudo guardar el token: ' + error.message, 500);
    return src.access_token as string;
}

async function tokenVigente(region: string, forzar = false): Promise<string> {
    const { data: s } = await db.from('revizto_secreto').select('access_token, refresh_token, expira_en').eq('id', 1).maybeSingle();
    if (!s?.refresh_token && !s?.access_token) throw new ErrorApp('Revizto no está conectado. Conéctalo en Configuración.', 409);
    const vence = s.expira_en ? new Date(s.expira_en).getTime() : 0;
    if (!forzar && s.access_token && vence - Date.now() > 120000) return s.access_token;
    if (!s.refresh_token) throw new ErrorApp('La sesión con Revizto venció. Vuelve a conectar en Configuración.', 409);
    return await pedirToken(region, { grant_type: 'refresh_token', refresh_token: s.refresh_token });
}

async function apiGet(region: string, ruta: string): Promise<any> {
    let token = await tokenVigente(region);
    for (let intento = 0; intento < 2; intento++) {
        const r = await fetch(apiBase(region) + ruta, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
        if (r.status === 401 && intento === 0) { token = await tokenVigente(region, true); continue; }
        const txt = await r.text();
        let d: any;
        try { d = JSON.parse(txt); } catch { throw new ErrorApp(`Revizto respondió algo inesperado en ${ruta} (HTTP ${r.status}).`, 502); }
        if (!r.ok || (typeof d.result === 'number' && d.result !== 0)) {
            throw new ErrorApp(`Revizto: ${d.message || 'error'} (HTTP ${r.status}, ${ruta.split('?')[0]})`, 502);
        }
        return d.data ?? d;
    }
    throw new ErrorApp('Revizto no aceptó el token.', 502);
}

/** Primer arreglo dentro de la respuesta (Revizto usa data, entities, items...). */
function lista(d: any): any[] {
    if (Array.isArray(d)) return d;
    for (const k of ['data', 'entities', 'items', 'issues', 'projects', 'list']) {
        if (Array.isArray(d?.[k])) return d[k];
    }
    for (const v of Object.values(d || {})) if (Array.isArray(v)) return v as any[];
    return [];
}

// ---------------------------------------------------------------------
// Proyectos
// ---------------------------------------------------------------------
async function listarProyectos(region: string) {
    const lic = lista(await apiGet(region, '/user/licenses'));
    const out: { uuid: string; nombre: string; licencia: string }[] = [];
    for (const l of lic) {
        const luuid = l.uuid || l.id;
        if (!luuid) continue;
        for (let page = 0; page < 20; page++) {
            const d = await apiGet(region, `/project/list/${encodeURIComponent(luuid)}/paged?page=${page}`);
            const ps = lista(d);
            ps.forEach((p: any) => out.push({ uuid: p.uuid, nombre: p.title || p.name || p.uuid, licencia: l.name || l.title || '' }));
            const paginas = Number(d?.pages ?? d?.totalPages ?? 0);
            if (!ps.length || (paginas && page + 1 >= paginas)) break;
        }
    }
    return out.filter(p => p.uuid);
}

// ---------------------------------------------------------------------
// Normalizar un issue de Revizto (los campos llegan como valor o {value})
// ---------------------------------------------------------------------
const v = (x: any): any => (x && typeof x === 'object' && !Array.isArray(x) && 'value' in x) ? x.value : x;
const primero = (o: any, claves: string[]) => {
    for (const k of claves) { const r = v(o?.[k]); if (r !== undefined && r !== null && r !== '') return r; }
    return null;
};
const texto = (x: any): string | null => {
    x = v(x);
    if (x == null || x === '') return null;
    if (typeof x === 'object') {
        const nombre = [x.firstname || x.firstName, x.lastname || x.lastName].filter(Boolean).join(' ');
        return String(nombre || x.name || x.title || x.email || x.abbr || x.value || JSON.stringify(x));
    }
    return String(x);
};
const fecha = (x: any): string | null => {
    x = v(x);
    if (!x) return null;
    if (typeof x === 'number') return new Date(x < 1e12 ? x * 1000 : x).toISOString();
    const s = String(x).trim().replace(' ', 'T');
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) || s.length <= 10 ? s : s + 'Z');
    // Revizto usa 2000-01-01 cuando el campo NO tiene fecha
    return isNaN(d.getTime()) || d.getUTCFullYear() < 2001 ? null : d.toISOString();
};
/** Fecha del último cambio de un campo ({value, timestamp}). */
const marca = (x: any): string | null => (x && typeof x === 'object' && 'timestamp' in x) ? fecha(x.timestamp) : null;
const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function etiquetas(raw: any): string[] {
    let t = v(raw);
    if (typeof t === 'string') t = t.split(/[,;]/);
    if (!Array.isArray(t)) return [];
    return [...new Set(t.map((x: any) => texto(x)).filter(Boolean).map((s: string) => s.trim()).filter(Boolean))];
}

// ---------------------------------------------------------------------
// Ubicación: positionProperties es un mensaje protobuf en base64.
// Campo 1 = nivel, 2 = ambiente, 3 = zona, 4 = área (texto).
// ---------------------------------------------------------------------
function ubicacion(b64: any): { nivel: string | null; zona: string | null; area: string | null } {
    const out = { nivel: null as string | null, zona: null as string | null, area: null as string | null };
    if (typeof b64 !== 'string' || !b64) return out;
    try {
        const bin = atob(b64);
        const b = Uint8Array.from(bin, ch => ch.charCodeAt(0));
        let p = 0;
        const varint = () => { let r = 0, m = 1; while (p < b.length) { const x = b[p++]; r += (x & 127) * m; if (x < 128) break; m *= 128; } return r; };
        const dec = new TextDecoder();
        while (p < b.length) {
            const tag = varint(), campo = Math.floor(tag / 8), tipo = tag & 7;
            if (tipo === 0) varint();
            else if (tipo === 1) p += 8;
            else if (tipo === 5) p += 4;
            else if (tipo === 2) {
                const n = varint(), trozo = b.subarray(p, p + n); p += n;
                const t = () => dec.decode(trozo).trim() || null;
                if (campo === 1) out.nivel = t();
                else if (campo === 3) out.zona = t();
                else if (campo === 4) out.area = t();
            } else break;
        }
    } catch { /* ubicación ilegible: se deja vacía */ }
    return out;
}

const PRIORIDAD: Record<string, string> = { blocker: 'Blocker', critical: 'Critical', major: 'Major', minor: 'Minor', trivial: 'Trivial', none: 'Sin prioridad' };

type Miembro = { nombre: string | null; empresa: string | null };
type Previo = { resuelto_en: string | null; historial_en: string | null };

function normalizar(i: any, previo: Map<string, Previo>, miembros: Map<string, Miembro>) {
    const tags = etiquetas(i.tags ?? i.tag);
    const subcontratas: string[] = [], tipos: string[] = [];
    let especialista: string | null = null;
    for (const t of tags) {
        const m = t.match(/^([ABC])\s*-\s*(.+)$/i);
        if (!m) continue;
        const letra = m[1].toUpperCase(), resto = m[2].trim();
        if (letra === 'A') subcontratas.push(resto);
        else if (letra === 'B') tipos.push(resto);
        else {
            // "C-REQ. ESPECIALISTAS" / "C-NO REQ. ESPECIALISTAS" (también "requiere" / "no requiere")
            const n = sinTildes(resto);
            if (/^no\b/.test(n) || /\bno\s+req/.test(n)) especialista = 'No';
            else if (/\breq/.test(n) && especialista !== 'No') especialista = 'Sí';
        }
    }
    const uuid = String(v(i.uuid) || v(i.id));
    // Estado: nombre visible (customStatusName) y estado base (open / in_progress / solved / closed)
    const base = String(v(i.status) || '').toLowerCase();
    const estado = texto(primero(i, ['customStatusName', 'statusName'])) || texto(base) || 'Sin estado';
    const cerrado = base === 'closed' || /closed|cerrad/i.test(estado);
    const resuelto = cerrado || base === 'solved' || /solved|resuelt/i.test(estado);
    // Fecha real del último cambio de estado (no la última modificación del issue)
    const cambioEstado = marca(i.status) || fecha(primero(i, ['updated']));
    const cerradoEn = cerrado ? cambioEstado : null;

    // Resuelto: primera vez que pasó a Solved según el historial (se completa aparte).
    // Mientras no se lea el historial: fecha del último cambio de estado.
    const p = previo.get(uuid);
    let resueltoEn: string | null = null, historialEn: string | null = null;
    if (resuelto) {
        const vigente = !!(p?.historial_en && p.resuelto_en && (!cambioEstado || Date.parse(cambioEstado) <= Date.parse(p.historial_en)));
        resueltoEn = vigente ? p!.resuelto_en : cambioEstado;
        historialEn = vigente ? p!.historial_en : null;
    }

    const asigEmail = (texto(i.assignee) || '').toLowerCase() || null;
    const autorEmail = (texto(i.reporter) || '').toLowerCase() || null;
    const ma = asigEmail ? miembros.get(asigEmail) : undefined;
    const mr = autorEmail ? miembros.get(autorEmail) : undefined;
    const ub = ubicacion(v(i.positionProperties));
    const venceIso = fecha(primero(i, ['deadline', 'dueDate', 'due']));
    const prio = String(texto(primero(i, ['priority'])) || 'none').toLowerCase();
    const selloObj = v(i.stamp);
    return {
        uuid,
        numero: Number(v(i.id)) || null,
        titulo: texto(primero(i, ['title', 'name'])),
        estado,
        cerrado,
        prioridad: PRIORIDAD[prio] || prio,
        asignado: ma?.nombre || asigEmail,
        asignado_email: asigEmail,
        empresa_asignado: asigEmail ? (ma?.empresa || 'Sin empresa') : null,
        autor: mr?.nombre || autorEmail || texto(i.author),
        autor_email: autorEmail,
        empresa_autor: autorEmail ? (mr?.empresa || 'Sin empresa') : null,
        sello: texto(primero(i, ['stampAbbr'])) || (selloObj && typeof selloObj === 'object' ? texto(selloObj.abbr ?? selloObj.key) : null),
        sello_nombre: texto(primero(i, ['stampTitle', 'stampName'])) || (selloObj && typeof selloObj === 'object' ? texto(selloObj.title ?? selloObj.name) : null),
        tags, subcontratas, tipos, especialista,
        zona: ub.zona, nivel: ub.nivel, area: ub.area,
        creado: fecha(primero(i, ['created', 'createdAt', 'dateCreated'])),
        actualizado: fecha(primero(i, ['updated', 'updatedAt', 'modified', 'lastModified'])),
        vence: venceIso ? venceIso.slice(0, 10) : null,
        cerrado_en: cerradoEn,
        resuelto_en: resueltoEn,
        historial_en: historialEn,
        enlace: typeof i.openLinks?.web === 'string' ? i.openLinks.web : null,
        datos: i
    };
}

// ---------------------------------------------------------------------
// Miembros del proyecto (empresa de cada correo)
// ---------------------------------------------------------------------
async function leerMiembros(region: string, proyecto: string): Promise<Map<string, Miembro>> {
    const mapa = new Map<string, Miembro>();
    try {
        const d = await apiGet(region, `/project/${encodeURIComponent(proyecto)}/team`);
        const filas: any[] = [];
        for (const m of lista(d)) {
            const email = String(m.email || m.member?.user?.email || '').trim().toLowerCase();
            if (!email) continue;
            const nombre = (m.fullname || [m.firstname, m.lastname].filter(Boolean).join(' ') || '').trim() || null;
            const empresa = String(m.company || '').trim() || null;
            mapa.set(email, { nombre, empresa });
            filas.push({ email, nombre, empresa, departamento: String(m.department || '').trim() || null, actualizado_en: new Date().toISOString() });
        }
        if (filas.length) await db.from('revizto_miembros').upsert(filas, { onConflict: 'email' });
    } catch (_) {
        // Si Revizto no entrega el equipo, se usa lo guardado la vez anterior
    }
    if (!mapa.size) {
        const { data } = await db.from('revizto_miembros').select('email, nombre, empresa');
        (data || []).forEach((m: any) => mapa.set(m.email, { nombre: m.nombre, empresa: m.empresa }));
    }
    return mapa;
}

// ---------------------------------------------------------------------
// Historial de estados (comentarios tipo "diff"). Se lee una sola vez por
// issue resuelto y de nuevo solo si su estado cambió después.
// resuelto_en = primera vez que pasó a Solved; si nunca pasó, fecha de cierre.
// ---------------------------------------------------------------------
const LOTE_HIST = 40;

async function completarHistorial(region: string, proyecto: string, limiteMs: number) {
    const t0 = Date.now();
    let procesados = 0;
    while (Date.now() - t0 < limiteMs) {
        const { data: pend } = await db.from('revizto_issues')
            .select('uuid, cerrado_en, resuelto_en')
            .not('resuelto_en', 'is', null).is('historial_en', null)
            .order('creado', { ascending: true }).limit(LOTE_HIST);
        if (!pend?.length) break;
        const cambios = new Map<string, { t: string; de: string; a: string }[]>();
        pend.forEach((r: any) => cambios.set(r.uuid, []));
        const ids = pend.map((r: any) => 'issueUuids[]=' + encodeURIComponent(r.uuid)).join('&');
        for (let page = 1; page <= 50; page++) {
            const d = await apiGet(region, `/project/${encodeURIComponent(proyecto)}/comments?page=${page}&limit=100&commentTypes[]=diff&${ids}`);
            const items = lista(d);
            for (const c of items) {
                const st = c?.diff?.status;
                const t = fecha(c?.created);
                if (!st || !t || !cambios.has(c.issueUuid)) continue;
                cambios.get(c.issueUuid)!.push({ t, de: String(st.old ?? ''), a: String(st.new ?? '') });
            }
            if (items.length < 100) break;
        }
        const ahora = new Date().toISOString();
        const filas = pend.map((r: any) => {
            const cs = cambios.get(r.uuid)!.sort((x, y) => x.t.localeCompare(y.t));
            const solved = cs.find(x => x.a === 'solved');
            const closed = cs.find(x => x.a === 'closed');
            return {
                uuid: r.uuid,
                resuelto_en: solved?.t || closed?.t || r.cerrado_en || r.resuelto_en,
                cambios_estado: cs,
                historial_en: ahora
            };
        });
        for (const f of filas) {
            const { error } = await db.from('revizto_issues').update({ resuelto_en: f.resuelto_en, cambios_estado: f.cambios_estado, historial_en: f.historial_en }).eq('uuid', f.uuid);
            if (error) throw new ErrorApp('No se pudo guardar el historial: ' + error.message, 500);
        }
        procesados += filas.length;
    }
    const { count } = await db.from('revizto_issues').select('uuid', { count: 'exact', head: true })
        .not('resuelto_en', 'is', null).is('historial_en', null);
    return { historial_leidos: procesados, historial_pendientes: count ?? null };
}

// ---------------------------------------------------------------------
// Sincronizar
// ---------------------------------------------------------------------
async function sincronizar(origen: string) {
    const cfg = await leerConfig();
    if (!cfg.region || !cfg.proyecto_uuid) throw new ErrorApp('Falta elegir el proyecto de Revizto en Configuración.', 409);
    const t0 = Date.now();
    const inicio = new Date().toISOString();
    try {
        const previo = new Map<string, Previo>();
        for (let desde = 0; desde < 100000; desde += 1000) {
            const { data: prev } = await db.from('revizto_issues').select('uuid, resuelto_en, historial_en').order('uuid').range(desde, desde + 999);
            (prev || []).forEach((r: any) => previo.set(r.uuid, { resuelto_en: r.resuelto_en, historial_en: r.historial_en }));
            if (!prev || prev.length < 1000) break;
        }
        const miembros = await leerMiembros(cfg.region, cfg.proyecto_uuid);

        const LIM = 100;
        const filas: any[] = [];
        let paginas = 0, ejemplo: string[] = [];
        for (let page = 0; page < 200; page++) {
            const q = `limit=${LIM}&page=${page}&sendFullIssueData=true&customFields[]=tags&customFields[]=type`;
            const d = await apiGet(cfg.region, `/project/${encodeURIComponent(cfg.proyecto_uuid)}/issue-filter/filter?${q}`);
            const items = lista(d);
            paginas++;
            if (page === 0 && items[0]) ejemplo = Object.keys(items[0]).sort();
            items.forEach((i: any) => filas.push({ ...normalizar(i, previo, miembros), sincronizado_en: inicio }));
            const total = Number(d?.pages ?? 0);
            if (items.length < LIM || (total && page + 1 >= total)) break;
        }

        for (let k = 0; k < filas.length; k += 300) {
            const { error } = await db.from('revizto_issues').upsert(filas.slice(k, k + 300), { onConflict: 'uuid' });
            if (error) throw new ErrorApp('No se pudieron guardar los issues: ' + error.message, 500);
        }
        // Lo que ya no está en Revizto (borrado) sale del dashboard
        await db.from('revizto_issues').delete().lt('sincronizado_en', inicio);

        // Historial de estados con el tiempo que quede (la función tiene ~150 s)
        const hist = await completarHistorial(cfg.region, cfg.proyecto_uuid, Math.max(0, 100000 - (Date.now() - t0)));

        const detalle = { origen, issues: filas.length, paginas, miembros: miembros.size, ...hist, segundos: Math.round((Date.now() - t0) / 100) / 10, campos_ejemplo: ejemplo };
        await db.from('revizto_config').update({ ultima_sync: new Date().toISOString(), ultima_sync_estado: 'ok', ultima_sync_detalle: detalle }).eq('id', 1);
        return detalle;
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await db.from('revizto_config').update({ ultima_sync: new Date().toISOString(), ultima_sync_estado: 'error: ' + msg.slice(0, 300), ultima_sync_detalle: { origen } }).eq('id', 1);
        throw e;
    }
}

async function historial() {
    const cfg = await leerConfig();
    if (!cfg.region || !cfg.proyecto_uuid) throw new ErrorApp('Falta elegir el proyecto de Revizto en Configuración.', 409);
    const r = await completarHistorial(cfg.region, cfg.proyecto_uuid, 100000);
    if (cfg.ultima_sync_detalle) {
        await db.from('revizto_config').update({ ultima_sync_detalle: { ...cfg.ultima_sync_detalle, historial_pendientes: r.historial_pendientes } }).eq('id', 1);
    }
    return r;
}

// ---------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------
Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'Usa POST.' }, 405);
    try {
        const body = await req.json().catch(() => ({}));
        const accion = String(body.accion || '');

        if (await esCron(req)) {
            if (accion === 'sincronizar') return json({ ok: true, ...(await sincronizar('diaria')) });
            if (accion === 'historial') return json({ ok: true, ...(await historial()) });
            throw new ErrorApp('Acción no permitida.', 403);
        }

        const uid = await adminDe(req);

        if (accion === 'conectar') {
            const region = String(body.region || '').trim().toLowerCase();
            const codigo = String(body.codigo || '').trim();
            if (!REGION_OK.test(region)) throw new ErrorApp('Región no válida.');
            if (!codigo) throw new ErrorApp('Pega el código de acceso de Revizto.');
            await pedirToken(region, { grant_type: 'authorization_code', code: codigo });
            await db.from('revizto_config').update({ region, conectado_por: uid, conectado_en: new Date().toISOString() }).eq('id', 1);
            return json({ ok: true, proyectos: await listarProyectos(region) });
        }

        const cfg = await leerConfig();
        if (accion === 'proyectos') {
            if (!cfg.region) throw new ErrorApp('Revizto no está conectado.', 409);
            return json({ ok: true, proyectos: await listarProyectos(cfg.region) });
        }
        if (accion === 'elegir_proyecto') {
            const uuid = String(body.uuid || '').trim();
            if (!uuid) throw new ErrorApp('Elige un proyecto.');
            const cambia = uuid !== cfg.proyecto_uuid;
            await db.from('revizto_config').update({ proyecto_uuid: uuid, proyecto_nombre: String(body.nombre || uuid).slice(0, 200) }).eq('id', 1);
            if (cambia) await db.from('revizto_issues').delete().neq('uuid', '');
            return json({ ok: true, ...(await sincronizar('al elegir proyecto')) });
        }
        if (accion === 'sincronizar') return json({ ok: true, ...(await sincronizar('botón')) });
        if (accion === 'historial') return json({ ok: true, ...(await historial()) });
        if (accion === 'desconectar') {
            await db.from('revizto_secreto').update({ access_token: null, refresh_token: null, expira_en: null }).eq('id', 1);
            await db.from('revizto_config').update({ conectado_por: null, conectado_en: null }).eq('id', 1);
            return json({ ok: true });
        }
        throw new ErrorApp('Acción desconocida.');
    } catch (e) {
        const status = e instanceof ErrorApp ? e.status : 500;
        return json({ error: e instanceof Error ? e.message : String(e) }, status);
    }
});
