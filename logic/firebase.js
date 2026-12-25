const fs = require('fs');
const path = require('path');

let firestoreInstance = null;
let firebaseInicializado = false;

/**
 * Detecta si las credenciales de Firebase/Firestore están configuradas en el entorno.
 */
function usaFirestore() {
  return Boolean(
    (process.env.FIREBASE_SERVICE_ACCOUNT_JSON && process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim()) ||
    (process.env.FIREBASE_SERVICE_ACCOUNT_PATH && process.env.FIREBASE_SERVICE_ACCOUNT_PATH.trim())
  );
}

function parsearCredenciales() {
  const jsonEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (jsonEnv) {
    // Soporta tanto JSON directo como JSON codificado en Base64 (útil en Render)
    try {
      if (jsonEnv.startsWith('{')) {
        return JSON.parse(jsonEnv);
      }
      const decodificado = Buffer.from(jsonEnv, 'base64').toString('utf8');
      return JSON.parse(decodificado);
    } catch (err) {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT_JSON no tiene un JSON (ni Base64) válido: ' + err.message
      );
    }
  }

  const rutaEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim();
  if (rutaEnv) {
    const rutaAbs = path.isAbsolute(rutaEnv)
      ? rutaEnv
      : path.resolve(__dirname, '..', rutaEnv);
    const contenido = fs.readFileSync(rutaAbs, 'utf8');
    return JSON.parse(contenido);
  }

  return null;
}

/**
 * Inicializa Firebase Admin SDK de forma perezosa y retorna la instancia de Firestore.
 */
function obtenerFirestore() {
  if (!usaFirestore()) {
    return null;
  }

  if (firestoreInstance) {
    return firestoreInstance;
  }

  const admin = require('firebase-admin');
  if (!firebaseInicializado && admin.apps.length === 0) {
    const credenciales = parsearCredenciales();
    admin.initializeApp({
      credential: admin.credential.cert(credenciales)
    });
    firebaseInicializado = true;
  }

  firestoreInstance = admin.firestore();
  return firestoreInstance;
}

function obtenerNombreColeccion() {
  return (process.env.FIRESTORE_COLLECTION || 'amigo_secreto').trim();
}

module.exports = {
  usaFirestore,
  obtenerFirestore,
  obtenerNombreColeccion
};
