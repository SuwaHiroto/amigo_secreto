require('dotenv').config();
const express = require('express');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  leerDB,
  guardarDB,
  obtenerRutaDB,
  obtenerModoAlmacenamiento,
  PLANTILLA_RECORDATORIO_DEFECTO
} = require('./logic/db');
const { descifrarReceptor, hashPar, compararPinSeguro } = require('./logic/crypto');
const { crearAsignacionesCifradas } = require('./logic/sorteo');
const { gestorWhatsApp } = require('./logic/whatsapp');
const {
  calcularProximoEnvio,
  ejecutarEnvioRecordatorio,
  verificarYEjecutarRecordatorio,
  iniciarPlanificador
} = require('./logic/recordatorios');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const SECRET_KEY = process.env.SECRET_KEY;
const ADMIN_PIN = process.env.ADMIN_PIN;

if (!SECRET_KEY || SECRET_KEY.trim().length < 8) {
  console.error('ERROR: Configura SECRET_KEY (mínimo 8 caracteres) en las variables de entorno / .env');
  process.exit(1);
}

if (!ADMIN_PIN || ADMIN_PIN.trim().length === 0) {
  console.error('ERROR: Configura ADMIN_PIN en las variables de entorno / .env');
  process.exit(1);
}

/**
 * Obtiene la dirección IPv4 local más probable para la red Wi-Fi/LAN.
 */
function obtenerIPLocal() {
  const interfaces = os.networkInterfaces();
  const candidatas = [];

  for (const [nombre, direcciones] of Object.entries(interfaces)) {
    if (!direcciones) continue;
    for (const dir of direcciones) {
      if (dir.family !== 'IPv4' || dir.internal) continue;

      const nombreLower = nombre.toLowerCase();
      const esVirtual =
        nombreLower.includes('virtual') ||
        nombreLower.includes('vethernet') ||
        nombreLower.includes('wsl') ||
        nombreLower.includes('docker') ||
        nombreLower.includes('vmware') ||
        nombreLower.includes('vbox');

      const esWifi =
        nombreLower.includes('wi-fi') ||
        nombreLower.includes('wifi') ||
        nombreLower.includes('wlan') ||
        nombreLower.includes('en0');

      const esRedPrivadaComun =
        dir.address.startsWith('192.168.') ||
        dir.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(dir.address);

      let prioridad = 0;
      if (!esVirtual) prioridad += 10;
      if (esWifi) prioridad += 5;
      if (esRedPrivadaComun) prioridad += 3;

      candidatas.push({ address: dir.address, nombre, prioridad });
    }
  }

  candidatas.sort((a, b) => b.prioridad - a.prioridad);
  return candidatas.length > 0 ? candidatas[0].address : 'localhost';
}

/**
 * URL base pública (PUBLIC_URL en Render o IP Wi-Fi local).
 */
function obtenerBaseUrl() {
  const publica = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (publica) return publica;
  return `http://${obtenerIPLocal()}:${PORT}`;
}

function sanitizarTelefono(telefono) {
  return String(telefono || '').replace(/[^\d]/g, '');
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Middleware de autenticación para rutas de administrador.
 */
function requerirAdmin(req, res, next) {
  const pin = req.headers['x-admin-pin'];
  if (!pin || !compararPinSeguro(String(pin), String(ADMIN_PIN))) {
    return res.status(401).json({ error: 'PIN de administrador inválido o ausente.' });
  }
  return next();
}

// ============================================================================
// HEALTHCHECK PARA UPTIMEROBOT / RENDER (SIN DATOS SENSIBLES)
// ============================================================================

app.get('/health', (req, res) => {
  return res.json({
    ok: true,
    uptime_s: Math.floor(process.uptime()),
    almacenamiento: obtenerModoAlmacenamiento(),
    whatsapp: gestorWhatsApp.estado
  });
});

// ============================================================================
// RUTAS PÚBLICAS (PARTICIPANTES)
// ============================================================================

app.get('/api/participantes/publico', async (req, res) => {
  try {
    const db = await leerDB();
    const participantes = db.participantes.map((p) => ({
      id: p.id,
      nombre: p.nombre,
      familia_id: p.familia_id
    }));

    return res.json({
      anio_actual: db.anio_actual,
      sorteo_realizado: db.sorteo_realizado,
      participantes
    });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo cargar la lista de participantes.' });
  }
});

app.get('/api/ver/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token) {
      return res.status(400).json({ error: 'Token requerido.' });
    }

    const db = await leerDB();
    const asignacion = db.asignaciones.find((a) => a.token === token);
    if (!asignacion) {
      return res.status(404).json({
        error: 'Enlace inválido o expirado. Solicita tu enlace actualizado al organizador.'
      });
    }

    const participante = db.participantes.find((p) => p.id === asignacion.participante_id);
    if (!participante) {
      return res.status(404).json({ error: 'Participante no encontrado.' });
    }

    // No revela el receptor aquí; requiere acción explícita del participante en POST /revelar
    return res.json({
      anio_actual: db.anio_actual,
      participante: {
        nombre: participante.nombre,
        familia_id: participante.familia_id
      },
      visto: Boolean(asignacion.visto),
      fecha_visto: asignacion.fecha_visto
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error al consultar el enlace del participante.' });
  }
});

