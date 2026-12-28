import { aplicarTemaCharts } from './tema.js';
import { supabaseClient, state, fetchCore, fetchVista, fetchAll } from './db.js';
import { checkUser } from './auth.js';
import { renderDashboard } from './dashboard.js';
import './reporte-dashboard.js';
import './reporte-logros.js';
import './texto-completo.js';
import { renderTabla, openModal, closeModal, saveTask, editTask, deleteTask, restaurarTask, duplicateTask, openModalCDE, closeModalCDE, confirmarTransicion } from './tabla.js';
import { renderKanban, onDragStart, onDragEnd, onDragOver, onDragLeave, onDrop } from './kanban.js';
import { renderEisenhower } from './eisenhower.js';
import { renderConfig, openGrupoModal, closeGrupoModal, saveGrupo, deleteGrupo, openCargoModal, closeCargoModal, saveCargo, openPropModal, closePropModal, saveProp, deleteProp, openCausaModal, closeCausaModal, saveCausa, deleteCausa, openSubcontrataModal, closeSubcontrataModal, saveSubcontrata, deleteSubcontrata } from './config.js';
import { renderMiTrabajo, renderManpower, openManpowerModal, closeManpowerModal, saveManpower } from './manpower.js';
import { renderRecursos, resetPeriodoRecursos } from './recursos.js';
import { renderGantt } from './gantt.js';
import { renderLogPlanos } from './planos.js';
import { renderRoster } from './roster.js';
import { renderRevizto } from './revizto.js';
import { renderAuditoria } from './auditoria.js';
import { renderVisor, liberarVisor } from './visor.js';
import { iniciarNotas } from './notas.js';

document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;
    const errorDiv = document.getElementById('login-error');
    const btn = document.getElementById('btn-login');

    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Validando...';
    btn.disabled = true;
    errorDiv.style.display = 'none';

    try {
        const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
        if (error) throw error;

        document.getElementById('login-screen').classList.add('hidden');
        document.getElementById('login-screen').style.display = 'none';
        document.getElementById('app-screen').classList.remove('hidden');
        document.getElementById('app-screen').classList.add('flex');
        
        await initApp(data.user);

    } catch (err) {
        btn.innerHTML = '<i class="fa-solid fa-arrow-right-to-bracket"></i> Ingresar';
        btn.disabled = false;
        errorDiv.innerText = err.message === 'Invalid login credentials' 
            ? "Correo o contraseña incorrectos." 
            : "Error de conexión: " + err.message;
        errorDiv.style.display = 'block';
    }
});

document.getElementById('btn-logout').addEventListener('click', async () => {
    await supabaseClient.auth.signOut();
    location.reload();
});

async function initApp(user) {
    state.currentUser = user;
    
        const { data: perfil } = await supabaseClient
        .from('perfiles')
        .select('*')
        .eq('id', user.id)
        .maybeSingle();

    // Dado de baja (sql/021): Supabase ya no lo deja entrar; si quedó una sesión abierta, se cierra.
    if (perfil?.dado_de_baja_en) {
        await supabaseClient.auth.signOut();
        alert('Tu usuario fue dado de baja. Si crees que es un error, contacta al administrador.');
        location.reload();
        return;
    }

    // Normalización estricta del rol.
    // El rol de autorización SOLO viene de `rol`. `cargo` es etiqueta de UI.
    // Si `rol` está vacío o desconocido, queda como visitante (solo lectura, mínimo privilegio; sql/020).
    const ROLES_VALIDOS = ['admin', 'coordinador_bim', 'supervisor_bim', 'operador', 'visitante'];
    const rolRaw = perfil?.rol ? String(perfil.rol).trim().toLowerCase() : '';
    state.currentRol = ROLES_VALIDOS.includes(rolRaw) ? rolRaw : 'visitante';
    state.currentCargo = perfil?.cargo ? String(perfil.cargo).trim() : '';

    // Autorización por rol EXCLUSIVAMENTE.
    // `cargo` NO otorga permisos. Solo se usa para mostrar en UI.
    state.isAdmin        = state.currentRol === 'admin' || state.currentRol === 'coordinador_bim';
    state.isCoordinador  = state.currentRol === 'coordinador_bim';
    state.isSupervisor   = state.currentRol === 'supervisor_bim';
    state.isModelador    = state.currentRol === 'operador';
    state.isVisitante    = state.currentRol === 'visitante';
    document.body.classList.toggle('modo-visitante', state.isVisitante);

    document.getElementById('user-display').innerText = user.email;
    document.getElementById('role-display').innerText = state.currentCargo || 'Sin Cargo';

    if (state.isAdmin || state.isCoordinador || state.isSupervisor) {
        document.getElementById('btn-new-task').classList.remove('hidden');
    }
        // Configuración: visible para admin y coordinador
    const puedeConfig = state.isAdmin || state.isCoordinador;
    document.getElementById('tab-config-btn').classList.toggle('hidden', !puedeConfig);

    // Visitante: solo lectura. Sin Mi trabajo ni Manpower (registro de horas); entra al Dashboard.
    document.querySelector('[data-tab="mitrabajo"]').classList.toggle('hidden', state.isVisitante);
    document.querySelector('[data-tab="manpower"]')?.classList.toggle('hidden', state.isVisitante);
    const inicio = state.isVisitante ? 'dashboard' : 'mitrabajo';

        await fetchCore();
    await fetchVista(inicio);
    window.switchTab(inicio);
    iniciarNotas();   // botón flotante Notas (todos menos visitante)
}

