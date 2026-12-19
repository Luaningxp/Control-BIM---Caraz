// Texto recortado con "…" (clases truncate / line-clamp-*): al pasar el mouse
// o al enfocarlo con el teclado aparece completo en una burbuja.
// Funciona en todas las vistas sin tocar cada módulo: solo actúa si el texto
// de verdad está cortado y el elemento no tiene ya su propio title.

const SELECTOR = '.truncate, [class*="line-clamp-"]';
let tip = null;
let actual = null;

function estaRecortado(el) {
    return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
}

function mostrar(el, x, y) {
    const texto = (el.innerText || el.textContent || '').trim();
    if (!texto) return;
    if (!tip) {
        tip = document.createElement('div');
        tip.className = 'texto-completo-tip';
        tip.setAttribute('role', 'tooltip');
        document.body.appendChild(tip);
    }
    tip.textContent = texto;
    tip.style.display = 'block';
    const r = tip.getBoundingClientRect();
    const izq = Math.min(x + 12, window.innerWidth - r.width - 12);
    const arriba = y + 18 + r.height > window.innerHeight ? y - r.height - 10 : y + 18;
    tip.style.left = Math.max(12, izq) + 'px';
    tip.style.top = Math.max(8, arriba) + 'px';
    actual = el;
}

function ocultar() {
    if (tip) tip.style.display = 'none';
    actual = null;
}

function candidato(target) {
    const el = target?.closest?.(SELECTOR);
    if (!el) return null;
    // Si ya tiene su propio title (o lo tiene el contenedor), el navegador ya muestra el texto
    const conTitle = el.closest('[title]');
    if (conTitle && conTitle.getAttribute('title').trim()) return null;
    return estaRecortado(el) ? el : null;
}

document.addEventListener('mouseover', e => {
    const el = candidato(e.target);
    if (el) mostrar(el, e.clientX, e.clientY);
    else if (actual && !actual.contains(e.target)) ocultar();
});
document.addEventListener('mousemove', e => { if (actual && tip) mostrar(actual, e.clientX, e.clientY); }, { passive: true });
document.addEventListener('focusin', e => {
    const el = candidato(e.target);
    if (el) { const r = el.getBoundingClientRect(); mostrar(el, r.left, r.bottom - 10); }
});
document.addEventListener('focusout', ocultar);
document.addEventListener('scroll', ocultar, true);
document.addEventListener('mousedown', ocultar);
