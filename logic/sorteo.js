const crypto = require('crypto');
const { cifrarReceptor, hashPar, generarToken } = require('./crypto');

/**
 * Baraja una copia del arreglo usando Fisher-Yates con entropía criptográfica.
 */
function barajarSeguro(lista) {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

/**
 * Verifica que un mapa de emparejamientos (emisorId -> receptorId) cumpla
 * estrictamente todas las reglas de negocio.
 */
function validarEmparejamiento(participantes, mapaAsignaciones, paresAnioAnterior, secretKey) {
  const porId = new Map(participantes.map((p) => [p.id, p]));
  const prohibidos = new Set(paresAnioAnterior || []);
  const receptoresUsados = new Set();

  if (mapaAsignaciones.size !== participantes.length) {
    return { valido: false, error: 'No todos los participantes tienen una asignación.' };
  }

  for (const p of participantes) {
    const receptorId = mapaAsignaciones.get(p.id);
    if (!receptorId || !porId.has(receptorId)) {
      return { valido: false, error: `Receptor inválido para participante ${p.id}.` };
    }
    if (receptorId === p.id) {
      return { valido: false, error: `Un participante (${p.id}) se regaló a sí mismo.` };
    }
    if (receptoresUsados.has(receptorId)) {
      return { valido: false, error: `El participante ${receptorId} recibe más de un regalo.` };
    }
    receptoresUsados.add(receptorId);

    const receptor = porId.get(receptorId);
    if (p.familia_id === receptor.familia_id) {
      return {
        valido: false,
        error: `Regla de familia violada: ${p.id} y ${receptor.id} pertenecen a ${p.familia_id}.`
      };
    }

    const firmaPar = hashPar(p.id, receptor.id, secretKey);
    if (prohibidos.has(firmaPar)) {
      return {
        valido: false,
        error: `Regla de historial violada: el par (${p.id} -> ${receptor.id}) se repitió del año anterior.`
      };
    }
  }

  if (receptoresUsados.size !== participantes.length) {
    return { valido: false, error: 'No todos los participantes reciben exactamente un regalo.' };
  }

  return { valido: true };
}

/**
 * Ejecuta un emparejamiento perfecto bipartito aleatorizado (algoritmo de Kuhn)
 * garantizando encontrar una solución válida si matemáticamente existe.
 *
 * Reglas aplicadas:
 * 1. Ningún participante se regala a sí mismo ni a alguien de su misma familia_id.
 * 2. Si el año pasado existió A -> B (según HMAC en paresAnioAnterior), A no puede regalar a B.
 *    Sin embargo, B -> A SÍ está permitido (salvo que también estuviera en paresAnioAnterior).
 * 3. Todos regalan exactamente una vez y todos reciben exactamente una vez.
 *
 * @returns {Map<string, string>} Mapa emisorId -> receptorId
 */
function generarEmparejamiento(participantes, paresAnioAnterior = [], secretKey) {
  if (!Array.isArray(participantes) || participantes.length < 2) {
    throw new Error('Se necesitan al menos 2 participantes de distintas familias para sortear.');
  }

  const conteoFamilias = new Map();
  for (const p of participantes) {
    if (!p.id || !p.familia_id) {
      throw new Error('Todos los participantes deben tener id y familia_id válidos.');
    }
    conteoFamilias.set(p.familia_id, (conteoFamilias.get(p.familia_id) || 0) + 1);
  }

  if (conteoFamilias.size < 2) {
    throw new Error('Debe haber al menos 2 familias diferentes para realizar el sorteo.');
  }

  const maxPorFamilia = Math.floor(participantes.length / 2);
  for (const [familia, cantidad] of conteoFamilias.entries()) {
    if (cantidad > maxPorFamilia) {
      throw new Error(
        `No es posible sortear: "${familia}" tiene ${cantidad} integrantes, ` +
        `más de la mitad del total (${participantes.length}). Agrega integrantes en otras familias.`
      );
    }
  }

  const prohibidos = new Set(paresAnioAnterior || []);

  // Construir listas de adyacencia válidas (aleatorizadas en orden para variedad en cada sorteo)
  const adyacentes = new Map();
  for (const emisor of participantes) {
    const candidatos = [];
    for (const receptor of participantes) {
      if (emisor.id === receptor.id) continue;
      if (emisor.familia_id === receptor.familia_id) continue;
      if (prohibidos.has(hashPar(emisor.id, receptor.id, secretKey))) continue;
      candidatos.push(receptor.id);
    }

    if (candidatos.length === 0) {
      throw new Error(
        'No hay receptores válidos disponibles para al menos un participante con las restricciones actuales.'
      );
    }

    adyacentes.set(emisor.id, barajarSeguro(candidatos));
  }

  // Emparejamiento bipartito máximo (Kuhn) con orden aleatorio de emisores
  const ordenEmisores = barajarSeguro(participantes.map((p) => p.id));
  const asignadoA = new Map(); // receptorId -> emisorId

  function intentarEmparejar(emisorId, visitados) {
    for (const receptorId of adyacentes.get(emisorId)) {
      if (visitados.has(receptorId)) continue;
      visitados.add(receptorId);

      const emisorPrevio = asignadoA.get(receptorId);
      if (!emisorPrevio || intentarEmparejar(emisorPrevio, visitados)) {
        asignadoA.set(receptorId, emisorId);
        return true;
      }
    }
    return false;
  }

  for (const emisorId of ordenEmisores) {
    const visitados = new Set();
    if (!intentarEmparejar(emisorId, visitados)) {
      throw new Error(
        'No existe un emparejamiento perfecto válido con las familias e historial del año anterior actuales.'
      );
    }
  }

  // Invertir mapa a emisorId -> receptorId
  const emparejamiento = new Map();
  for (const [receptorId, emisorId] of asignadoA.entries()) {
    emparejamiento.set(emisorId, receptorId);
  }

  // Doble verificación de seguridad antes de devolver resultado
  const verificacion = validarEmparejamiento(participantes, emparejamiento, paresAnioAnterior, secretKey);
  if (!verificacion.valido) {
    throw new Error(`Fallo en la verificación del sorteo: ${verificacion.error}`);
  }

  return emparejamiento;
}

/**
 * Ejecuta el sorteo y retorna el arreglo de asignaciones listas para persistirse en db.json
 * con el receptor cifrado mediante AES-256-GCM y un token único por participante.
 */
function crearAsignacionesCifradas(participantes, paresAnioAnterior = [], secretKey) {
  const emparejamiento = generarEmparejamiento(participantes, paresAnioAnterior, secretKey);

  return participantes.map((p) => {
    const receptorId = emparejamiento.get(p.id);
    return {
      participante_id: p.id,
      token: generarToken(),
      receptor_cifrado: cifrarReceptor(receptorId, secretKey),
      visto: false,
      fecha_visto: null
    };
  });
}

module.exports = {
  generarEmparejamiento,
  crearAsignacionesCifradas,
  validarEmparejamiento,
  barajarSeguro
};
