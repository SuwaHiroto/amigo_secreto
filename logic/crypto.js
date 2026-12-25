const crypto = require('crypto');

const ALGORITMO = 'aes-256-gcm';
const LONGITUD_IV = 12;

/**
 * Deriva una clave de exactamente 32 bytes (256 bits) a partir de SECRET_KEY.
 */
function derivarClave(secretKey) {
  if (!secretKey || typeof secretKey !== 'string' || secretKey.trim().length < 8) {
    throw new Error('SECRET_KEY inválida o no configurada en .env (mínimo 8 caracteres).');
  }
  return crypto.createHash('sha256').update(secretKey, 'utf8').digest();
}

/**
 * Cifra el identificador del receptor usando AES-256-GCM con IV aleatorio.
 * Formato resultante: ivHex:authTagHex:cipherTextHex
 */
function cifrarReceptor(receptorId, secretKey) {
  const clave = derivarClave(secretKey);
  const iv = crypto.randomBytes(LONGITUD_IV);
  const cipher = crypto.createCipheriv(ALGORITMO, clave, iv);

  const cifrado = Buffer.concat([
    cipher.update(String(receptorId), 'utf8'),
    cipher.final()
  ]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${cifrado.toString('hex')}`;
}

/**
 * Descifra el payload cifrado con AES-256-GCM y retorna el ID del receptor.
 */
function descifrarReceptor(payloadCifrado, secretKey) {
  if (!payloadCifrado || typeof payloadCifrado !== 'string') {
    throw new Error('Payload cifrado inválido.');
  }

  const partes = payloadCifrado.split(':');
  if (partes.length !== 3) {
    throw new Error('Formato de receptor cifrado corrupto.');
  }

  const [ivHex, authTagHex, cipherHex] = partes;
  const clave = derivarClave(secretKey);
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const datosCifrados = Buffer.from(cipherHex, 'hex');

  const decipher = crypto.createDecipheriv(ALGORITMO, clave, iv);
  decipher.setAuthTag(authTag);

  const descifrado = Buffer.concat([
    decipher.update(datosCifrados),
    decipher.final()
  ]);

  return descifrado.toString('utf8');
}

/**
 * Genera un HMAC-SHA256 direccional para un par (emisor -> receptor).
 * Permite validar el historial del año anterior sin almacenar nombres ni IDs en texto plano.
 * Como es direccional: hashPar(A, B) !== hashPar(B, A), permitiendo que B -> A sea válido.
 */
function hashPar(emisorId, receptorId, secretKey) {
  const clave = derivarClave(secretKey);
  return crypto
    .createHmac('sha256', clave)
    .update(`${String(emisorId)}::${String(receptorId)}`, 'utf8')
    .digest('hex');
}

/**
 * Genera un token único criptográficamente seguro para el enlace de cada participante.
 */
function generarToken() {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * Comparación en tiempo constante para evitar ataques de temporización al validar ADMIN_PIN.
 */
function compararPinSeguro(pinIngresado, pinEsperado) {
  if (typeof pinIngresado !== 'string' || typeof pinEsperado !== 'string') {
    return false;
  }
  const hashA = crypto.createHash('sha256').update(pinIngresado, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(pinEsperado, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

module.exports = {
  cifrarReceptor,
  descifrarReceptor,
  hashPar,
  generarToken,
  compararPinSeguro
};
