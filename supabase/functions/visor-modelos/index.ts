// =====================================================================
// Edge Function "visor-modelos" (Supabase) · Modelos .glb del Visor 3D en Cloudflare R2
//
// Los .glb viven en un bucket PRIVADO de R2. Esta función no mueve los archivos:
// revisa quién llama y le entrega enlaces TEMPORALES firmados (1 hora) para
// subir o descargar directo entre el navegador y R2. Los datos de cada modelo
// quedan en public.visor_modelos (sql/028_visor_modelos.sql), solo la última versión.
//
// Permisos (rol en public.perfiles; dado de baja = sin acceso):
//   descargar          = cualquier usuario con sesión (visitante incluido)
//   subir / reemplazar = admin, coordinador_bim, supervisor_bim
//   eliminar           = admin, coordinador_bim
//
// Secretos (Supabase > Edge Functions > Secrets), NUNCA en el repositorio:
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (opcional, "visor-modelos")
//
// Despliegue: Supabase > Edge Functions > Deploy new function > nombre "visor-modelos",
// pegar este archivo y DESACTIVAR "Verify JWT" (la función valida al usuario).
// =====================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { AwsClient } from 'https://esm.sh/aws4fetch@1.0.20';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ACCOUNT = (Deno.env.get('R2_ACCOUNT_ID') || '').trim();
const KEY_ID = (Deno.env.get('R2_ACCESS_KEY_ID') || '').trim();
const KEY_SECRET = (Deno.env.get('R2_SECRET_ACCESS_KEY') || '').trim();
const BUCKET = (Deno.env.get('R2_BUCKET') || 'visor-modelos').trim();
const EXPIRA_S = 3600;

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const r2 = ACCOUNT && KEY_ID && KEY_SECRET
    ? new AwsClient({ accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET, service: 's3', region: 'auto' })
    : null;

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

class ErrorApp extends Error {
    status: number;
    constructor(msg: string, status = 400) { super(msg); this.status = status; }
}

// ---------------------------------------------------------------------
// Usuario y rol
// ---------------------------------------------------------------------
type Usuario = { id: string; rol: string; nombre: string };

async function usuarioDe(req: Request): Promise<Usuario> {
    const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!jwt) throw new ErrorApp('Inicia sesión en la app.', 401);
    const { data: u, error } = await db.auth.getUser(jwt);
    if (error || !u?.user) throw new ErrorApp('Sesión no válida. Vuelve a iniciar sesión.', 401);
    const { data: p } = await db.from('perfiles').select('*').eq('id', u.user.id).maybeSingle();
    if (p?.dado_de_baja_en) throw new ErrorApp('Tu usuario está dado de baja.', 403);
    const rol = String(p?.rol || '').trim().toLowerCase();
    const email = String(p?.email || u.user.email || '');
    const nombre = String(p?.nombre || p?.nombre_completo || '').trim()
        || email.split('@')[0].replace(/[._-]/g, ' ').replace(/\d+/g, '').trim();
    return { id: u.user.id, rol, nombre };
}
const puedeSubir = (u: Usuario) => ['admin', 'coordinador_bim', 'supervisor_bim'].includes(u.rol);
const puedeEliminar = (u: Usuario) => ['admin', 'coordinador_bim'].includes(u.rol);

// ---------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------
function exigirR2(): AwsClient {
    if (!r2) throw new ErrorApp('Falta configurar Cloudflare R2: agrega R2_ACCOUNT_ID, R2_ACCESS_KEY_ID y R2_SECRET_ACCESS_KEY en Supabase > Edge Functions > Secrets.', 503);
    return r2;
}
const urlObjeto = (objeto: string) =>
    `https://${ACCOUNT}.r2.cloudflarestorage.com/${encodeURIComponent(BUCKET)}/${objeto.split('/').map(encodeURIComponent).join('/')}`;

async function firmar(objeto: string, method: 'GET' | 'PUT'): Promise<string> {
    const url = new URL(urlObjeto(objeto));
    url.searchParams.set('X-Amz-Expires', String(EXPIRA_S));
    const s = await exigirR2().sign(new Request(url, { method }), { aws: { signQuery: true } });
    return s.url;
}
async function pesoEnR2(objeto: string): Promise<number | null> {
    const r = await exigirR2().fetch(urlObjeto(objeto), { method: 'HEAD' });
    if (r.status === 404) return null;
    if (!r.ok) throw new ErrorApp(`R2 respondió ${r.status} al revisar el archivo.`, 502);
    return Number(r.headers.get('content-length') || 0);
}
async function borrarDeR2(objeto: string) {
    const r = await exigirR2().fetch(urlObjeto(objeto), { method: 'DELETE' });
    if (!r.ok && r.status !== 404) console.error('No se pudo borrar de R2', objeto, r.status);
}

async function hashCorto(s: string): Promise<string> {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(b)].slice(0, 10).map(x => x.toString(16).padStart(2, '0')).join('');
}
const nombreSeguro = (s: string) =>
    String(s || 'modelo.glb').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').slice(0, 80) || 'modelo.glb';
