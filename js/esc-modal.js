// Tecla ESC en la ventana de edición de actividades (#modal-task).
// - Equivale al botón Cancelar/Cerrar (incluye restaurar el scroll del Gantt).
// - Si hay cambios sin guardar, pregunta antes de descartarlos.
// - Si hay un diálogo encima (reprogramación, motivo de espera, confirmación...),
//   ESC solo cierra ese diálogo, como su botón Cancelar.
// - Mientras se guarda, ESC no hace nada.

let fotoInicial = null;
let fotoTimer = null;

const CAMPOS_EXCLUIDOS = new Set(['recursos-search', 'planos-search', 'causas-search']);
const CHIPS = ['recursos-chips', 'planos-chips', 'causas-chips'];

function modalTask() { return document.getElementById('modal-task'); }

function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.classList.contains('hidden')) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
}

function fotoFormulario() {
    const modal = modalTask();
    if (!modal) return '';
    const partes = [];
    modal.querySelectorAll('form input, form select, form textarea').forEach((el, i) => {
        if (CAMPOS_EXCLUIDOS.has(el.id)) return;
        const clave = el.id || el.name || `#${i}`;
        const valor = (el.type === 'checkbox' || el.type === 'radio') ? String(el.checked) : el.value;
        partes.push(`${clave}=${valor}`);
    });
    CHIPS.forEach(id => {
        const box = document.getElementById(id);
        partes.push(`${id}=${box ? box.textContent.replace(/\s+/g, ' ').trim() : ''}`);
    });
    return partes.join('\u0001');
}

/** Llamar al terminar de abrir la ventana de edición: guarda cómo quedó el formulario. */
export function marcarAperturaModalTask() {
    window.dispatchEvent(new CustomEvent('modal-actividad-abierta'));   // panel de Notas (js/notas.js)
    fotoInicial = null;
    clearTimeout(fotoTimer);
    // Esperar a que terminen de pintarse chips y selects.
    fotoTimer = setTimeout(() => { fotoInicial = fotoFormulario(); }, 150);
}

function hayCambios() {
    const modal = modalTask();
    if (!modal || modal.classList.contains('modo-lectura')) return false;
    if (fotoInicial === null) return false;
    return fotoFormulario() !== fotoInicial;
}

function cancelarEdicion() {
    const btn = document.getElementById('btn-cancel-task');
    if (btn) { btn.disabled = false; btn.click(); }
    else window.closeModal?.();
}

// Diálogos que se abren encima de la ventana de edición.
function dialogoEncima() {
    const modal = modalTask();
    const candidatos = [...document.querySelectorAll('body > div.fixed.inset-0, #modal-confirm')]
        .filter(el => el !== modal && visible(el) && !/drawer-overlay/.test(el.id || ''));
    if (!candidatos.length) return null;
    const z = el => parseInt(getComputedStyle(el).zIndex, 10) || 0;
    // El más alto; a igual z, el último del DOM.
    return candidatos.reduce((top, el) => (z(el) >= z(top) ? el : top));
}

function cerrarDialogo(dlg) {
    if (dlg.id === 'modal-confirm') { window.closeConfirm?.(); return; }
    const botones = [...dlg.querySelectorAll('button')];
    const cancelar = dlg.querySelector('[data-esc-cancelar], [data-cancelar]')
        || botones.find(b => /^(cancelar|cerrar|no)$/i.test(b.textContent.trim()));
    if (cancelar) cancelar.click();
}

function preguntarDescartar() {
    const wrap = document.createElement('div');
    wrap.className = 'fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4';
    wrap.style.zIndex = '110';
    wrap.innerHTML = `
        <div class="bg-white dark:bg-slate-800 rounded-xl shadow-xl max-w-sm w-full p-5 space-y-3 text-xs border border-slate-200 dark:border-slate-700">
            <h3 class="font-bold text-sm text-slate-800 dark:text-white">¿Descartar cambios?</h3>
            <p class="text-slate-600 dark:text-slate-300">Hiciste cambios en la actividad que no se han guardado.</p>
            <div class="flex justify-end gap-2 pt-1">
                <button type="button" data-esc-cancelar class="px-3 py-1.5 border border-slate-300 dark:border-slate-600 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700">Seguir editando</button>
                <button type="button" data-descartar class="px-3 py-1.5 bg-red-600 text-white font-semibold rounded hover:bg-red-700">Descartar</button>
            </div>
        </div>`;
    const cerrar = () => wrap.remove();
    wrap.querySelector('[data-esc-cancelar]').onclick = cerrar;
    wrap.querySelector('[data-descartar]').onclick = () => { cerrar(); cancelarEdicion(); };
    wrap.addEventListener('click', e => { if (e.target === wrap) cerrar(); });
    document.body.appendChild(wrap);
    wrap.querySelector('[data-esc-cancelar]').focus();
}

document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    const modal = modalTask();
    if (!visible(modal)) return;

    const dlg = dialogoEncima();
    if (dlg) { e.preventDefault(); cerrarDialogo(dlg); return; }

    const guardar = document.getElementById('btn-save-task');
    if (guardar && guardar.disabled && !modal.classList.contains('modo-lectura')) return; // guardando

    // Lista de sugerencias abierta (recursos/planos/causas): ESC solo la pliega.
    const listaAbierta = ['recursos-dropdown', 'planos-dropdown', 'causas-dropdown']
        .map(id => document.getElementById(id)).find(visible);
    if (listaAbierta) { e.preventDefault(); listaAbierta.classList.add('hidden'); return; }

    e.preventDefault();
    if (hayCambios()) preguntarDescartar();
    else cancelarEdicion();
});
