const { leerDB, guardarDB } = require('./db');
const { gestorWhatsApp } = require('./whatsapp');

const MS_POR_DIA = 24 * 60 * 60 * 1000;

/**
 * Calcula cuántos días calendario faltan hasta fecha_intercambio ('YYYY-MM-DD').
 */
function calcularDiasRestantes(fechaIntercambio, ahora = new Date()) {
  if (!fechaIntercambio || !/^\d{4}-\d{2}-\d{2}$/.test(String(fechaIntercambio).trim())) {
    return null;
  }
  const [anio, mes, dia] = String(fechaIntercambio).trim().split('-').map(Number);
  const objetivo = new Date(anio, mes - 1, dia, 23, 59, 59);
  const hoyInicio = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), 0, 0, 0);
  return Math.floor((objetivo.getTime() - hoyInicio.getTime()) / MS_POR_DIA);
}

function formatearDiasRestantes(dias, fechaIntercambio) {
  if (dias == null) return 'próximo intercambio familiar';
  if (dias < 0) return `intercambio (${fechaIntercambio})`;
  if (dias === 0) return '¡hoy es el intercambio!';
  if (dias === 1) return '¡mañana es el intercambio!';
  return `faltan ${dias} días para el intercambio (${fechaIntercambio})`;
}

/**
 * Calcula la próxima fecha/hora de envío sumando frecuenciaDias a desdeFecha
 * y ajustando a horaEnvio ('HH:mm' en la zona horaria del servidor, ej. TZ=America/Lima).
 */
function calcularProximoEnvio({ frecuenciaDias = 15, horaEnvio = '10:00', desdeFecha = new Date() }) {
  const dias = Math.max(1, Number(frecuenciaDias) || 15);
  const [hh, mm] = String(horaEnvio || '10:00')
    .split(':')
    .map((n) => Number(n));
  const hora = Number.isFinite(hh) && hh >= 0 && hh <= 23 ? hh : 10;
  const minuto = Number.isFinite(mm) && mm >= 0 && mm <= 59 ? mm : 0;

  const base = new Date(desdeFecha.getTime() + dias * MS_POR_DIA);
  const siguiente = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate(),
    hora,
    minuto,
    0,
    0
  );

  return siguiente.toISOString();
}

/**
 * Determina si corresponde disparar un recordatorio automático en el instante `ahora`.
 */
function evaluarEstadoRecordatorio(config, sorteoRealizado, ahora = new Date()) {
  if (!sorteoRealizado) {
    return { debeEnviar: false, motivo: 'sorteo_no_realizado' };
  }
  if (!config || !config.activo) {
    return { debeEnviar: false, motivo: 'inactivo' };
  }

  const diasRestantes = calcularDiasRestantes(config.fecha_intercambio, ahora);
  if (diasRestantes !== null && diasRestantes < 0) {
    return { debeEnviar: false, motivo: 'intercambio_pasado', desactivar: true };
  }

  if (!config.proximo_envio) {
    return { debeEnviar: false, motivo: 'sin_fecha_programada' };
  }

  const proximo = new Date(config.proximo_envio);
  if (Number.isNaN(proximo.getTime())) {
    return { debeEnviar: false, motivo: 'fecha_invalida' };
  }

  if (ahora.getTime() >= proximo.getTime()) {
    return { debeEnviar: true, motivo: 'programado_vencido', diasRestantes };
  }

  return { debeEnviar: false, motivo: 'aun_no_toca', diasRestantes };
}

/**
 * Ejecuta el envío de un recordatorio (manual o automático) y actualiza el calendario en DB.
 */