const OBJETO_OK = /^modelos\/[0-9a-f]{20}\/\d+-[A-Za-z0-9._-]+$/;

const texto = (x: unknown, max = 300) => (x == null ? null : String(x).slice(0, max));

// ---------------------------------------------------------------------
// Acciones
// ---------------------------------------------------------------------
async function estado(u: Usuario) {
    return { configurado: !!r2, bucket: BUCKET, puede_subir: puedeSubir(u), puede_eliminar: puedeEliminar(u) };
}

/** Paso 1 de subir: enlace PUT temporal. */
async function subir(u: Usuario, b: any) {
    if (!puedeSubir(u)) throw new ErrorApp('Solo admin, coordinador o supervisores BIM pueden subir modelos.', 403);
    const clave = String(b.clave || '').trim();
    if (!clave) throw new ErrorApp('Falta la clave del modelo.');
    const objeto = `modelos/${await hashCorto(clave)}/${Date.now()}-${nombreSeguro(b.archivo_glb)}`;
    return { objeto, url: await firmar(objeto, 'PUT') };
}

/** Paso 2 de subir: el archivo ya está en R2; se registra y se borra la versión anterior. */
async function confirmar(u: Usuario, b: any) {
    if (!puedeSubir(u)) throw new ErrorApp('Solo admin, coordinador o supervisores BIM pueden subir modelos.', 403);
    const clave = String(b.clave || '').trim();
    const objeto = String(b.objeto || '');
    if (!clave || !OBJETO_OK.test(objeto) || !objeto.startsWith(`modelos/${await hashCorto(clave)}/`)) {
        throw new ErrorApp('Datos de subida no válidos.');
    }
    const peso = await pesoEnR2(objeto);
    if (peso == null) throw new ErrorApp('El archivo no llegó a R2. Vuelve a intentarlo.');

    const { data: previo } = await db.from('visor_modelos').select('id, objeto').eq('clave', clave).maybeSingle();
    const fila = {
        clave,
        nombre: texto(b.nombre) || texto(b.archivo_glb) || clave,
        archivo_glb: texto(b.archivo_glb) || 'modelo.glb',
        objeto,
        peso,
        fecha_export: texto(b.fecha_export, 60),
        version_addin: texto(b.version_addin, 60),
        elementos: Number.isFinite(Number(b.elementos)) ? Math.round(Number(b.elementos)) : null,
        extras: b.extras && typeof b.extras === 'object' ? b.extras : {},
        subido_por: u.id,
        subido_por_nombre: u.nombre,
        subido_en: new Date().toISOString()
    };
    const { data, error } = previo
        ? await db.from('visor_modelos').update(fila).eq('id', previo.id).select().single()
        : await db.from('visor_modelos').insert(fila).select().single();
    if (error) {
        await borrarDeR2(objeto);
        throw new ErrorApp(/visor_modelos/.test(error.message) ? 'Falta ejecutar sql/028_visor_modelos.sql en Supabase.' : error.message, 500);
    }
    if (previo?.objeto && previo.objeto !== objeto) await borrarDeR2(previo.objeto);
    return { modelo: data, reemplazado: !!previo };
}

/** Enlaces GET temporales para los modelos pedidos. */
async function descargar(_u: Usuario, b: any) {
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isFinite).slice(0, 100);
    if (!ids.length) return { enlaces: [] };
    const { data, error } = await db.from('visor_modelos').select('id, objeto').in('id', ids);
    if (error) throw new ErrorApp(error.message, 500);
    const enlaces = [];
    for (const m of data || []) enlaces.push({ id: m.id, objeto: m.objeto, url: await firmar(m.objeto, 'GET') });
    return { enlaces };
}

async function eliminar(u: Usuario, b: any) {
    if (!puedeEliminar(u)) throw new ErrorApp('Solo un administrador puede eliminar modelos.', 403);
    const id = Number(b.id);
    const { data: m } = await db.from('visor_modelos').select('id, objeto').eq('id', id).maybeSingle();
    if (!m) throw new ErrorApp('El modelo ya no existe.', 404);
    await borrarDeR2(m.objeto);
    const { error } = await db.from('visor_modelos').delete().eq('id', id);
    if (error) throw new ErrorApp(error.message, 500);
    return { ok: true };
}

const ACCIONES: Record<string, (u: Usuario, b: any) => Promise<unknown>> = { estado, subir, confirmar, descargar, eliminar };

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    try {
        const b = await req.json().catch(() => ({}));
        const f = ACCIONES[String(b.accion || '')];
        if (!f) throw new ErrorApp('Acción no válida.');
        const u = await usuarioDe(req);
        return json(await f(u, b));
    } catch (e) {
        const status = e instanceof ErrorApp ? e.status : 500;
        if (!(e instanceof ErrorApp)) console.error(e);
        return json({ error: e?.message || String(e) }, status);
    }
});
