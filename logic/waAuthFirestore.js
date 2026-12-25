const { obtenerFirestore, obtenerNombreColeccion } = require('./firebase');

function obtenerColeccionAuth(firestore) {
  const prefijo = obtenerNombreColeccion();
  return firestore.collection(`${prefijo}_wa_auth`);
}

function docIdClave(type, id) {
  const codificado = Buffer.from(`${type}::${id}`, 'utf8').toString('base64url');
  return `k_${codificado}`;
}

/**
 * Verifica si existe una sesión guardada de WhatsApp (creds) en Firestore.
 */
async function tieneSesionGuardadaEnFirestore() {
  const firestore = obtenerFirestore();
  if (!firestore) return false;
  const snap = await obtenerColeccionAuth(firestore).doc('creds').get();
  return snap.exists;
}

/**
 * Elimina todos los documentos de autenticación de WhatsApp en Firestore.
 */
async function limpiarSesionEnFirestore() {
  const firestore = obtenerFirestore();
  if (!firestore) return;
  const col = obtenerColeccionAuth(firestore);
  const snapshot = await col.get();
  if (snapshot.empty) return;

  // Borrar en lotes de máximo 400 documentos (límite de Firestore es 500)
  const docs = snapshot.docs;
  for (let i = 0; i < docs.length; i += 400) {
    const batch = firestore.batch();
    for (const doc of docs.slice(i, i + 400)) {
      batch.delete(doc.ref);
    }
    await batch.commit();
  }
}

/**
 * Adaptador de estado de autenticación de Baileys respaldado en Firestore.
 * Permite que la sesión de WhatsApp sobreviva reinicios en Render.
 */
async function useFirestoreAuthState(baileys) {
  const firestore = obtenerFirestore();
  if (!firestore) {
    throw new Error('Firestore no está configurado.');
  }

  const { initAuthCreds, BufferJSON, proto } = baileys;
  const col = obtenerColeccionAuth(firestore);

  async function leerDoc(docId) {
    const snap = await col.doc(docId).get();
    if (!snap.exists) return null;
    const raw = snap.data()?.json;
    if (!raw) return null;
    return JSON.parse(raw, BufferJSON.reviver);
  }

  async function escribirDoc(docId, data) {
    const json = JSON.stringify(data, BufferJSON.replacer);
    await col.doc(docId).set({
      json,
      updatedAt: new Date().toISOString()
    });
  }

  const creds = (await leerDoc('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!Array.isArray(ids) || ids.length === 0) return data;

          const refs = ids.map((id) => col.doc(docIdClave(type, id)));
          const snaps = await firestore.getAll(...refs);

          snaps.forEach((snap, idx) => {
            const id = ids[idx];
            if (!snap.exists) return;
            const raw = snap.data()?.json;
            if (!raw) return;
            let value = JSON.parse(raw, BufferJSON.reviver);
            if (type === 'app-state-sync-key' && value && proto?.Message?.AppStateSyncKeyData) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          });

          return data;
        },
        set: async (data) => {
          const operaciones = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const ref = col.doc(docIdClave(category, id));
              if (value) {
                operaciones.push({
                  tipo: 'set',
                  ref,
                  json: JSON.stringify(value, BufferJSON.replacer)
                });
              } else {
                operaciones.push({ tipo: 'delete', ref });
              }
            }
          }

          for (let i = 0; i < operaciones.length; i += 400) {
            const batch = firestore.batch();
            const ahora = new Date().toISOString();
            for (const op of operaciones.slice(i, i + 400)) {
              if (op.tipo === 'set') {
                batch.set(op.ref, { json: op.json, updatedAt: ahora });
              } else {
                batch.delete(op.ref);
              }
            }
            await batch.commit();
          }
        }
      }
    },
    saveCreds: async () => {
      await escribirDoc('creds', creds);
    }
  };
}

module.exports = {
  useFirestoreAuthState,
  tieneSesionGuardadaEnFirestore,
  limpiarSesionEnFirestore
};