// Pestañas que un visitante no puede abrir (aunque llame a switchTab a mano)
const TABS_NO_VISITANTE = ['mitrabajo', 'manpower', 'config'];

window.switchTab = async function(tab) {
    if (state.isVisitante && TABS_NO_VISITANTE.includes(tab)) tab = 'dashboard';
    // Al salir del Visor 3D se libera la memoria de los modelos abiertos
    if (state.currentTab === 'visor' && tab !== 'visor') liberarVisor();
    state.currentTab = tab;
    ['mitrabajo', 'dashboard', 'revizto', 'tabla', 'roster', 'kanban', 'eisenhower', 'gantt', 'manpower', 'recursos','log-planos', 'auditoria', 'visor', 'config'].forEach(t => {
        const btn = document.querySelector(`[data-tab="${t}"]`);
        if(btn) btn.classList.toggle('tab-active', t === tab);
    });

    window.toggleSidebarMovil(false);

    // Recursos siempre arranca en "Todo el proyecto" al entrar a la pestaña.
    if (tab === 'recursos') resetPeriodoRecursos();

    // Cargar sólo lo que esta vista necesita y no esté ya en caché.
    await fetchVista(tab);
    window.renderView();
}

// Menú lateral: contraído/expandido (se recuerda en este navegador) y cajón en celular.
function aplicarSidebar(contraido) {
    document.getElementById('app-screen')?.classList.toggle('sidebar-contraido', contraido);
    const ic = document.getElementById('sidebar-toggle-icon');
    if (ic) ic.className = `fa-solid ${contraido ? 'fa-angles-right' : 'fa-angles-left'} fa-fw side-icon`;
}
window.toggleSidebar = function() {
    const contraido = !document.getElementById('app-screen')?.classList.contains('sidebar-contraido');
    aplicarSidebar(contraido);
    try { localStorage.setItem('sidebar_contraido', contraido ? '1' : '0'); } catch (e) { /* sin almacenamiento */ }
    // Las gráficas se ajustan al nuevo ancho
    setTimeout(() => window.dispatchEvent(new Event('resize')), 220);
};
window.toggleSidebarMovil = function(abrir) {
    const app = document.getElementById('app-screen');
    if (!app) return;
    app.classList.toggle('sidebar-abierto', abrir ?? !app.classList.contains('sidebar-abierto'));
};
try { aplicarSidebar(localStorage.getItem('sidebar_contraido') === '1'); } catch (e) { aplicarSidebar(false); }

