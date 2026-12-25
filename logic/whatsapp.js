const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const QRCode = require('qrcode');

const { leerDB, guardarDB, usaFirestore } = require('./db');
const { descifrarReceptor } = require('./crypto');
const {
  useFirestoreAuthState,
  tieneSesionGuardadaEnFirestore,
  limpiarSesionEnFirestore
} = require('./waAuthFirestore');

const WA_AUTH_DIR = path.join(__dirname, '..', 'data', 'wa_auth');

const PLANTILLA_DEFECTO =
  '🎁 ¡Hola {nombre}!\n\n' +
  'Ya se realizó el sorteo de *Amigo Secreto Familiar {anio}*.\n\n' +
  'Te tocó regalarle a:\n' +
  '✨ *{amigo_secreto}* ({familia_amigo}) ✨\n\n' +
  '🤫 ¡Guarda el secreto hasta el día del intercambio!';

let baileysCache = null;
async function cargarBaileys() {
  if (!baileysCache) {
    baileysCache = await import('@whiskeysockets/baileys');
  }
  return baileysCache;
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function esperaAleatoriaMs(minMs, maxMs) {
  return crypto.randomInt(minMs, maxMs + 1);
}

function limpiarNumero(num) {
  return String(num || '').replace(/[^\d]/g, '');
}

/**
 * Reemplaza variables en la plantilla de mensaje.
 * Se ejecuta exclusivamente en memoria del servidor al momento de enviar.
 */
function renderizarPlantilla(plantilla, datos) {
  const textoBase = (plantilla && String(plantilla).trim()) || PLANTILLA_DEFECTO;
  return textoBase
    .replace(/\{nombre\}/g, datos.nombre || '')
    .replace(/\{familia\}/g, datos.familia || '')
    .replace(/\{anio\}/g, String(datos.anio || ''))
    .replace(/\{amigo_secreto\}/g, datos.amigo_secreto || '')
    .replace(/\{familia_amigo\}/g, datos.familia_amigo || '')
    .replace(/\{enlace\}/g, datos.enlace || '')
    .replace(/\{fecha_intercambio\}/g, datos.fecha_intercambio || '')
    .replace(/\{dias_restantes\}/g, datos.dias_restantes != null ? String(datos.dias_restantes) : '')
    .replace(/\{dias_restantes_texto\}/g, datos.dias_restantes_texto || '');
}

class GestorWhatsApp {
  constructor() {
    this.sock = null;
    this.estado = 'desconectado'; // 'desconectado' | 'conectando' | 'qr' | 'conectado'
    this.qrDataUrl = null;
    this.numeroConectado = null;
    this.nombreConectado = null;
    this.ultimoError = null;
    this.desconexionManual = false;
    this.reintentos = 0;

    this.envioActual = {
      enProgreso: false,
      tipo: null, // 'sorteo' | 'recordatorio'
      cancelarSolicitado: false,
      total: 0,
      procesados: 0,
      exitosos: 0,
      fallidos: 0,
      participanteActual: null,
      iniciadoEn: null,
      finalizadoEn: null
    };
  }

  obtenerEstadoPublicoAdmin() {
    return {
      estado: this.estado,
      qr_data_url: this.estado === 'qr' ? this.qrDataUrl : null,
      numero_conectado: this.numeroConectado,
      nombre_conectado: this.nombreConectado,
      ultimo_error: this.ultimoError,
      almacenamiento_sesion: usaFirestore() ? 'firestore' : 'archivo_local',
      plantilla_defecto: PLANTILLA_DEFECTO,
      envio: {
        en_progreso: this.envioActual.enProgreso,
        tipo: this.envioActual.tipo,
        total: this.envioActual.total,
        procesados: this.envioActual.procesados,
        exitosos: this.envioActual.exitosos,
        fallidos: this.envioActual.fallidos,
        participante_actual: this.envioActual.participanteActual,
        iniciado_en: this.envioActual.iniciadoEn,
        finalizado_en: this.envioActual.finalizadoEn
      }
    };
  }

  esMiNumero(telefono) {
    if (!this.numeroConectado) return false;
    const limpio = limpiarNumero(telefono);
    return limpio.length > 0 && limpio === this.numeroConectado;
  }

  async tieneSesionGuardada() {
    if (usaFirestore()) {
      return tieneSesionGuardadaEnFirestore();
    }
    return fs.existsSync(path.join(WA_AUTH_DIR, 'creds.json'));
  }

  /**
   * Al arrancar el servidor (ej. tras un reinicio en Render), reconecta automáticamente
   * si ya existía una sesión vinculada previamente.
   */
  async autoReconectarSiHaySesion() {
    try {
      const existe = await this.tieneSesionGuardada();
      if (existe && this.estado === 'desconectado') {
        await this.conectar();
      }
    } catch (_) {
      // No bloquear el arranque del servidor si falla la reconexión automática
    }
  }

  async conectar() {
    if (this.estado === 'conectado' || this.estado === 'conectando' || this.estado === 'qr') {
      return this.obtenerEstadoPublicoAdmin();
    }

    this.desconexionManual = false;
    this.ultimoError = null;
    this.qrDataUrl = null;
    this.estado = 'conectando';

    try {
      const baileys = await cargarBaileys();
      const {
        makeWASocket,
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestBaileysVersion,
        Browsers,
        WAMessageStatus,
        jidNormalizedUser
      } = baileys;

      let state;
      let saveCreds;

      if (usaFirestore()) {
        const authFs = await useFirestoreAuthState(baileys);
        state = authFs.state;
        saveCreds = authFs.saveCreds;
      } else {
        if (!fs.existsSync(WA_AUTH_DIR)) {
          fs.mkdirSync(WA_AUTH_DIR, { recursive: true });
        }
        const authLocal = await useMultiFileAuthState(WA_AUTH_DIR);
        state = authLocal.state;
        saveCreds = authLocal.saveCreds;
      }

      let version;
      try {
        const vInfo = await fetchLatestBaileysVersion();
        version = vInfo.version;
      } catch (_) {
        version = undefined;
      }

      // Logger totalmente silencioso para no filtrar jamás mensajes ni destinatarios en consola
      const logger = pino({ level: 'silent' });

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        logger,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false
      });

      this.sock = sock;

      sock.ev.on('creds.update', () => {
        Promise.resolve(saveCreds()).catch(() => {});
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
            this.estado = 'qr';
            this.ultimoError = null;
          } catch (_) {
            this.ultimoError = 'No se pudo generar la imagen del código QR.';
          }
        }

        if (connection === 'open') {
          this.estado = 'conectado';
          this.qrDataUrl = null;
          this.ultimoError = null;
          this.reintentos = 0;

          if (sock.user && sock.user.id) {
            const jidLimpio = jidNormalizedUser(sock.user.id);
            this.numeroConectado = limpiarNumero(jidLimpio.split('@')[0]);
            this.nombreConectado = sock.user.name || null;
          }
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const esLoggedOut = statusCode === DisconnectReason.loggedOut;
          const esReinicioRequerido = statusCode === DisconnectReason.restartRequired;

          this.sock = null;
          this.qrDataUrl = null;

          if (this.desconexionManual || esLoggedOut) {
            this.estado = 'desconectado';
            this.numeroConectado = null;
            this.nombreConectado = null;
            if (esLoggedOut) {
              await this.limpiarAuthGuardada();
              this.ultimoError = 'La sesión de WhatsApp se cerró. Escanea el QR nuevamente.';
            }
            return;
          }

          if (esReinicioRequerido || this.reintentos < 5) {
            this.reintentos += 1;
            this.estado = 'desconectado';
            const demora = Math.min(15000, 1500 * this.reintentos);
            setTimeout(() => {
              if (!this.desconexionManual) {
                this.conectar().catch(() => {});
              }
            }, demora);
          } else {
            this.estado = 'desconectado';
            this.numeroConectado = null;
            this.nombreConectado = null;
            this.ultimoError = 'Se perdió la conexión con WhatsApp. Intenta conectar nuevamente.';
          }
        }
      });

      // Actualizar automáticamente estado de entrega/lectura sin exponer contenido
      sock.ev.on('messages.update', async (updates) => {
        try {
          let huboCambio = false;
          const db = await leerDB();

          for (const item of updates) {
            const msgId = item?.key?.id;
            const status = item?.update?.status;
            if (!msgId || typeof status !== 'number') continue;

            const asig = db.asignaciones.find((a) => a.wa_message_id === msgId);
            if (!asig) continue;

            if (status >= WAMessageStatus.READ) {
              if (asig.wa_estado !== 'visto' || !asig.visto) {
                asig.wa_estado = 'visto';
                asig.visto = true;
                if (!asig.fecha_visto) {
                  asig.fecha_visto = new Date().toISOString();
                }
                huboCambio = true;
              }
            } else if (status === WAMessageStatus.DELIVERY_ACK) {
              if (asig.wa_estado !== 'visto' && asig.wa_estado !== 'recibido') {
                asig.wa_estado = 'recibido';
                huboCambio = true;
              }
            } else if (status === WAMessageStatus.SERVER_ACK) {
              if (!asig.wa_estado || asig.wa_estado === 'sin_enviar') {
                asig.wa_estado = 'enviado';
                huboCambio = true;
              }
            }
          }

          if (huboCambio) {
            await guardarDB(db);
          }
        } catch (_) {
          // Ignorar errores transitorios durante eventos asíncronos
        }
      });

      return this.obtenerEstadoPublicoAdmin();
    } catch (err) {
      this.estado = 'desconectado';
      this.sock = null;
      this.ultimoError = err.message || 'No se pudo iniciar la conexión con WhatsApp.';
      throw err;
    }
  }

  async limpiarAuthGuardada() {
    try {
      if (usaFirestore()) {
        await limpiarSesionEnFirestore();
      } else if (fs.existsSync(WA_AUTH_DIR)) {
        fs.rmSync(WA_AUTH_DIR, { recursive: true, force: true });
      }
    } catch (_) {
      // Ignorar si ya fue eliminado
    }
  }

  async desconectar(cerrarSesion = true) {
    this.desconexionManual = true;
    this.envioActual.cancelarSolicitado = true;

    const socketActual = this.sock;
    this.sock = null;
    this.estado = 'desconectado';
    this.qrDataUrl = null;
    this.numeroConectado = null;
    this.nombreConectado = null;
    this.ultimoError = null;

    if (socketActual) {
      try {
        if (cerrarSesion) {
          await socketActual.logout();
        }
      } catch (_) {}
      try {
        socketActual.end(undefined);
      } catch (_) {}
    }

    if (cerrarSesion) {
      await this.limpiarAuthGuardada();
    }

    return this.obtenerEstadoPublicoAdmin();
  }

  cancelarEnvioEnCurso() {
    if (this.envioActual.enProgreso) {
      this.envioActual.cancelarSolicitado = true;
      return true;
    }
    return false;
  }

  /**
   * Envía un mensaje a un destinatario con ritmo humano y opcionalmente lo borra solo de tu chat.
   */
  async enviarMensajeDirecto({ telefono, mensajeTexto, autoBorrar = true }) {
    if (this.estado !== 'conectado' || !this.sock) {
      throw new Error('WhatsApp no está conectado. Escanea el código QR primero.');
    }

    const numLimpio = limpiarNumero(telefono);
    if (numLimpio.length < 8) {
      throw new Error('Teléfono inválido (incluye el código de país, ej: 51974671392).');
    }

    const esPropio = this.esMiNumero(numLimpio);
    let targetJid = `${numLimpio}@s.whatsapp.net`;

    if (!esPropio) {
      const consulta = await this.sock.onWhatsApp(numLimpio);
      const encontrado = Array.isArray(consulta) ? consulta.find((c) => c.exists) : null;
      if (!encontrado || !encontrado.jid) {
        throw new Error(`El número +${numLimpio} no parece estar registrado en WhatsApp.`);
      }
      targetJid = encontrado.jid;
    }

    // Ritmo humano: simular "escribiendo..." brevemente
    try {
      await this.sock.sendPresenceUpdate('composing', targetJid);
      await esperar(esperaAleatoriaMs(1200, 2200));
      await this.sock.sendPresenceUpdate('paused', targetJid);
    } catch (_) {}

    const sentMsg = await this.sock.sendMessage(targetJid, { text: mensajeTexto });

    // Modo Admin Ciego: borrar solo para mí (nunca para el propio organizador)
    let autoBorradoAplicado = false;
    if (autoBorrar && !esPropio && sentMsg && sentMsg.key) {
      try {
        await esperar(2500);
        await this.sock.chatModify(
          {
            deleteForMe: {
              deleteMedia: false,
              key: sentMsg.key,
              timestamp: Number(sentMsg.messageTimestamp) || Math.floor(Date.now() / 1000)
            }
          },
          targetJid
        );
        autoBorradoAplicado = true;
      } catch (_) {
        autoBorradoAplicado = false;
      }
    }

    return {
      messageId: sentMsg?.key?.id || null,
      esOrganizador: esPropio,
      autoBorrado: autoBorradoAplicado
    };
  }

  /**
   * Inicia el envío en lote (sorteo inicial o recordatorio) descifrando cada receptor únicamente en memoria.
   */
  async iniciarEnvioMasivo({
    secretKey,
    baseUrl,
    plantilla,
    autoBorrar = true,
    soloPendientes = true,
    participanteIds = null,
    tipo = 'sorteo',
    variablesExtra = {},
    alFinalizar = null
  }) {
    if (this.estado !== 'conectado' || !this.sock) {
      throw new Error('WhatsApp no está conectado. Conecta escaneando el QR primero.');
    }
    if (this.envioActual.enProgreso) {
      throw new Error('Ya hay un envío masivo en progreso.');
    }

    const db = await leerDB();
    if (!db.sorteo_realizado || !Array.isArray(db.asignaciones) || db.asignaciones.length === 0) {
      throw new Error('Primero debes ejecutar el sorteo antes de enviar mensajes.');
    }

    const mapaParticipantes = new Map(db.participantes.map((p) => [p.id, p]));
    const filtroIds = Array.isArray(participanteIds) && participanteIds.length > 0
      ? new Set(participanteIds)
      : null;

    const cola = [];
    for (const asig of db.asignaciones) {
      const participante = mapaParticipantes.get(asig.participante_id);
      if (!participante) continue;

      if (filtroIds) {
        if (!filtroIds.has(participante.id)) continue;
      } else if (tipo === 'sorteo' && soloPendientes) {
        if (asig.wa_estado === 'enviado' || asig.wa_estado === 'recibido' || asig.wa_estado === 'visto') {
          continue;
        }
      }

      cola.push(participante.id);
    }

    if (cola.length === 0) {
      throw new Error('No hay participantes pendientes por enviar.');
    }

    this.envioActual = {
      enProgreso: true,
      tipo,
      cancelarSolicitado: false,
      total: cola.length,
      procesados: 0,
      exitosos: 0,
      fallidos: 0,
      participanteActual: null,
      iniciadoEn: new Date().toISOString(),
      finalizadoEn: null
    };

    // Ejecutar la cola en segundo plano para responder inmediatamente al panel admin
    this._procesarCola({
      cola,
      secretKey,
      baseUrl,
      plantilla,
      autoBorrar,
      tipo,
      variablesExtra,
      alFinalizar
    });

    return {
      ok: true,
      total: cola.length
    };
  }

  async _procesarCola({
    cola,
    secretKey,
    baseUrl,
    plantilla,
    autoBorrar,
    tipo,
    variablesExtra,
    alFinalizar
  }) {
    try {
      for (let i = 0; i < cola.length; i++) {
        if (this.envioActual.cancelarSolicitado || this.estado !== 'conectado') {
          break;
        }

        const participanteId = cola[i];
        const db = await leerDB();
        const participante = db.participantes.find((p) => p.id === participanteId);
        const asig = db.asignaciones.find((a) => a.participante_id === participanteId);

        if (!participante || !asig) {
          this.envioActual.procesados += 1;
          this.envioActual.fallidos += 1;
          continue;
        }

        this.envioActual.participanteActual = participante.nombre;

        try {
          // Descifrado estrictamente efímero en memoria: nunca sale en API ni logs
          const receptorId = descifrarReceptor(asig.receptor_cifrado, secretKey);
          const receptor = db.participantes.find((p) => p.id === receptorId);
          if (!receptor) {
            throw new Error('No se encontró el destinatario asignado.');
          }

          const enlace = `${baseUrl}/ver.html?token=${asig.token}`;
          const mensajeTexto = renderizarPlantilla(plantilla, {
            nombre: participante.nombre,
            familia: participante.familia_id,
            anio: db.anio_actual,
            amigo_secreto: receptor.nombre,
            familia_amigo: receptor.familia_id,
            enlace,
            ...variablesExtra
          });

          const res = await this.enviarMensajeDirecto({
            telefono: participante.telefono,
            mensajeTexto,
            autoBorrar
          });

          if (tipo === 'sorteo') {
            const dbActualizada = await leerDB();
            const asigAct = dbActualizada.asignaciones.find((a) => a.participante_id === participanteId);
            if (asigAct) {
              asigAct.wa_estado = 'enviado';
              asigAct.wa_message_id = res.messageId;
              asigAct.wa_fecha_envio = new Date().toISOString();
              asigAct.wa_error = null;
              asigAct.wa_autoborrado = res.autoBorrado;
              await guardarDB(dbActualizada);
            }
          }

          this.envioActual.exitosos += 1;
        } catch (err) {
          if (tipo === 'sorteo') {
            const dbActualizada = await leerDB();
            const asigAct = dbActualizada.asignaciones.find((a) => a.participante_id === participanteId);
            if (asigAct) {
              asigAct.wa_estado = 'error';
              asigAct.wa_error = err.message || 'Error al enviar por WhatsApp.';
              await guardarDB(dbActualizada);
            }
          }
          this.envioActual.fallidos += 1;
        }

        this.envioActual.procesados += 1;

        // Pausa humana entre envíos (5 a 9 segundos) para cuidar el número
        if (i < cola.length - 1 && !this.envioActual.cancelarSolicitado) {
          await esperar(esperaAleatoriaMs(5000, 9000));
        }
      }
    } finally {
      const resumen = {
        total: this.envioActual.total,
        procesados: this.envioActual.procesados,
        exitosos: this.envioActual.exitosos,
        fallidos: this.envioActual.fallidos
      };
      this.envioActual.enProgreso = false;
      this.envioActual.participanteActual = null;
      this.envioActual.finalizadoEn = new Date().toISOString();

      if (typeof alFinalizar === 'function') {
        try {
          await alFinalizar(resumen);
        } catch (_) {}
      }
    }
  }
}

const gestorWhatsApp = new GestorWhatsApp();

module.exports = {
  gestorWhatsApp,
  PLANTILLA_DEFECTO,
  renderizarPlantilla
};
