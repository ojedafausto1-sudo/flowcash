// ══════════════════════════════════════════════════════════════
//  FLOWCASH BACKUP — Google Apps Script (proyecto "FlowCash Backup")
//
//  Para actualizarlo:
//  1. Abrí el proyecto "FlowCash Backup" en script.google.com.
//  2. Borrá todo Código.gs, pegá este archivo completo y guardá.
//  3. Elegí la función "probar", tocá Ejecutar y aceptá los permisos.
//  4. Implementar → Administrar las implementaciones → lápiz →
//     Versión: "Nueva versión"; Usuarios con acceso: "Cualquier persona"
//     → Implementar. La URL queda igual.
//     (Con "Cualquier persona que tenga una Cuenta de Google" los envíos de
//     la app rebotan en el login. Abrilo recién con ESTE código puesto: el
//     anterior no controlaba quién pedía los datos.)
//
//  Cada pedido trae el token de sesión de Firebase. El uid y el email salen
//  de ese token, nunca del cuerpo del pedido: nadie puede leer ni escribir
//  el backup de otro.
// ══════════════════════════════════════════════════════════════

const SHEET_NAME_BACKUP = 'Backups';
const SHEET_NAME_USERS  = 'Usuarios';
const SHEET_NAME_LOG    = 'Log';

const FB_PROJECT  = 'flowcash-3d95a';
const ADMIN_EMAIL = 'ojedafausto1@gmail.com';
const MAX_CELDA   = 49000; // Sheets admite 50.000 caracteres por celda

const ENCABEZADOS = {
  [SHEET_NAME_BACKUP]: ['timestamp', 'email', 'uid', 'datos_json', 'total_movimientos', 'version'],
  [SHEET_NAME_USERS]:  ['email', 'uid', 'nombre', 'ultimo_backup', 'total_movimientos'],
  [SHEET_NAME_LOG]:    ['timestamp', 'accion', 'detalle'],
};

// Devuelve la hoja; si falta, la crea. Nunca borra contenido.
function hoja(nombre) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(nombre);
  if (!sh) sh = ss.insertSheet(nombre);
  if (sh.getLastRow() === 0) sh.appendRow(ENCABEZADOS[nombre]);
  return sh;
}

// Ejecutala una vez a mano: pide los permisos y confirma que las hojas existen.
function probar() {
  [SHEET_NAME_BACKUP, SHEET_NAME_USERS, SHEET_NAME_LOG].forEach(hoja);
  const r = usuarioDelToken('token.de.prueba');
  console.log(r === null ? 'OK: hojas listas y los tokens falsos se rechazan' : 'MAL: aceptó un token falso');
}

// ── Quién pide ────────────────────────────────────────────────
// Lee uid y email del token y le pregunta a Firestore si es auténtico:
// si está vencido, alterado o es de otro proyecto, contesta 401.
function usuarioDelToken(token) {
  try {
    if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
    const parte  = token.split('.')[1];
    const base64 = parte + '='.repeat((4 - parte.length % 4) % 4);
    const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(base64)).getDataAsString('UTF-8'));
    if (claims.aud !== FB_PROJECT || !claims.sub) return null;

    const url = 'https://firestore.googleapis.com/v1/projects/' + FB_PROJECT +
                '/databases/(default)/documents/users/' + encodeURIComponent(claims.sub) + '?mask.fieldPaths=status';
    const code = UrlFetchApp.fetch(url, {
      headers: {Authorization: 'Bearer ' + token},
      muteHttpExceptions: true,
    }).getResponseCode();
    if (code !== 200) return null;

    return {uid: claims.sub, email: String(claims.email || '').toLowerCase()};
  } catch (err) {
    return null;
  }
}

// ── Endpoint ──────────────────────────────────────────────────
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const user = usuarioDelToken(body.idToken);
    if (!user) return jsonResponse({ok: false, error: 'Sesión inválida'});

    if (body.action === 'backup')  return jsonResponse(guardarBackup(user, body));
    if (body.action === 'restore') return jsonResponse(obtenerBackup(user, body));
    if (body.action === 'history') return jsonResponse(historialBackups(user));
    if (body.action === 'list') {
      if (user.email !== ADMIN_EMAIL) return jsonResponse({ok: false, error: 'Sin permiso'});
      return jsonResponse(listarUsuarios());
    }
    return jsonResponse({ok: false, error: 'Acción desconocida'});
  } catch (err) {
    console.error(err);
    return jsonResponse({ok: false, error: 'Error interno'});
  }
}

function doGet() {
  return jsonResponse({ok: true, msg: 'FlowCash Backup activo'});
}