window.renderView = function() {
    const container = document.getElementById('view-container');
    if (!container) return;
    container.innerHTML = '';
    if (state.currentTab === 'mitrabajo') renderMiTrabajo(container);
    else if (state.currentTab === 'dashboard') renderDashboard(container);
    else if (state.currentTab === 'revizto') renderRevizto(container);
    else if (state.currentTab === 'tabla') renderTabla(container);
    else if (state.currentTab === 'roster') renderRoster(container);
    else if (state.currentTab === 'kanban') renderKanban(container);
    else if (state.currentTab === 'eisenhower') renderEisenhower(container);
    else if (state.currentTab === 'gantt') renderGantt(container);
    else if (state.currentTab === 'log-planos') renderLogPlanos(container);
    else if (state.currentTab === 'manpower') renderManpower(container);
    else if (state.currentTab === 'recursos') renderRecursos(container);
    else if (state.currentTab === 'auditoria') renderAuditoria(container);
    else if (state.currentTab === 'visor') renderVisor(container);
    else if (state.currentTab === 'config') renderConfig(container);
}
window.openModal = openModal; window.closeModal = closeModal; window.saveTask = saveTask; window.editTask = editTask; window.deleteTask = deleteTask; window.restaurarTask = restaurarTask;
window.openModalCDE = openModalCDE; window.closeModalCDE = closeModalCDE; window.confirmarTransicion = confirmarTransicion;
window.onDragStart = onDragStart; window.onDragEnd = onDragEnd; window.onDragOver = onDragOver; window.onDragLeave = onDragLeave; window.onDrop = onDrop;
window.openGrupoModal = openGrupoModal; window.closeGrupoModal = closeGrupoModal; window.saveGrupo = saveGrupo; window.deleteGrupo = deleteGrupo;
window.openCargoModal = openCargoModal; window.closeCargoModal = closeCargoModal; window.saveCargo = saveCargo;
window.openPropModal = openPropModal; window.closePropModal = closePropModal; window.saveProp = saveProp; window.deleteProp = deleteProp;
window.openCausaModal = openCausaModal; window.closeCausaModal = closeCausaModal; window.saveCausa = saveCausa; window.deleteCausa = deleteCausa;
window.openManpowerModal = openManpowerModal; window.closeManpowerModal = closeManpowerModal; window.saveManpower = saveManpower;
window.fetchAll = fetchAll;
window.duplicateTask = duplicateTask;
window.openSubcontrataModal = openSubcontrataModal; window.closeSubcontrataModal = closeSubcontrataModal; window.saveSubcontrata = saveSubcontrata; window.deleteSubcontrata = deleteSubcontrata;

window.addEventListener('DOMContentLoaded', async () => {
    const user = await checkUser();
    if (user) {
        document.getElementById('login-screen').classList.add('hidden');
        document.getElementById('login-screen').style.display = 'none';
        document.getElementById('app-screen').classList.remove('hidden');
        document.getElementById('app-screen').classList.add('flex');
        await initApp(user);
    }
});

window.togglePassword = function() {
    const passInput = document.getElementById('login-password');
    const eyeIcon = document.getElementById('eye-icon');
    
    if (passInput.type === 'password') {
        passInput.type = 'text';
        eyeIcon.classList.remove('fa-eye');
        eyeIcon.classList.add('fa-eye-slash');
    } else {
        passInput.type = 'password';
        eyeIcon.classList.remove('fa-eye-slash');
        eyeIcon.classList.add('fa-eye');
    }
};

document.addEventListener('DOMContentLoaded', () => {
    const passInput = document.getElementById('login-password');
    const eyeBtn = document.querySelector('#login-password + button');
    
    if (passInput && eyeBtn) {
        eyeBtn.style.opacity = '0';
        eyeBtn.style.pointerEvents = 'none';
        
        passInput.addEventListener('input', (e) => {
            if (e.target.value.length > 0) {
                eyeBtn.style.opacity = '1';
                eyeBtn.style.pointerEvents = 'auto';
            } else {
                eyeBtn.style.opacity = '0';
                eyeBtn.style.pointerEvents = 'none';
                passInput.type = 'password';
                const eyeIcon = document.getElementById('eye-icon');
                if (eyeIcon) {
                    eyeIcon.classList.remove('fa-eye-slash');
                    eyeIcon.classList.add('fa-eye');
                }
            }
        });
    }
});

window.toggleDarkMode = function() {
    const html = document.documentElement;
    const icon = document.getElementById('dark-mode-icon');
    
    if (html.classList.contains('dark')) {
        html.classList.remove('dark');
        localStorage.setItem('theme', 'light');
        icon.classList.remove('fa-sun');
        icon.classList.add('fa-moon');
    } else {
        html.classList.add('dark');
        localStorage.setItem('theme', 'dark');
        icon.classList.remove('fa-moon');
        icon.classList.add('fa-sun');
    }
    // Las gráficas no leen CSS: se redibuja la vista con los colores del tema nuevo.
    aplicarTemaCharts();
    if (document.getElementById('view-container')?.children.length) window.renderView();
};

window.addEventListener('DOMContentLoaded', () => {
    if (localStorage.getItem('theme') === 'dark' || (!('theme' in localStorage) && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.classList.add('dark');
        const icon = document.getElementById('dark-mode-icon');
        if (icon) {
            icon.classList.remove('fa-moon');
            icon.classList.add('fa-sun');
        }
    }
    aplicarTemaCharts();
});