app.post('/api/ver/:token/revelar', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token) {
      return res.status(400).json({ error: 'Token requerido.' });
    }

    const db = await leerDB();
    const asignacion = db.asignaciones.find((a) => a.token === token);
    if (!asignacion) {
      return res.status(404).json({
        error: 'Enlace inválido o expirado. Solicita tu enlace actualizado al organizador.'
      });
    }

    const participante = db.participantes.find((p) => p.id === asignacion.participante_id);
    if (!participante) {
      return res.status(404).json({ error: 'Participante no encontrado.' });
    }

    const receptorId = descifrarReceptor(asignacion.receptor_cifrado, SECRET_KEY);
    const receptor = db.participantes.find((p) => p.id === receptorId);
    if (!receptor) {
      return res.status(500).json({ error: 'No se encontró el destinatario asignado.' });
    }

    if (!asignacion.visto) {
      asignacion.visto = true;
      asignacion.fecha_visto = new Date().toISOString();
      await guardarDB(db);
    }

    return res.json({
      anio_actual: db.anio_actual,
      participante: {
        nombre: participante.nombre,
        familia_id: participante.familia_id
      },
      amigo_secreto: {
        nombre: receptor.nombre,
        familia_id: receptor.familia_id
      },
      visto: asignacion.visto,
      fecha_visto: asignacion.fecha_visto
    });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo descifrar tu Amigo Secreto.' });
  }
});

// ============================================================================
// RUTAS DE ADMINISTRADOR (ADMIN CIEGO — NUNCA EXPONE QUIÉN REGALA A QUIÉN)
// ============================================================================

app.post('/api/admin/login', (req, res) => {
  const { pin } = req.body || {};
  if (!pin || !compararPinSeguro(String(pin), String(ADMIN_PIN))) {
    return res.status(401).json({ error: 'PIN incorrecto.' });
  }
  return res.json({ ok: true });
});

app.get('/api/admin/estado', requerirAdmin, async (req, res) => {
  try {
    const db = await leerDB();
    const ipLocal = obtenerIPLocal();
    const baseUrl = obtenerBaseUrl();
    const mapaAsignaciones = new Map(db.asignaciones.map((a) => [a.participante_id, a]));

    // IMPORTANTE: Nunca incluir receptor_cifrado, receptor_id ni nombres del historial
    const participantes = db.participantes.map((p) => {
      const asig = mapaAsignaciones.get(p.id);
      let estado = 'Sin sorteo';
      if (asig) {
        if (asig.visto || asig.wa_estado === 'visto') {
          estado = 'Visto';
        } else if (asig.wa_estado === 'recibido') {
          estado = 'Recibido';
        } else if (asig.wa_estado === 'enviado') {
          estado = 'Enviado';
        } else if (asig.wa_estado === 'error') {
          estado = 'Error envío';
        } else {
          estado = 'Pendiente';
        }
      }

      return {
        id: p.id,
        nombre: p.nombre,
        familia_id: p.familia_id,
        telefono: p.telefono,
        estado,
        fecha_visto: asig ? asig.fecha_visto : null,
        wa_estado: asig ? asig.wa_estado || 'sin_enviar' : null,
        wa_fecha_envio: asig ? asig.wa_fecha_envio || null : null,
        wa_error: asig ? asig.wa_error || null : null,
        wa_autoborrado: asig ? Boolean(asig.wa_autoborrado) : false,
        es_organizador_wa: gestorWhatsApp.esMiNumero(p.telefono),
        token: asig ? asig.token : null,
        enlace_personal: asig ? `${baseUrl}/ver.html?token=${asig.token}` : null
      };
    });

    const familiasUnicas = [...new Set(db.participantes.map((p) => p.familia_id))].sort();

    return res.json({
      anio_actual: db.anio_actual,
      sorteo_realizado: db.sorteo_realizado,
      fecha_sorteo: db.fecha_sorteo,
      ip_local: ipLocal,
      puerto: PORT,
      base_url: baseUrl,
      almacenamiento: obtenerModoAlmacenamiento(),
      historial_anterior_count: Array.isArray(db.pares_anio_anterior) ? db.pares_anio_anterior.length : 0,
      familias: familiasUnicas,
      participantes,
      recordatorios: db.recordatorios
    });
  } catch (err) {
    return res.status(500).json({ error: 'Error al leer el estado del sorteo.' });
  }
});

