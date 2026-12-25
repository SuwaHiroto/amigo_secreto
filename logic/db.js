const fs = require('fs');
const path = require('path');
const { usaFirestore, obtenerFirestore, obtenerNombreColeccion } = require('./firebase');

const ROOT_DIR = path.join(__dirname, '..');
const DEFAULT_DB_PATH = path.join(ROOT_DIR, 'data', 'db.json');

const PLANTILLA_RECORDATORIO_DEFECTO =
  '🔔 ¡Hola {nombre}!\n\n' +
  'Recordatorio de *Amigo Secreto Familiar {anio}* ({dias_restantes_texto}).\n\n' +
  'Recuerda que te tocó regalarle a:\n' +
  '🎁 *{amigo_secreto}* ({familia_amigo})\n\n' +
  '🤫 ¡Sigue guardando el secreto!';

function crearConfigRecordatoriosDefecto() {
  return {
    activo: false,
    fecha_intercambio: '',
    frecuencia_dias: 15,
    hora_envio: '10:00',
    auto_borrar: true,
    proximo_envio: null,
    ultimo_envio: null,
    estado_pendiente: null,
    plantilla: PLANTILLA_RECORDATORIO_DEFECTO,
    historial: []
  };
}

function normalizarDB(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const recDefecto = crearConfigRecordatoriosDefecto();
  const recActual = base.recordatorios && typeof base.recordatorios === 'object'
    ? base.recordatorios
    : {};

  return {
    anio_actual: Number(base.anio_actual) || new Date().getFullYear(),
    sorteo_realizado: Boolean(base.sorteo_realizado),
    fecha_sorteo: base.fecha_sorteo || null,
    participantes: Array.isArray(base.participantes) ? base.participantes : [],
    asignaciones: Array.isArray(base.asignaciones) ? base.asignaciones : [],
    pares_anio_anterior: Array.isArray(base.pares_anio_anterior) ? base.pares_anio_anterior : [],
    recordatorios: {
      ...recDefecto,
      ...recActual,
      frecuencia_dias: Math.max(1, Number(recActual.frecuencia_dias) || recDefecto.frecuencia_dias),
      historial: Array.isArray(recActual.historial) ? recActual.historial : []
    }
  };
}

/**
 * Resuelve la ruta del JSON de datos usando la variable de entorno DB_PATH.
 * Si no está definida, usa data/db.json por defecto.
 */
function obtenerRutaDB() {
  const envPath = (process.env.DB_PATH || '').trim();
  if (!envPath) {
    return DEFAULT_DB_PATH;
  }
  return path.isAbsolute(envPath) ? envPath : path.resolve(ROOT_DIR, envPath);
}

function obtenerModoAlmacenamiento() {
  return usaFirestore() ? 'firestore' : 'json_local';
}

function leerArchivoLocalSync(ruta) {
  const raw = fs.readFileSync(ruta, 'utf8');
  return normalizarDB(JSON.parse(raw));
}

function guardarArchivoLocalSync(data, ruta) {
  const dir = path.dirname(ruta);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${ruta}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(normalizarDB(data), null, 2), 'utf8');
  fs.renameSync(tmpPath, ruta);
}

/**
 * Lee el estado completo desde Firestore (si está configurado) o desde JSON local.
 */
async function leerDB(rutaPersonalizada) {
  if (!rutaPersonalizada && usaFirestore()) {
    const db = obtenerFirestore();
    const docRef = db.collection(obtenerNombreColeccion()).doc('estado');
    const snap = await docRef.get();

    if (snap.exists) {
      return normalizarDB(snap.data());
    }

    // Semilla inicial en Firestore usando el JSON local configurado si existe
    let semilla;
    try {
      const rutaLocal = obtenerRutaDB();
      if (fs.existsSync(rutaLocal)) {
        semilla = leerArchivoLocalSync(rutaLocal);
      } else {
        semilla = normalizarDB({});
      }
    } catch (_) {
      semilla = normalizarDB({});
    }

    await docRef.set(semilla);
    return semilla;
  }

  return leerArchivoLocalSync(rutaPersonalizada || obtenerRutaDB());
}

/**
 * Persiste el estado completo en Firestore (si está configurado) o atómicamente en JSON local.
 */
async function guardarDB(data, rutaPersonalizada) {
  const limpio = normalizarDB(data);

  if (!rutaPersonalizada && usaFirestore()) {
    const db = obtenerFirestore();
    const docRef = db.collection(obtenerNombreColeccion()).doc('estado');
    await docRef.set(limpio);
    return;
  }

  guardarArchivoLocalSync(limpio, rutaPersonalizada || obtenerRutaDB());
}

module.exports = {
  DB_PATH: DEFAULT_DB_PATH,
  PLANTILLA_RECORDATORIO_DEFECTO,
  crearConfigRecordatoriosDefecto,
  normalizarDB,
  obtenerRutaDB,
  obtenerModoAlmacenamiento,
  usaFirestore,
  leerDB,
  guardarDB
};