async function ejecutarEnvioRecordatorio({ secretKey, baseUrl, modo = 'manual' }) {
  const db = await leerDB();
  const config = db.recordatorios;
  const ahora = new Date();
  const diasRestantes = calcularDiasRestantes(config.fecha_intercambio, ahora);

  const resultado = await gestorWhatsApp.iniciarEnvioMasivo({
    secretKey,
    baseUrl,
    plantilla: config.plantilla,
    autoBorrar: config.auto_borrar !== false,
    soloPendientes: false,
    tipo: 'recordatorio',
    variablesExtra: {
      fecha_intercambio: config.fecha_intercambio || '',
      dias_restantes: diasRestantes,
      dias_restantes_texto: formatearDiasRestantes(diasRestantes, config.fecha_intercambio)
    },
    alFinalizar: async (resumen) => {
      const dbAct = await leerDB();
      const fin = new Date();
      dbAct.recordatorios.ultimo_envio = fin.toISOString();
      dbAct.recordatorios.estado_pendiente = null;

      // Guardar solo conteos y fecha (nunca nombres ni emparejamientos)
      dbAct.recordatorios.historial.unshift({
        fecha: fin.toISOString(),
        modo,
        exitosos: resumen.exitosos,
        fallidos: resumen.fallidos
      });
      dbAct.recordatorios.historial = dbAct.recordatorios.historial.slice(0, 20);

      // Si está activo, programar el siguiente recordatorio dentro de frecuencia_dias
      if (dbAct.recordatorios.activo) {
        const diasDespues = calcularDiasRestantes(dbAct.recordatorios.fecha_intercambio, fin);
        if (diasDespues !== null && diasDespues <= 0) {
          dbAct.recordatorios.activo = false;
          dbAct.recordatorios.proximo_envio = null;
        } else {
          dbAct.recordatorios.proximo_envio = calcularProximoEnvio({
            frecuenciaDias: dbAct.recordatorios.frecuencia_dias,
            horaEnvio: dbAct.recordatorios.hora_envio,
            desdeFecha: fin
          });
        }
      }

      await guardarDB(dbAct);
    }
  });

  return resultado;
}

/**
 * Revisa si toca enviar un recordatorio automático y lo dispara si WhatsApp está conectado.
 */
async function verificarYEjecutarRecordatorio({ secretKey, baseUrl }) {
  try {
    const db = await leerDB();
    const evaluacion = evaluarEstadoRecordatorio(db.recordatorios, db.sorteo_realizado, new Date());

    if (evaluacion.desactivar && db.recordatorios.activo) {
      db.recordatorios.activo = false;
      db.recordatorios.proximo_envio = null;
      db.recordatorios.estado_pendiente = null;
      await guardarDB(db);
      return { ejecutado: false, motivo: 'intercambio_pasado_desactivado' };
    }

    if (!evaluacion.debeEnviar) {
      return { ejecutado: false, motivo: evaluacion.motivo };
    }

    if (gestorWhatsApp.envioActual.enProgreso) {
      return { ejecutado: false, motivo: 'envio_en_progreso' };
    }

    if (gestorWhatsApp.estado !== 'conectado') {
      if (db.recordatorios.estado_pendiente !== 'esperando_whatsapp') {
        db.recordatorios.estado_pendiente = 'esperando_whatsapp';
        await guardarDB(db);
      }
      return { ejecutado: false, motivo: 'esperando_whatsapp' };
    }

    const res = await ejecutarEnvioRecordatorio({
      secretKey,
      baseUrl,
      modo: 'automatico'
    });
    return { ejecutado: true, total: res.total };
  } catch (err) {
    return { ejecutado: false, motivo: err.message || 'error_interno' };
  }
}

let timerPlanificador = null;

/**
 * Inicia el planificador en segundo plano (revisa cada 10 minutos mientras el servidor esté activo).
 */
function iniciarPlanificador({ secretKey, getBaseUrl, intervaloMs = 10 * 60 * 1000 }) {
  if (timerPlanificador) return;

  // Primera revisión 30 segundos después de arrancar (dar tiempo a reconectar WhatsApp)
  const primerCheck = setTimeout(() => {
    verificarYEjecutarRecordatorio({ secretKey, baseUrl: getBaseUrl() }).catch(() => {});
  }, 30 * 1000);
  if (primerCheck.unref) primerCheck.unref();

  timerPlanificador = setInterval(() => {
    verificarYEjecutarRecordatorio({ secretKey, baseUrl: getBaseUrl() }).catch(() => {});
  }, intervaloMs);

  if (timerPlanificador.unref) timerPlanificador.unref();
}

module.exports = {
  calcularDiasRestantes,
  formatearDiasRestantes,
  calcularProximoEnvio,
  evaluarEstadoRecordatorio,
  ejecutarEnvioRecordatorio,
  verificarYEjecutarRecordatorio,
  iniciarPlanificador
};