app.post('/api/admin/participantes', requerirAdmin, async (req, res) => {
  try {
    const { nombre, familia_id, telefono } = req.body || {};
    const nombreLimpio = String(nombre || '').trim();
    const familiaLimpia = String(familia_id || '').trim();
    const telefonoLimpio = sanitizarTelefono(telefono);

    if (!nombreLimpio || !familiaLimpia || !telefonoLimpio) {
      return res.status(400).json({
        error: 'Nombre, Familia y Teléfono (con código de país) son obligatorios.'
      });
    }

    const db = await leerDB();
    const nuevoParticipante = {
      id: `p_${crypto.randomBytes(4).toString('hex')}`,
      nombre: nombreLimpio,
      familia_id: familiaLimpia,
      telefono: telefonoLimpio
    };

    db.participantes.push(nuevoParticipante);
    await guardarDB(db);

    return res.status(201).json({
      ok: true,
      participante: nuevoParticipante
    });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo agregar el participante.' });
  }
});

app.put('/api/admin/participantes/:id', requerirAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { nombre, familia_id, telefono } = req.body || {};
    const nombreLimpio = String(nombre || '').trim();
    const familiaLimpia = String(familia_id || '').trim();
    const telefonoLimpio = sanitizarTelefono(telefono);

    if (!nombreLimpio || !familiaLimpia || !telefonoLimpio) {
      return res.status(400).json({
        error: 'Nombre, Familia y Teléfono (con código de país) son obligatorios.'
      });
    }

    const db = await leerDB();
    const participante = db.participantes.find((p) => p.id === id);
    if (!participante) {
      return res.status(404).json({ error: 'Participante no encontrado.' });
    }

    const cambioFamilia = participante.familia_id !== familiaLimpia;
    participante.nombre = nombreLimpio;
    participante.familia_id = familiaLimpia;
    participante.telefono = telefonoLimpio;
    delete participante.correo;

    let sorteoReiniciado = false;
    if (cambioFamilia && db.sorteo_realizado) {
      db.asignaciones = [];
      db.sorteo_realizado = false;
      db.fecha_sorteo = null;
      sorteoReiniciado = true;
    }

    await guardarDB(db);

    return res.json({
      ok: true,
      participante,
      sorteo_reiniciado: sorteoReiniciado
    });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo actualizar el participante.' });
  }
});

app.delete('/api/admin/participantes/:id', requerirAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const db = await leerDB();
    const indice = db.participantes.findIndex((p) => p.id === id);
    if (indice === -1) {
      return res.status(404).json({ error: 'Participante no encontrado.' });
    }

    db.participantes.splice(indice, 1);

    let sorteoReiniciado = false;
    if (db.sorteo_realizado) {
      db.asignaciones = [];
      db.sorteo_realizado = false;
      db.fecha_sorteo = null;
      sorteoReiniciado = true;
    }

    await guardarDB(db);

    return res.json({
      ok: true,
      sorteo_reiniciado: sorteoReiniciado
    });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo eliminar el participante.' });
  }
});