// ── Guardar ───────────────────────────────────────────────────
function guardarBackup(user, body) {
  const datos = body.datos;
  if (!datos || typeof datos !== 'object') return {ok: false, error: 'Faltan datos'};

  const celda = empaquetar(datos);
  if (celda.length > MAX_CELDA) return {ok: false, error: 'Backup demasiado grande'};

  const timestamp = new Date().toISOString();
  const totalMovs = Array.isArray(datos.movimientos) ? datos.movimientos.length : 0;
  const nombre    = textoSeguro(datos.name || user.email.split('@')[0]);
  const email     = textoSeguro(user.email);
  const version   = textoSeguro(body.version || '1');

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    hoja(SHEET_NAME_BACKUP).appendRow([timestamp, email, user.uid, celda, totalMovs, version]);

    const usersSh = hoja(SHEET_NAME_USERS);
    const fila    = usersSh.getDataRange().getValues().findIndex((r, i) => i > 0 && r[1] === user.uid);
    const valores = [email, user.uid, nombre, timestamp, totalMovs];
    if (fila > 0) usersSh.getRange(fila + 1, 1, 1, 5).setValues([valores]);
    else usersSh.appendRow(valores);

    hoja(SHEET_NAME_LOG).appendRow([timestamp, 'backup', email + ' — ' + totalMovs + ' movimientos']);
  } finally {
    lock.releaseLock();
  }
  return {ok: true, msg: 'Backup guardado: ' + totalMovs + ' movimientos', timestamp};
}

// ── Leer (siempre lo propio) ──────────────────────────────────
function filasDe(uid) {
  return hoja(SHEET_NAME_BACKUP).getDataRange().getValues().slice(1)
    .filter(r => r[2] === uid)
    .sort((a, b) => new Date(b[0]) - new Date(a[0]));
}

function obtenerBackup(user, body) {
  const filas = filasDe(user.uid);
  if (!filas.length) return {ok: false, error: 'No hay backups'};

  let fila = filas[0];
  if (body.fecha) {
    const f = new Date(body.fecha);
    fila = filas.reduce((mejor, r) =>
      Math.abs(new Date(r[0]) - f) < Math.abs(new Date(mejor[0]) - f) ? r : mejor);
  }
  let datos;
  try { datos = desempaquetar(fila[3]); }
  catch (err) { return {ok: false, error: 'JSON corrupto en el backup'}; }
  return {ok: true, email: user.email, uid: user.uid, timestamp: fila[0],
          movimientos: (datos.movimientos || []).length, datos};
}

function historialBackups(user) {
  return {ok: true, historial: filasDe(user.uid).slice(0, 30)
    .map(r => ({timestamp: r[0], movimientos: r[4], version: r[5]}))};
}

function listarUsuarios() {
  const usuarios = hoja(SHEET_NAME_USERS).getDataRange().getValues().slice(1)
    .filter(r => r[0])
    .map(r => ({email: r[0], uid: r[1], nombre: r[2], ultimo_backup: r[3], movimientos: r[4]}))
    .sort((a, b) => new Date(b.ultimo_backup) - new Date(a.ultimo_backup));
  return {ok: true, usuarios};
}

// ── Limpieza (activador automático) ───────────────────────────
// Deja los 5 últimos de cada usuario y todo lo de los últimos 30 días.
function limpiarBackupsViejos() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh     = hoja(SHEET_NAME_BACKUP);
    const data   = sh.getDataRange().getValues();
    const limite = new Date();
    limite.setDate(limite.getDate() - 30);

    const porUsuario = {};
    for (let i = 1; i < data.length; i++) {
      const uid = data[i][2];
      (porUsuario[uid] = porUsuario[uid] || []).push({row: i + 1, fecha: new Date(data[i][0])});
    }
    const borrar = [];
    Object.keys(porUsuario).forEach(uid => {
      porUsuario[uid].sort((a, b) => b.fecha - a.fecha).slice(5)
        .forEach(r => { if (r.fecha < limite) borrar.push(r.row); });
    });
    borrar.sort((a, b) => b - a).forEach(row => sh.deleteRow(row));
    hoja(SHEET_NAME_LOG).appendRow([new Date().toISOString(), 'limpieza', borrar.length + ' backups viejos eliminados']);
  } finally {
    lock.releaseLock();
  }
}

// ── Helpers ───────────────────────────────────────────────────
// Si el JSON no entra en una celda, lo guarda comprimido.
function empaquetar(datos) {
  const json = JSON.stringify(datos);
  if (json.length <= MAX_CELDA) return json;
  return 'gz:' + Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(json, 'application/json')).getBytes());
}

function desempaquetar(celda) {
  const s = String(celda);
  if (s.indexOf('gz:') !== 0) return JSON.parse(s);
  const blob = Utilities.newBlob(Utilities.base64Decode(s.slice(3)), 'application/x-gzip');
  return JSON.parse(Utilities.ungzip(blob).getDataAsString('UTF-8'));
}

// Evita que un nombre como "=IMPORTXML(...)" se ejecute como fórmula en la hoja.
function textoSeguro(v) {
  const s = String(v).slice(0, 200);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function jsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