app.post('/api/admin/sorteo', requerirAdmin, async (req, res) => {
  try {
    const { guardar_historial_anterior = true, anio_actual } = req.body || {};
    const db = await leerDB();

    let paresAnteriores = Array.isArray(db.pares_anio_anterior) ? [...db.pares_anio_anterior] : [];

    if (db.asignaciones.length > 0 && guardar_historial_anterior) {
      const nuevosHashes = [];
      for (const asig of db.asignaciones) {
        try {
          const receptorId = descifrarReceptor(asig.receptor_cifrado, SECRET_KEY);
          nuevosHashes.push(hashPar(asig.participante_id, receptorId, SECRET_KEY));
        } catch (_) {}
      }
      if (nuevosHashes.length > 0) {
        paresAnteriores = nuevosHashes;
      }
    }

    const nuevasAsignaciones = crearAsignacionesCifradas(
      db.participantes,
      paresAnteriores,
      SECRET_KEY
    );

    if (anio_actual && Number.isInteger(Number(anio_actual))) {
      db.anio_actual = Number(anio_actual);
    } else if (db.asignaciones.length > 0 && guardar_historial_anterior) {
      db.anio_actual = Number(db.anio_actual || new Date().getFullYear()) + 1;
    }

    db.pares_anio_anterior = paresAnteriores;
    db.asignaciones = nuevasAsignaciones;
    db.sorteo_realizado = true;
    db.fecha_sorteo = new Date().toISOString();

    await guardarDB(db);

    return res.json({
      ok: true,
      mensaje: `Sorteo ${db.anio_actual} ejecutado con éxito para ${nuevasAsignaciones.length} participantes.`,
      anio_actual: db.anio_actual,
      fecha_sorteo: db.fecha_sorteo,
      total_asignaciones: nuevasAsignaciones.length,
      historial_anterior_count: db.pares_anio_anterior.length
    });
  } catch (err) {
    return res.status(400).json({
      error: err.message || 'No se pudo ejecutar el sorteo.'
    });
  }
});

// ============================================================================
// RUTAS DE WHATSAPP AUTOMATIZADO (ADMIN CIEGO)
// ============================================================================

app.get('/api/admin/whatsapp/estado', requerirAdmin, (req, res) => {
  return res.json(gestorWhatsApp.obtenerEstadoPublicoAdmin());
});

app.post('/api/admin/whatsapp/conectar', requerirAdmin, async (req, res) => {
  try {
    const estado = await gestorWhatsApp.conectar();
    return res.json(estado);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'No se pudo iniciar la conexión con WhatsApp.' });
  }
});

app.post('/api/admin/whatsapp/desconectar', requerirAdmin, async (req, res) => {
  try {
    const estado = await gestorWhatsApp.desconectar(true);
    return res.json(estado);
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo cerrar la sesión de WhatsApp.' });
  }
});

app.post('/api/admin/whatsapp/enviar', requerirAdmin, async (req, res) => {
  try {
    const {
      plantilla,
      auto_borrar = true,
      solo_pendientes = true,
      participante_ids = null
    } = req.body || {};

    const resultado = await gestorWhatsApp.iniciarEnvioMasivo({
      secretKey: SECRET_KEY,
      baseUrl: obtenerBaseUrl(),
      plantilla,
      autoBorrar: Boolean(auto_borrar),
      soloPendientes: Boolean(solo_pendientes),
      participanteIds: Array.isArray(participante_ids) ? participante_ids : null,
      tipo: 'sorteo'
    });

    return res.status(202).json({
      ok: true,
      total: resultado.total,
      mensaje: `Envío automático iniciado para ${resultado.total} participante(s).`
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'No se pudo iniciar el envío por WhatsApp.' });
  }
});

app.post('/api/admin/whatsapp/cancelar', requerirAdmin, (req, res) => {
  const cancelado = gestorWhatsApp.cancelarEnvioEnCurso();
  return res.json({ ok: true, cancelado });
});

// ============================================================================
// RUTAS DE RECORDATORIOS PROGRAMADOS (CADA 15 DÍAS)
// ============================================================================

app.get('/api/admin/recordatorios', requerirAdmin, async (req, res) => {
  try {
    const db = await leerDB();
    return res.json({
      recordatorios: db.recordatorios,
      plantilla_defecto: PLANTILLA_RECORDATORIO_DEFECTO
    });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo cargar la configuración de recordatorios.' });
  }
});

app.put('/api/admin/recordatorios', requerirAdmin, async (req, res) => {
  try {
    const {
      activo,
      fecha_intercambio,
      frecuencia_dias,
      hora_envio,
      auto_borrar,
      plantilla,
      recalcular_proximo = true
    } = req.body || {};

    const db = await leerDB();
    const rec = db.recordatorios;

    const frecuencia = Math.max(1, Math.min(365, Number(frecuencia_dias) || 15));
    const horaValida = /^\d{2}:\d{2}$/.test(String(hora_envio || '')) ? String(hora_envio) : '10:00';
    const fechaValida = /^\d{4}-\d{2}-\d{2}$/.test(String(fecha_intercambio || '').trim())
      ? String(fecha_intercambio).trim()
      : '';

    const cambioFrecuenciaOHora =
      rec.frecuencia_dias !== frecuencia || rec.hora_envio !== horaValida || (!rec.activo && Boolean(activo));

    rec.activo = Boolean(activo);
    rec.fecha_intercambio = fechaValida;
    rec.frecuencia_dias = frecuencia;
    rec.hora_envio = horaValida;
    rec.auto_borrar = auto_borrar !== false;
    rec.plantilla = String(plantilla || '').trim() || PLANTILLA_RECORDATORIO_DEFECTO;
    rec.estado_pendiente = null;

    if (rec.activo) {
      if (!rec.proximo_envio || (recalcular_proximo && cambioFrecuenciaOHora)) {
        const baseFecha = rec.ultimo_envio ? new Date(rec.ultimo_envio) : new Date();
        rec.proximo_envio = calcularProximoEnvio({
          frecuenciaDias: rec.frecuencia_dias,
          horaEnvio: rec.hora_envio,
          desdeFecha: baseFecha
        });
      }
    } else {
      rec.proximo_envio = null;
    }

    await guardarDB(db);

    return res.json({
      ok: true,
      mensaje: rec.activo
        ? `Recordatorios activados cada ${rec.frecuencia_dias} días.`
        : 'Recordatorios automáticos desactivados.',
      recordatorios: rec
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'No se pudo guardar la programación.' });
  }
});

app.post('/api/admin/recordatorios/enviar-ahora', requerirAdmin, async (req, res) => {
  try {
    const resultado = await ejecutarEnvioRecordatorio({
      secretKey: SECRET_KEY,
      baseUrl: obtenerBaseUrl(),
      modo: 'manual'
    });
    return res.status(202).json({
      ok: true,
      total: resultado.total,
      mensaje: `Recordatorio iniciado para ${resultado.total} participante(s).`
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'No se pudo enviar el recordatorio.' });
  }
});

app.post('/api/cron/recordatorios', async (req, res) => {
  const cronSecret = (process.env.CRON_SECRET || '').trim();
  if (!cronSecret) {
    return res.status(503).json({ error: 'CRON_SECRET no está configurado en el servidor.' });
  }
  const recibido = String(req.headers['x-cron-secret'] || '');
  if (!recibido || !compararPinSeguro(recibido, cronSecret)) {
    return res.status(401).json({ error: 'CRON_SECRET inválido.' });
  }

  const resultado = await verificarYEjecutarRecordatorio({
    secretKey: SECRET_KEY,
    baseUrl: obtenerBaseUrl()
  });
  return res.json({ ok: true, ...resultado });
});

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    const ipLocal = obtenerIPLocal();
    const modoDB = obtenerModoAlmacenamiento();
    console.log('');
    console.log('==============================================================');
    console.log('   🎁  AMIGO SECRETO FAMILIAR — Servidor Iniciado');
    console.log('==============================================================');
    console.log(`   Localhost:      http://localhost:${PORT}`);
    console.log(`   URL Pública:    ${obtenerBaseUrl()}`);
    console.log(`   Panel Admin:    ${obtenerBaseUrl()}/admin.html`);
    console.log(`   Healthcheck:    ${obtenerBaseUrl()}/health`);
    console.log(
      `   Almacenamiento: ${
        modoDB === 'firestore'
          ? 'Firebase Firestore (Nube)'
          : `JSON Local (${path.relative(__dirname, obtenerRutaDB())})`
      }`
    );
    console.log('==============================================================');
    console.log('');

    // Reconectar sesión guardada de WhatsApp (ej. tras reinicio en Render) e iniciar planificador
    gestorWhatsApp.autoReconectarSiHaySesion();
    iniciarPlanificador({
      secretKey: SECRET_KEY,
      getBaseUrl: obtenerBaseUrl
    });
  });
}

module.exports = { app, obtenerIPLocal, obtenerBaseUrl };
